'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const z = require('../src/engine/sevenzip');
const names = require('../src/engine/names');
const { extractAll, analyze, testAll, listWith, Passwords } = require('../src/engine/job');
const { rawZip, tree } = require('./helpers');

let T;
beforeEach(async () => { T = await fs.mkdtemp(path.join(os.tmpdir(), 'dz-test-')); });
afterEach(async () => { await fs.rm(T, { recursive: true, force: true }); });
const at = (...p) => path.join(T, ...p);
const make = (n, items, o) => rawZip(at(n), items, o);

/** 분석 예상치와 실제 결과가 같은지까지 함께 확인 */
async function both(archives, opt) {
  const a = await analyze(archives, opt);
  const r = await extractAll(archives, at('out'), opt);
  assert.deepEqual(r.failed, []);
  assert.equal(a.saved, r.stats.saved, '분석과 실제 저장 수');
  assert.equal(a.duplicates, r.stats.duplicates, '분석과 실제 중복 수');
  assert.equal(a.renamed, r.stats.renamed, '분석과 실제 이름변경 수');
  return { r, t: await tree(at('out')) };
}

test('같은 파일은 하나만, 이름만 같은 파일은 _2, _3', async () => {
  const zips = [
    await make('1.zip', [['a/x.txt', 'AAA'], ['a/only1.txt', '1']]),
    await make('2.zip', [['a/x.txt', 'AAA'], ['a/only2.txt', '2']]),
    await make('3.zip', [['a/x.txt', 'BBB']]),
    await make('4.zip', [['a/x.txt', 'BBB']]), // x_2.txt와 같으므로 새로 만들면 안 됨
    await make('5.zip', [['a/x.txt', 'CCCC']]),
  ];
  const { r, t } = await both(zips, { scope: 'path' });
  assert.deepEqual(t, { 'a/x.txt': 'AAA', 'a/x_2.txt': 'BBB', 'a/x_3.txt': 'CCCC', 'a/only1.txt': '1', 'a/only2.txt': '2' });
  assert.equal(r.stats.duplicates, 2);
  assert.equal(r.stats.renamed, 2);
});

test('비교 범위: 같은 위치 / 이름+내용 / 내용', async () => {
  const zips = [
    await make('1.zip', [['2014/p.jpg', 'PHOTO'], ['2014/empty', '']]),
    await make('2.zip', [['앨범/p.jpg', 'PHOTO'], ['앨범/다른이름.jpg', 'PHOTO'], ['앨범/empty', '']]),
  ];
  const run = async (scope) => { const { t } = await both(zips, { scope }); await fs.rm(at('out'), { recursive: true }); return Object.keys(t).sort(); };
  assert.equal((await run('path')).length, 5);
  assert.deepEqual(await run('name'), ['2014/empty', '2014/p.jpg', '앨범/empty', '앨범/다른이름.jpg']);
  assert.deepEqual(await run('content'), ['2014/empty', '2014/p.jpg', '앨범/empty']);
});

test('한 폴더에 모으기: 이름 충돌은 번호로', async () => {
  const zips = [await make('1.zip', [['a/p.jpg', '1'], ['b/p.jpg', '22'], ['c/p.jpg', '1']])];
  const { t } = await both(zips, { scope: 'path', flatten: true });
  assert.deepEqual(t, { 'p.jpg': '1', 'p_2.jpg': '22' });
});

test('같은 작업을 다시 실행해도 파일이 늘어나지 않음', async () => {
  const zips = [await make('1.zip', [['a/p', 'X'], ['b/p', 'X']]), await make('2.zip', [['a/p', 'Y']])];
  await extractAll(zips, at('out'), { scope: 'name' });
  const first = await tree(at('out'));
  const r = await extractAll(zips, at('out'), { scope: 'name' });
  assert.deepEqual(await tree(at('out')), first);
  assert.equal(r.stats.saved, 0);
});

test('CRC와 크기가 같아도 내용이 다르면 둘 다 보존', async () => {
  // CRC32 충돌로 알려진 쌍: "plumless" / "buckeroo"
  const zips = [await make('1.zip', [['w', 'plumless']]), await make('2.zip', [['w', 'buckeroo']])];
  const r = await extractAll(zips, at('out'), { scope: 'content' });
  assert.deepEqual(await tree(at('out')), { w: 'plumless', w_2: 'buckeroo' });
  assert.equal(r.stats.duplicates, 0);
});

