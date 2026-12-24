'use strict';
// 임시 폴더에 풀린 파일을 대상 폴더로 합치면서 중복을 정리한다.
const fs = require('fs/promises');
const path = require('path');
const { cleanName, nameKey, numbered, safePath, isJunk } = require('./names');
const { cancelled } = require('./sevenzip');

const CHUNK = 1 << 20;
const lstat = (p) => fs.lstat(p).catch((e) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; });

/** 두 파일이 바이트 단위로 완전히 같은지 (크기는 호출 전에 비교됨) */
async function sameBytes(a, b, signal) {
  const [fa, fb] = [await fs.open(a, 'r'), await fs.open(b, 'r').catch(() => null)];
  if (!fb) { await fa.close(); return false; }
  try {
    const [ba, bb] = [Buffer.allocUnsafe(CHUNK), Buffer.allocUnsafe(CHUNK)];
    const fill = async (fh, buf, pos) => {
      let n = 0;
      while (n < CHUNK) {
        const { bytesRead } = await fh.read(buf, n, CHUNK - n, pos + n);
        if (!bytesRead) break;
        n += bytesRead;
      }
      return n;
    };
    for (let pos = 0; ; pos += CHUNK) {
      if (signal?.aborted) throw cancelled();
      const [na, nb] = await Promise.all([fill(fa, ba, pos), fill(fb, bb, pos)]);
      if (na !== nb || ba.compare(bb, 0, nb, 0, na) !== 0) return false;
      if (na < CHUNK) return true;
    }
  } finally { await fa.close(); await fb.close(); }
}

/** 윈도우 백신 등이 잠깐 잡고 있는 경우를 위해 짧게 재시도 */
async function move(from, to) {
  for (let i = 0; ; i++) {
    try { return await fs.rename(from, to); } catch (e) {
      if (i >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 50 << i));
    }
  }
}

/**
 * scope (중복을 찾는 범위)
 *   path    : 같은 위치·같은 이름일 때만 비교
 *   name    : 폴더가 달라도 이름과 내용이 모두 같으면 하나만
 *   content : 이름이 달라도 내용이 같으면 하나만
 * conflict (같은 자리에 이미 파일이 있을 때)
 *   smart / overwrite / skip / rename
 */
class Merger {
  constructor(dest, { scope = 'path', conflict = 'smart', flatten = false, skipJunk = true, signal } = {}) {
    Object.assign(this, { dest, scope, conflict, flatten, skipJunk, signal });
    this.index = new Map();
    this.dirs = new Map([['', '']]);
    this.report = [];
    this.stats = { total: 0, saved: 0, duplicates: 0, duplicateBytes: 0, renamed: 0, overwritten: 0, skipped: 0, errors: 0 };
  }

  abs(rel) { return path.join(this.dest, ...rel.split('/')); }

  indexKey(rel, size) {
    // 빈 파일은 내용이 늘 같으므로 폴더를 넘어서 정리하지 않는다 (__init__.py 등 보호)
    if (this.conflict !== 'smart' || this.scope === 'path' || size === 0) return null;
    return this.scope === 'name' ? `${size}|${nameKey(path.posix.basename(rel))}` : String(size);
  }
  remember(rel, size, crc) {
    const k = this.indexKey(rel, size);
    if (!k) return;
    if (!this.index.has(k)) this.index.set(k, []);
    const l = this.index.get(k);
    if (!l.some((c) => c.rel === rel)) l.push({ rel, crc });
  }

  /** 대상 폴더 안에 하위 폴더를 만든다. 같은 이름의 파일이나 링크가 있으면 폴더 이름에 번호를 붙인다. */
  async ensureDir(rel) {
    if (rel === '.' || rel === '') return '';
    if (this.dirs.has(rel)) return this.dirs.get(rel);
    const parent = await this.ensureDir(path.posix.dirname(rel));
    const base = path.posix.basename(rel);
    for (let n = 1; ; n++) {
      const out = path.posix.join(parent, n === 1 ? base : `${base}_${n}`);
      const st = await lstat(this.abs(out));
      if (!st) await fs.mkdir(this.abs(out));
      if (!st || st.isDirectory()) { this.dirs.set(rel, out); return out; }
    }
  }

  log(action, archive, rel, target, note) { this.report.push({ action, archive, path: rel, target: target || '', note: note || '' }); }

