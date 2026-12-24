'use strict';
// 7-Zip 실행 파일을 감싸는 얇은 층: 목록 / 풀기 / 검사 / 압축
const { spawn } = require('child_process');
const fs = require('fs/promises');
const fss = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Writable } = require('stream');
const { isTarPipe, cleanName, numbered, sniffZipCodepage } = require('./names');

function binPath() {
  const exe = process.platform === 'win32' ? '7z.exe' : '7zz';
  const packed = process.resourcesPath && path.join(process.resourcesPath, '7zip', exe);
  if (packed && fss.existsSync(packed)) return packed;
  const os = { darwin: 'mac', win32: 'win' }[process.platform] || 'linux';
  return path.join(__dirname, '../../node_modules/7z-bin/bin', os, process.arch, exe);
}

class ZipError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}
const cancelled = () => new ZipError('취소했습니다.', 'CANCELLED');

const PASSWORD_RE = /wrong password|encrypted archive|password is not defined/i;
const FRIENDLY = [
  [/no space left|not enough space|disk full/i, '디스크 공간이 부족합니다.'],
  [/cannot open the file as|is not archive|can not open the file as/i, '압축파일이 아니거나 지원하지 않는 형식입니다.'],
  [/missing volume/i, '분할 압축파일의 일부 조각이 없습니다. 모든 조각을 같은 폴더에 두세요.'],
  [/unexpected end of (archive|data)/i, '압축파일이 중간에 끊겨 있습니다. 다운로드가 덜 됐을 수 있습니다.'],
  [/crc failed|data error|headers error/i, '손상된 데이터가 있습니다.'],
  [/duplicate filename/i, '이름이 같은 항목이 두 개 이상 선택되어 하나로 압축할 수 없습니다.'],
  [/permission denied|access is denied|operation not permitted/i, '파일 접근 권한이 없습니다.'],
];
function explain(log) {
  const hit = FRIENDLY.find(([re]) => re.test(log));
  const raw = log.split(/\r?\n/).map((s) => s.trim()).filter((s) => /error|cannot|can not/i.test(s)).slice(0, 3).join(' / ');
  if (hit) return hit[1];
  return raw || '알 수 없는 오류가 발생했습니다.';
}

/**
 * 하나 이상의 7-Zip 프로세스를 파이프로 이어 실행한다.
 * 종료 코드 0/1(경고)은 성공, 그 외는 { ok:false } 로 돌려준다. 취소만 예외를 던진다.
 */