test('압축 하나 안에 같은 경로가 두 번 있거나 대소문자만 다른 경우', async () => {
  const zips = [await make('1.zip', [['d/a.txt', '1'], ['d/a.txt', '1'], ['d/a.txt', '2'], ['d/A.txt', '3']])];
  const { r, t } = await both(zips, { scope: 'path' });
  assert.deepEqual(Object.values(t).sort(), ['1', '2', '3']);
  assert.equal(r.stats.duplicates, 1);
});

test('덮어쓰기 / 건너뛰기 / 모두 이름 바꾸기', async () => {
  const zips = [await make('1.zip', [['a', 'old']]), await make('2.zip', [['a', 'new']]), await make('3.zip', [['a', 'new']])];
  const run = async (conflict) => { await extractAll(zips, at(conflict), { conflict }); return tree(at(conflict)); };
  assert.deepEqual(await run('overwrite'), { a: 'new' });
  assert.deepEqual(await run('skip'), { a: 'old' });
  assert.deepEqual(await run('rename'), { a: 'old', a_2: 'new', a_3: 'new' });
});

test('파일과 폴더 이름이 겹치면 둘 다 보존', async () => {
  const zips = [await make('1.zip', [['x', 'file']]), await make('2.zip', [['x/in', 'inner']]), await make('3.zip', [['x', 'file']])];
  await extractAll(zips, at('out'), {});
  assert.deepEqual(await tree(at('out')), { x: 'file', 'x_2/in': 'inner' });
});

test('윈도우에서 만든 CP949 한글 이름 복원', async () => {
  const cp = (hex) => Buffer.from(hex.replace(/ /g, ''), 'hex');
  // "한글폴더/사진.txt"
  const n = Buffer.concat([cp('c7d1 b1db c6fa b4f5'), Buffer.from('/'), cp('bbe7 c1f8'), Buffer.from('.txt')]);
  const f = await make('kr.zip', [[n, 'hi']], { utf8Flag: false });
  assert.equal((await z.list(f)).entries[0].path, '한글폴더/사진.txt');
  const { t } = await both([f, await make('u.zip', [['한글폴더/사진.txt', 'hi']])], { scope: 'path' });
  assert.deepEqual(t, { '한글폴더/사진.txt': 'hi' });
  // 원래(깨진) 이름을 지정해 일부만 풀기
  await extractAll([f], at('sel'), { only: { [f]: [(await z.list(f)).entries[0].raw] } });
  assert.deepEqual(await tree(at('sel')), { '한글폴더/사진.txt': 'hi' });
});

test('맥 자소분리(NFD) 이름을 합쳐서 저장하고 같은 이름으로 취급', async () => {
  const zips = [await make('1.zip', [['사진.txt'.normalize('NFD'), 'a']]), await make('2.zip', [['사진.txt', 'a']])];
  const { t } = await both(zips, { scope: 'path' });
  assert.deepEqual(Object.keys(t), ['사진.txt'.normalize('NFC')]);
});

test('zip 코드페이지 판별: 표시 없는 UTF-8은 65001, 한국어 윈도우는 949', async () => {
  assert.equal(await names.sniffZipCodepage(await make('a.zip', [['사진.txt', 'a']], { utf8Flag: false })), 65001);
  assert.equal(await names.sniffZipCodepage(await make('b.zip', [['사진.txt', 'a']])), null);
  assert.equal(await names.sniffZipCodepage(await make('c.zip', [[Buffer.from('bbe7', 'hex'), 'a']], { utf8Flag: false })), 949);
  assert.equal(await names.sniffZipCodepage(await make('d.zip', [[Buffer.from('ff', 'hex'), 'a']], { utf8Flag: false })), null);
});

test('경로 탈출 이름과 바깥을 가리키는 링크 차단', async () => {
  await extractAll([await make('evil.zip', [['../../evil.txt', 'e'], ['/abs.txt', 'a']])], at('deep', 'out'), {});
  assert.deepEqual(Object.keys(await tree(T)).filter((p) => !p.startsWith('deep/out/')), ['evil.zip']);
  if (process.platform === 'win32') return;
  await fs.mkdir(at('src')); await fs.mkdir(at('victim'));
  await fs.symlink(at('victim'), at('src', 'esc'));
  await fs.writeFile(at('src', 'real'), 'r'); await fs.symlink('real', at('src', 'ok'));
  const { output } = await z.compress([at('src')], at('l.tar'), { format: 'tar' });
  await extractAll([output, await make('w.zip', [['src/esc/pwn', 'p']])], at('o2'), {});
  assert.deepEqual(await fs.readdir(at('victim')), []);
  assert.equal(await fs.readlink(at('o2', 'src', 'ok')), 'real');
});