  async place(src, wanted, st, archive, crc) {
    this.stats.total++;
    const dup = (kept) => {
      this.stats.duplicates++;
      this.stats.duplicateBytes += st.size;
      this.log('duplicate', archive, wanted, kept);
    };
    const link = st.isSymbolicLink() ? await fs.readlink(src) : null;
    if (link !== null) {
      const to = path.posix.normalize(path.posix.join(path.posix.dirname(wanted), link));
      if (path.isAbsolute(link) || to === '..' || to.startsWith('../') || this.flatten) {
        this.stats.skipped++;
        return this.log('skipped', archive, wanted, '', '폴더 바깥을 가리키는 링크라 제외함');
      }
    }

    const key = link === null && this.indexKey(wanted, st.size);
    for (const c of (key && this.index.get(key)) || []) {
      if (c.crc && crc && c.crc !== crc) continue; // CRC가 다르면 읽지 않고도 다름이 확정됨
      if (await sameBytes(src, this.abs(c.rel), this.signal)) return dup(c.rel);
    }

    const dir = await this.ensureDir(path.posix.dirname(wanted));
    const base = path.posix.basename(wanted);
    for (let n = 1; ; n++) {
      const rel = path.posix.join(dir, n === 1 ? base : numbered(base, n));
      const target = this.abs(rel);
      const old = await lstat(target);
      if (old) {
        if (this.conflict === 'skip') { this.stats.skipped++; return this.log('skipped', archive, wanted, rel, '이미 있어서 건너뜀'); }
        if (this.conflict === 'smart') {
          const same = link !== null
            ? old.isSymbolicLink() && (await fs.readlink(target)) === link
            : old.isFile() && old.size === st.size && (await sameBytes(src, target, this.signal));
          if (same) { this.remember(rel, st.size, crc); return dup(rel); }
        }
        if (!(this.conflict === 'overwrite' && !old.isDirectory())) continue;
        this.stats.overwritten++;
        this.log('overwritten', archive, wanted, rel);
      }
      await move(src, target);
      this.stats.saved++;
      if (link === null) this.remember(rel, st.size, crc);
      if (n > 1) { this.stats.renamed++; this.log('renamed', archive, wanted, rel); }
      return undefined;
    }
  }

  /**
   * @param staging 압축 하나가 풀린 임시 폴더
   * @param entries 그 압축의 목록 (원래 이름·순서·CRC)
   * @param rescue  원래 이름으로 저장할 수 없는 항목을 푸는 함수 (entry, 저장할 경로) => 성공 여부
   * @returns {{missing:number, rescued:number}} 임시 폴더에 풀리지 않은 항목 수와 그중 살린 수
   * @param prefix  압축파일마다 폴더를 따로 만들 때의 폴더 이름
   */
  async merge(staging, entries, { archive, prefix = '', rescue, onProgress } = {}) {
    const known = new Map();
    entries.forEach((e, i) => {
      if (e.dir) return;
      const k = nameKey(e.path);
      if (known.has(k)) known.get(k).crc = ''; // 압축 안에 같은 경로가 둘: 어느 쪽 CRC인지 모름
      else known.set(k, { i, crc: e.crc, e });
    });

    const files = [];
    const emptyDirs = [];
    const walk = async (rel) => {
      const items = await fs.readdir(path.join(staging, rel), { withFileTypes: true });
      if (!items.length && rel) emptyDirs.push(cleanName(rel).replace(/\\/g, '/'));
      for (const it of items) {
        const r = path.join(rel, it.name);
        if (it.isDirectory()) { await walk(r); continue; }
        let name = cleanName(process.platform === 'win32' ? r.replace(/\\/g, '/') : r);
        let hit = known.get(nameKey(name));
        if (!hit) {
          // 목록에 없는 _N 이름 = 압축 안의 같은 경로를 엔진이 피해 저장한 것 → 원래 이름으로 되돌려 비교
          const p = path.posix.parse(name);
          const orig = path.posix.join(p.dir, p.name.replace(/_\d+$/, '') + p.ext);
          const h = known.get(nameKey(orig));
          if (orig !== name && h) { name = orig; hit = { i: h.i + 0.5, crc: '' }; }
        }
        if (hit?.e) hit.found = true;
        files.push({ src: path.join(staging, r), name, i: hit ? hit.i : Infinity, crc: hit ? hit.crc : '' });
      }
    };
    await walk('');

    const result = { missing: 0, rescued: 0 };
    for (const h of rescue ? known.values() : []) {
      if (h.found) continue;
      result.missing++;
      const name = safePath(h.e.path);
      const src = `${staging}-r${h.i}`;
      if (name === h.e.path || !h.crc || !(await rescue(h.e, src))) continue;
      result.rescued++;
      files.push({ src, name, i: h.i, crc: h.crc, original: h.e.path, modified: h.e.modified });
    }
    files.sort((a, b) => (a.i === b.i ? 0 : a.i - b.i)); // 압축 안에서 먼저 나온 파일을 남긴다

    let done = 0;
    for (const f of files) {
      if (this.signal?.aborted) throw cancelled();
      if (!(this.skipJunk && isJunk(f.name))) {
        const rel = path.posix.join(prefix, this.flatten ? path.posix.basename(f.name) : f.name);
        try {
          if (f.original) {
            const t = new Date(f.modified.replace(' ', 'T'));
            if (!Number.isNaN(t.getTime())) await fs.utimes(f.src, t, t);
            this.stats.renamed++;
            this.log('renamed', archive, f.original, rel, '저장할 수 없는 이름이라 바꿈');
          }
          await this.place(f.src, rel, await fs.lstat(f.src), archive, f.crc);
        } catch (e) {
          if (e.code === 'CANCELLED' || e.code === 'ENOSPC') throw e;
          this.stats.errors++;
          this.log('error', archive, rel, '', e.message);
        }
      }
      if (onProgress && (++done % 50 === 0 || done === files.length)) onProgress(done / files.length);
    }
    if (!this.flatten) for (const d of emptyDirs) if (!(this.skipJunk && isJunk(d))) await this.ensureDir(path.posix.join(prefix, d));
    return result;
  }
}

module.exports = { Merger, sameBytes };
