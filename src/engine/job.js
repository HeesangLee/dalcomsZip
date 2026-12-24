'use strict';
// 여러 압축파일을 대상으로 하는 작업: 미리 분석 / 한꺼번에 풀기 / 검사
const fs = require('fs/promises');
const path = require('path');
const z = require('./sevenzip');
const { Merger } = require('./merge');
const { archiveStem, nameKey, numbered, isJunk } = require('./names');

/** 압축마다 겹치지 않는 폴더 이름 */
function prefixes(archives, separate) {
  const used = new Set();
  return archives.map((a) => {
    if (!separate) return '';
    const stem = archiveStem(a) || 'archive';
    let name = stem;
    for (let n = 2; used.has(nameKey(name)); n++) name = `${stem}_${n}`;
    used.add(nameKey(name));
    return name;
  });
}

/** 암호가 필요하면 이미 받은 암호를 먼저 시도하고, 안 되면 askPassword로 묻는다. null이면 건너뜀. */
class Passwords {
  constructor(ask) { this.ask = ask; this.known = []; }
  async attempt(archive, fn) {
    for (const p of ['', ...this.known]) {
      const r = await fn(p);
      if (r !== Passwords.WRONG) return r;
    }
    for (let retry = false; ; retry = true) {
      const p = this.ask ? await this.ask(archive, retry) : null;
      if (p === null || p === undefined) throw new z.ZipError('암호가 없어 건너뛰었습니다.', 'PASSWORD');
      const r = await fn(p);
      if (r !== Passwords.WRONG) { this.known.unshift(p); return r; }
    }
  }
}
Passwords.WRONG = Symbol('wrong');

const listWith = (pws, archive, signal) => pws.attempt(archive, (password) =>
  z.list(archive, { password, signal }).catch((e) => { if (e.code === 'PASSWORD') return Passwords.WRONG; throw e; }));

/** 파일을 풀지 않고 목록(크기+CRC)만으로 결과를 예상한다. */
async function analyze(archives, { scope = 'path', conflict = 'smart', flatten, separate, skipJunk = true, askPassword, signal, onProgress } = {}) {
  const pws = new Passwords(askPassword);
  const pre = prefixes(archives, separate);
  const s = { files: 0, bytes: 0, duplicates: 0, duplicateBytes: 0, renamed: 0, conflicts: 0, saved: 0, savedBytes: 0, failed: [] };
  const seen = new Set();
  const paths = new Map();
  for (let i = 0; i < archives.length; i++) {
    onProgress?.({ phase: 'analyze', archive: archives[i], index: i, count: archives.length, percent: (i / archives.length) * 100 });
    let entries;
    try { ({ entries } = await listWith(pws, archives[i], signal)); } catch (e) {
      if (e.code === 'CANCELLED') throw e;
      s.failed.push({ archive: archives[i], message: e.message });
      continue;
    }
    for (const e of entries) {
      if (e.dir || (skipJunk && isJunk(e.path))) continue;
      s.files++; s.bytes += e.size;
      const base = path.posix.basename(e.path);
      const id = `${e.size}|${e.crc || `?${s.files}`}`;
      const key = scope === 'name' ? `${id}|${nameKey(base)}` : id;
      const dup = () => { s.duplicates++; s.duplicateBytes += e.size; };
      if (conflict === 'smart' && scope !== 'path' && e.size && seen.has(key)) { dup(); continue; }
      const rel = path.posix.join(pre[i], flatten ? base : e.path);
      let target = rel;
      let placed = true;
      for (let n = 2; paths.has(nameKey(target)); n++) {
        if (n === 2) s.conflicts++;
        if (conflict === 'smart' && paths.get(nameKey(target)) === id) { dup(); placed = false; break; }
        if (conflict === 'skip' || conflict === 'overwrite') { placed = false; break; }
        target = path.posix.join(path.posix.dirname(rel), numbered(path.posix.basename(rel), n));
      }
      if (!placed) continue;
      if (target !== rel) s.renamed++;
      paths.set(nameKey(target), id);
      seen.add(key);
      s.saved++; s.savedBytes += e.size;
    }
  }
  return s;
}