test('압축 → 풀기 왕복: 모든 형식, 한글 이름, 특수문자, 빈 폴더', async () => {
  await fs.mkdir(at('원본', '빈폴더'), { recursive: true });
  await fs.writeFile(at('원본', '사진 [1] @a.txt'), 'hello'.repeat(1000));
  await fs.writeFile(at('원본', '.DS_Store'), 'junk');
  for (const format of Object.keys(z.FORMATS)) {
    const { output, warning } = await z.compress([at('원본')], at(`r.${format}`), { format });
    assert.equal(warning, '');
    const r = await extractAll([output], at(`o-${format}`), {});
    assert.deepEqual(r.failed, [], format);
    assert.deepEqual(await tree(at(`o-${format}`)), { '원본/사진 [1] @a.txt': 'hello'.repeat(1000) }, format);
    assert.ok((await fs.stat(at(`o-${format}`, '원본', '빈폴더'))).isDirectory(), format);
    assert.ok((await testAll([output]))[0].ok, format);
  }
});

test('이미 있는 압축파일은 덮어쓰지 않음', async () => {
  await fs.writeFile(at('a.txt'), '1');
  const a = await z.compress([at('a.txt')], at('o.tar.gz'), { format: 'tar.gz' });
  const b = await z.compress([at('a.txt')], at('o.tar.gz'), { format: 'tar.gz' });
  assert.equal(path.basename(a.output), 'o.tar.gz');
  assert.equal(path.basename(b.output), 'o_2.tar.gz');
});

test('암호: 요청, 재시도, 재사용, 건너뛰기', async () => {
  await fs.writeFile(at('s.txt'), 'secret');
  await fs.writeFile(at('s2.txt'), 'secret2');
  await assert.rejects(z.compress([at('s.txt')], at('p.zip'), { format: 'zip', password: '비번' }), /7Z/);
  const a = (await z.compress([at('s.txt')], at('p.zip'), { format: 'zip', password: 'Pass 1!' })).output;
  const b = (await z.compress([at('s2.txt')], at('p.7z'), { format: '7z', password: 'Pass 1!', hideNames: true })).output;
  await assert.rejects(z.list(b), { code: 'PASSWORD' });
  const answers = ['틀림', 'Pass 1!'];
  const asked = [];
  const r = await extractAll([a, b], at('out'), { askPassword: async (f, retry) => { asked.push([path.basename(f), retry]); return answers.shift(); } });
  assert.deepEqual(r.failed, []);
  assert.deepEqual(asked, [['p.zip', false], ['p.zip', true]]);
  assert.deepEqual(await tree(at('out')), { 's.txt': 'secret', 's2.txt': 'secret2' });
  const s = await extractAll([a], at('no'), { askPassword: async () => null });
  assert.equal(s.failed.length, 1);
  assert.deepEqual(await fs.readdir(at('no')), []);
});

test('한글 암호 7z', async () => {
  await fs.writeFile(at('s.txt'), 'secret');
  const { output } = await z.compress([at('s.txt')], at('p.7z'), { format: '7z', password: '한글 암호' });
  await extractAll([output], at('out'), { askPassword: async () => '한글 암호' });
  assert.deepEqual(await tree(at('out')), { 's.txt': 'secret' });
});

test('분할 압축 만들고 풀기', async () => {
  const data = require('crypto').randomBytes(300 * 1024).toString('hex');
  await fs.writeFile(at('big.txt'), data);
  const { output } = await z.compress([at('big.txt')], at('v.7z'), { format: '7z', split: '100k' });
  assert.match(output, /v\.7z\.001$/);
  assert.ok(names.isArchive(output)); assert.ok(!names.isArchive(at('v.7z.002')));
  await extractAll([output], at('out'), {});
  assert.equal((await tree(at('out')))['big.txt'], data);
});

test('손상된 압축은 알리고 나머지는 계속 진행', async () => {
  const bad = await make('bad.zip', [['a.txt', 'good data here']]);
  const buf = await fs.readFile(bad); buf[buf.indexOf('good')] ^= 0xff; await fs.writeFile(bad, buf);
  await fs.writeFile(at('fake.zip'), 'not a zip');
  const ok = await make('ok.zip', [['a.txt', 'good data here']]);
  const r = await extractAll([bad, at('fake.zip'), ok], at('out'), { scope: 'content' });
  assert.equal(r.failed.length, 2);
  assert.ok(Object.values(await tree(at('out'))).includes('good data here'), '온전한 파일은 반드시 남아야 함');
  assert.equal((await testAll([bad]))[0].ok, false);
});