function run(stages, { signal, onProgress, onLine, sink } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const procs = [];
    let log = '';
    let settled = false;
    let left = stages.length;
    const codes = [];
    const kill = () => procs.forEach((p) => p.kill());
    const finish = (fn, v) => { if (!settled) { settled = true; signal?.removeEventListener('abort', kill); fn(v); } };

    const done = () => {
      if (--left) return;
      if (signal?.aborted) { finish(reject, cancelled()); return; }
      const ok = codes.every((c) => c === 0 || c === 1);
      finish(resolve, { ok, log, badPassword: !ok && PASSWORD_RE.test(log), message: ok ? '' : explain(log) });
    };

    stages.forEach((args, i) => {
      const last = i === stages.length - 1;
      const p = spawn(binPath(), args, { windowsHide: true, stdio: [i ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      procs.push(p);
      if (i) {
        p.stdin.on('error', () => {}); // 뒤 프로세스가 먼저 끝나면 EPIPE: 종료 코드로 판단
        procs[i - 1].stdout.on('error', () => {});
        procs[i - 1].stdout.pipe(p.stdin);
      }
      const progress = (s) => {
        const m = s.match(/(\d{1,3})%/g);
        if (m && onProgress) onProgress(parseInt(m[m.length - 1], 10));
      };
      p.stderr.setEncoding('utf8');
      p.stderr.on('data', (s) => { progress(s); log = (log + s).slice(-65536); });
      if (last && sink) {
        left++; // 파일 쓰기가 끝나야 완료
        p.stdout.pipe(sink).on('finish', () => done());
      } else if (last) {
        p.stdout.setEncoding('utf8');
        let rest = '';
        p.stdout.on('data', (s) => {
          if (!onLine) return progress(s);
          const lines = (rest + s).split(/\r?\n/);
          rest = lines.pop();
          lines.forEach(onLine);
        });
        p.stdout.on('end', () => { if (onLine && rest) onLine(rest); });
      }
      p.on('error', (e) => { kill(); finish(reject, e); });
      p.on('close', (code) => {
        codes[i] = code;
        done();
      });
    });
    signal?.addEventListener('abort', kill);
  });
}

// 주의: -bd를 넣으면 -bsp1 진행률까지 꺼진다
const COMMON = ['-sccUTF-8', '-scsUTF-8', '-y'];
const pw = (p) => `-p${p || ''}`; // 비워도 넘겨야 암호 입력 대기로 멈추지 않음

async function codepage(archive) {
  if (process.platform !== 'win32') return [];
  const cp = await sniffZipCodepage(archive);
  return cp ? [`-mcp=${cp}`] : [];
}
async function withList(paths, fn) {
  if (!paths) return fn(null);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dalcomszip-'));
  try {
    const f = path.join(dir, 'list.txt');
    await fs.writeFile(f, paths.join('\n') + '\n', 'utf8');
    return await fn(f);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

/** @returns {{entries: Array<{raw,path,size,crc,dir,encrypted,modified}>, encrypted: boolean}} */
async function list(archive, { password, signal } = {}) {
  const entries = [];
  let cur = null;
  const push = () => {
    if (cur && cur.Path !== undefined) {
      entries.push({
        raw: cur.Path,
        path: cleanName(cur.Path).replace(/\\/g, '/'),
        size: Number(cur.Size) || 0,
        packed: Number(cur['Packed Size']) || 0,
        crc: cur.CRC || '',
        dir: cur.Folder === '+' || /^D/.test(cur.Attributes || ''),
        encrypted: cur.Encrypted === '+',
        modified: (cur.Modified || '').slice(0, 16),
      });
    }
    cur = null;
  };
  const onLine = (line) => {
    if (line.startsWith('Path = ')) { push(); cur = { Path: line.slice(7) }; return; }
    const i = line.indexOf(' = ');
    if (cur && i > 0) cur[line.slice(0, i)] = line.slice(i + 3);
  };
  const flags = ['-slt', '-ba', '-bsp0', ...COMMON];
  const cp = await codepage(archive);
  const stages = isTarPipe(archive)
    ? [['x', '-so', '-bsp0', ...COMMON, pw(password), '--', archive], ['l', '-si', '-ttar', ...flags]]
    : [['l', ...flags, ...cp, pw(password), '--', archive]];
  const r = await run(stages, { signal, onLine });
  push();
  if (!r.ok) throw new ZipError(r.message, r.badPassword ? 'PASSWORD' : 'OPEN');
  // 단일 파일 압축(.gz 등)은 이름이 비어 있을 수 있음
  for (const e of entries) if (!e.path) e.raw = e.path = path.parse(archive).name;
  return { entries, encrypted: entries.some((e) => e.encrypted) };
}

/** 압축을 빈 임시 폴더 outDir에 푼다. 같은 이름은 엔진이 _1, _2로 피해 저장한다. */
async function extract(archive, outDir, { password, only, signal, onProgress } = {}) {
  const cp = await codepage(archive);
  return withList(only, (lf) => {
    const x = ['x', '-aou', '-spd', '-bso0', '-bsp1', ...COMMON, `-o${outDir}`, ...(lf ? [`-i@${lf}`] : [])];
    const stages = isTarPipe(archive)
      ? [['x', '-so', '-bsp2', ...COMMON, pw(password), '--', archive], [...x, '-si', '-ttar']]
      : [[...x, ...cp, pw(password), '--', archive]];
    return run(stages, { signal, onProgress });
  });
}

/** 목록의 항목 하나를 지정한 파일로 직접 풀고 크기·CRC를 확인한다. (원래 이름으로 저장할 수 없을 때) */
async function extractEntry(archive, entry, target, { password, signal } = {}) {
  const cp = await codepage(archive);
  let size = 0;
  let crc = 0;
  const out = fss.createWriteStream(target);
  const sink = new Writable({
    write(b, _enc, cb) { size += b.length; crc = zlib.crc32(b, crc); if (out.write(b)) cb(); else out.once('drain', cb); },
    final(cb) { out.end(cb); },
  });
  const failed = new Promise((_, rej) => { out.on('error', rej); });
  failed.catch(() => {});
  const r = await Promise.race([failed, withList([entry.raw], (lf) => {
    const x = ['x', '-so', '-spd', '-bsp0', ...COMMON, `-i@${lf}`];
    return run(isTarPipe(archive)
      ? [['x', '-so', '-bsp0', ...COMMON, pw(password), '--', archive], [...x, '-si', '-ttar']]
      : [[...x, ...cp, pw(password), '--', archive]], { signal, sink });
  })]);
  return r.ok && size === entry.size && (!entry.crc || parseInt(entry.crc, 16) === crc);
}

async function test(archive, { password, signal, onProgress } = {}) {
  return run([['t', '-bso0', '-bsp1', ...COMMON, pw(password), '--', archive]], { signal, onProgress });
}

const FORMATS = { zip: 'zip', '7z': '7z', tar: 'tar', 'tar.gz': 'gzip', 'tar.xz': 'xz' };

async function freePath(p, taken = []) {
  const exists = async (q) => fs.lstat(q).then(() => true, () => false);
  const { dir, base } = path.parse(p);
  const m = base.match(/^(.*?)((?:\.tar)?\.[^.]+)$/);
  for (let n = 1; ; n++) {
    const q = n === 1 ? p : path.join(dir, m ? `${m[1]}_${n}${m[2]}` : numbered(base, n));
    if (!(await exists(q)) && !(await exists(`${q}.001`)) && !taken.includes(q)) return q;
  }
}

/** 새 압축파일을 만든다. 이미 있는 파일은 절대 덮어쓰지 않고 _2를 붙인다. */
async function compress(sources, output, opt = {}) {
  const { format = 'zip', level = 5, password, hideNames, split, skipJunk = true, signal, onProgress } = opt;
  if (!FORMATS[format]) throw new ZipError('지원하지 않는 형식입니다.', 'FORMAT');
  if (password && !['zip', '7z'].includes(format)) throw new ZipError('암호는 ZIP과 7Z에서만 쓸 수 있습니다.', 'FORMAT');
  if (password && format === 'zip' && !/^[\x20-\x7e]+$/.test(password)) throw new ZipError('ZIP 암호에는 영문·숫자·기호만 쓸 수 있습니다. 한글 암호는 7Z를 선택하세요.', 'FORMAT');
  if (split && !/^\d+[kmg]$/.test(split)) throw new ZipError('분할 크기가 올바르지 않습니다.', 'FORMAT');
  const out = await freePath(output);
  const base = ['-bso0', ...COMMON];
  const filters = ['-spd', ...(skipJunk ? ['-xr!.DS_Store', '-xr!__MACOSX', '-xr!Thumbs.db'] : []), ...(process.platform === 'win32' ? [] : ['-snl'])];
  const vol = split ? [`-v${split}`] : [];
  const mx = `-mx=${Number(level)}`;
  try {
    const r = await withList(sources, (lf) => {
      if (format.startsWith('tar.')) {
        return run([
          ['a', '-ttar', '-so', '-bsp2', ...base, ...filters, 'stream.tar', `@${lf}`],
          ['a', `-t${FORMATS[format]}`, mx, '-bsp0', ...base, ...vol, `-si${path.basename(out).replace(/\.[^.]+$/, '')}`, '--', out],
        ], { signal, onProgress });
      }
      const extra = [];
      if (format !== 'tar') extra.push(mx);
      if (format === 'zip') extra.push('-mcu=on'); // 한글 이름을 항상 UTF-8로 저장
      if (password) extra.push(pw(password), format === 'zip' ? '-mem=AES256' : `-mhe=${hideNames ? 'on' : 'off'}`);
      return run([['a', `-t${format}`, '-bsp1', ...base, ...filters, ...extra, ...vol, out, `@${lf}`]], { signal, onProgress });
    });
    if (!r.ok) throw new ZipError(r.message, 'COMPRESS');
    const warning = /WARNING/i.test(r.log) ? '읽을 수 없어 빠진 파일이 있습니다: ' + explain(r.log) : '';
    const first = split ? `${out}.001` : out;
    const dir = path.dirname(out);
    let bytes = 0;
    for (const f of await fs.readdir(dir)) {
      if (f === path.basename(out) || (split && f.startsWith(path.basename(out) + '.'))) bytes += (await fs.stat(path.join(dir, f))).size;
    }
    return { output: first, bytes, warning };
  } catch (e) {
    // 우리가 새로 만들던 파일(조각·임시파일)만 지운다
    const dir = path.dirname(out);
    const b = path.basename(out);
    for (const f of await fs.readdir(dir).catch(() => [])) {
      if (f === b || (f.startsWith(b + '.') && /^\.(tmp\d*|\d{3,}(\.tmp\d*)?)$/.test(f.slice(b.length)))) await fs.rm(path.join(dir, f), { force: true });
    }
    throw e;
  }
}

module.exports = { list, extract, extractEntry, test, compress, binPath, ZipError, cancelled, FORMATS };