/**
 * 압축을 하나씩 대상 폴더 안의 임시 폴더에 풀고, 비교하면서 제자리로 옮긴다.
 * 같은 디스크 안의 이동이라 추가 복사가 없고, 여유 공간은 압축 하나 분량만 더 필요하다.
 */
async function extractAll(archives, dest, opt = {}) {
  const { separate, only, askPassword, signal, onProgress } = opt;
  await fs.mkdir(dest, { recursive: true });
  const pws = new Passwords(askPassword);
  const merger = new Merger(dest, opt);
  const pre = prefixes(archives, separate);
  const sizes = await Promise.all(archives.map((a) => fs.stat(a).then((s) => s.size || 1, () => 1)));
  const totalSize = sizes.reduce((a, b) => a + b, 0);
  const failed = [];
  let before = 0;
  const started = Date.now();

  for (let i = 0; i < archives.length; i++) {
    const archive = archives[i];
    const name = path.basename(archive);
    const tell = (phase, frac) => onProgress?.({ phase, archive, index: i, count: archives.length, percent: ((before + sizes[i] * frac) / totalSize) * 100, stats: merger.stats });
    tell('extract', 0);
    const staging = await fs.mkdtemp(path.join(dest, '.dalcomszip-'));
    try {
      const { entries } = await listWith(pws, archive, signal);
      const out = path.join(staging, 'x');
      let used = '';
      const r = await pws.attempt(archive, async (password) => {
        used = password;
        await fs.rm(out, { recursive: true, force: true });
        await fs.mkdir(out);
        const res = await z.extract(archive, out, { password, only: only?.[archive], signal, onProgress: (p) => tell('extract', (p / 100) * 0.85) });
        return res.badPassword ? Passwords.WRONG : res;
      });
      if (/no space left|not enough space|disk full/i.test(r.log)) throw Object.assign(new Error('디스크 공간이 부족합니다.'), { code: 'ENOSPC' });
      const chosen = only?.[archive] && new Set(only[archive]);
      const { missing, rescued } = await merger.merge(out, chosen ? entries.filter((e) => chosen.has(e.raw)) : entries, {
        rescue: r.ok ? null : (e, target) => z.extractEntry(archive, e, target, { password: used, signal }),
        archive: name, prefix: pre[i], onProgress: (f) => tell('merge', 0.85 + f * 0.15),
      });
      // 이름 때문에 못 푼 파일을 모두 살렸고 데이터 손상이 없으면 정상으로 본다
      const damaged = /data error|crc failed|headers error|unexpected end|unsupported|unavailable|missing volume/i.test(r.log) || r.log.length >= 65536;
      if (!r.ok && (damaged || !missing || rescued < missing)) {
        failed.push({ archive, message: `${r.message} 풀 수 있는 파일만 풀었습니다.` });
        merger.log('error', name, '', '', r.log.trim().slice(0, 2000));
      }
    } catch (e) {
      if (e.code === 'CANCELLED') throw e;
      failed.push({ archive, message: e.code === 'ENOSPC' ? '디스크 공간이 부족해 멈췄습니다.' : e.message });
      merger.log('error', name, '', '', e.message);
      if (e.code === 'ENOSPC') break;
    } finally {
      await fs.rm(staging, { recursive: true, force: true, maxRetries: 5 });
    }
    before += sizes[i];
  }
  return { dest, stats: merger.stats, report: merger.report, failed, seconds: (Date.now() - started) / 1000 };
}

async function testAll(archives, { askPassword, signal, onProgress } = {}) {
  const pws = new Passwords(askPassword);
  const results = [];
  for (let i = 0; i < archives.length; i++) {
    const tell = (p) => onProgress?.({ phase: 'test', archive: archives[i], index: i, count: archives.length, percent: ((i + p / 100) / archives.length) * 100 });
    tell(0);
    try {
      const r = await pws.attempt(archives[i], async (password) => {
        const t = await z.test(archives[i], { password, signal, onProgress: tell });
        return t.badPassword ? Passwords.WRONG : t;
      });
      results.push({ archive: archives[i], ok: r.ok, message: r.message });
    } catch (e) {
      if (e.code === 'CANCELLED') throw e;
      results.push({ archive: archives[i], ok: false, message: e.message });
    }
  }
  return results;
}

module.exports = { analyze, extractAll, testAll, listWith, Passwords };