test('취소하면 임시 파일을 남기지 않음', async () => {
  await fs.writeFile(at('big.bin'), require('crypto').randomBytes(60 * 1024 * 1024));
  const c1 = new AbortController();
  await assert.rejects(z.compress([at('big.bin')], at('c.7z'), { format: '7z', level: 9, signal: c1.signal, onProgress: () => c1.abort() }), { code: 'CANCELLED' });
  assert.deepEqual((await fs.readdir(T)).filter((f) => f.startsWith('c.7z')), []);
  const { output } = await z.compress([at('big.bin')], at('d.zip'), { level: 1 });
  const c2 = new AbortController();
  await assert.rejects(extractAll([output], at('out'), { signal: c2.signal, onProgress: (p) => { if (p.phase === 'extract') setTimeout(() => c2.abort(), 5); } }), { code: 'CANCELLED' });
  assert.deepEqual((await fs.readdir(at('out'))).filter((f) => f.startsWith('.dalcomszip')), []);
});

test('압축파일마다 폴더 따로, 맥 찌꺼기 제외, 수정 시각 유지', async () => {
  await fs.mkdir(at('k'));
  const zips = [await make('a.zip', [['f', '1'], ['__MACOSX/._f', 'j'], ['.DS_Store', 'j']]), await rawZip(at('k', 'a.zip'), [['f', '2']])];
  const { t } = await both(zips, { separate: true, scope: 'path' });
  assert.deepEqual(t, { 'a/f': '1', 'a_2/f': '2' });
  assert.equal((await fs.stat(at('out', 'a', 'f'))).mtime.getFullYear(), 2025);
});

test('디스크가 거부하는 이름(미배정 문자, 256자)도 이름을 바꿔 살림', { skip: process.platform === 'win32' }, async () => {
  const long = 'a'.repeat(251) + '.json';
  const items = [['d/\u07b7.png', 'PIC'], [`d/${long}`, 'LONG'], ['d/ok', 'ok']];
  await make('1.zip', items);
  const r = await extractAll([at('1.zip'), await make('2.zip', items)], at('out'), { scope: 'path' });
  assert.deepEqual(r.failed, []);
  assert.deepEqual(await tree(at('out')), { 'd/_.png': 'PIC', [`d/${'a'.repeat(250)}.json`]: 'LONG', 'd/ok': 'ok' });
  assert.equal(r.stats.duplicates, 3);
  assert.equal((await fs.stat(at('out', 'd', '_.png'))).mtime.getFullYear(), 2025);
  // 살린 항목이 손상된 경우에는 저장하지 않고 알려야 함
  const buf = await fs.readFile(at('1.zip')); buf[buf.indexOf('PIC')] ^= 0xff; await fs.writeFile(at('3.zip'), buf);
  const bad = await extractAll([at('3.zip')], at('o3'), {});
  assert.equal(bad.failed.length, 1);
  assert.deepEqual(Object.keys(await tree(at('o3'))).length, 2);
});

test('맥용 엔진 파일이 각 CPU에 맞는지', async () => {
  for (const [arch, cpu] of [['arm64', 0x0100000c], ['x64', 0x01000007]]) {
    const b = await fs.readFile(path.join(__dirname, '../node_modules/7z-bin/bin/mac', arch, '7zz'));
    assert.equal(b.readUInt32LE(4), cpu, arch);
  }
});

test('이름 규칙', () => {
  assert.equal(names.numbered('a.b.jpg', 2), 'a.b_2.jpg');
  assert.equal(names.numbered('.env', 2), '.env_2');
  assert.equal(names.numbered('가'.repeat(255), 2).length, 255);
  assert.equal(names.archiveStem('/x/a.tar.gz'), 'a');
  assert.equal(names.archiveStem('/x/a.part1.rar'), 'a');
  assert.equal(names.archiveStem('/x/a.zip.001'), 'a');
  assert.ok(names.isLaterVolume('a.part02.rar') && !names.isLaterVolume('a.part01.rar') && names.isLaterVolume('a.r00'));
  assert.ok(Passwords && listWith);
});
