'use strict';
// 실제 앱을 띄워 주요 흐름을 눌러보는 테스트. APP=실행파일 경로를 주면 빌드된 앱을 검사한다.
const { _electron } = require('playwright-core');
const assert = require('assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { rawZip, tree } = require('./helpers');
const z = require('../src/engine/sevenzip');

(async () => {
  const T = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dz-ui-')));
  const shots = path.join(__dirname, 'shots');
  await fs.mkdir(shots, { recursive: true });
  const cp = Buffer.concat([Buffer.from('c7d1b1db', 'hex'), Buffer.from('.txt')]);
  const memo = Buffer.concat([Buffer.from('b8deb8f0', 'hex'), Buffer.from('.txt')]); // '메모.txt' (CP949)
  await rawZip(path.join(T, 'backup-001.zip'), [['2014/p.jpg', 'PHOTO'], ['2014/q.jpg', 'QQ'], ['메모.txt', 'one']]);
  await rawZip(path.join(T, 'backup-002.zip'), [['앨범/p.jpg', 'PHOTO'], ['메모.txt', 'two!']]);
  await rawZip(path.join(T, 'backup-003.zip'), [[cp, 'kr'], [memo, 'one']], { utf8Flag: false });
  await fs.writeFile(path.join(T, 's.txt'), 'secret');
  const locked = (await z.compress([path.join(T, 's.txt')], path.join(T, 'locked.7z'), { format: '7z', password: 'pw1', hideNames: true })).output;

  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const prof = `--user-data-dir=${path.join(T, 'profile')}`;
  const app = await _electron.launch(process.env.APP ? { executablePath: process.env.APP, args: [prof], env } : { args: [path.join(__dirname, '..'), prof], env });
  try {
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    const send = (files) => app.evaluate(({ BrowserWindow }, f) => BrowserWindow.getAllWindows()[0].webContents.send('open-files', f), files);
    const shot = (n) => page.screenshot({ path: path.join(shots, `${n}.png`) });
    await page.waitForTimeout(500);
    await shot('1-empty');

    await send(['backup-001.zip', 'backup-002.zip', 'backup-003.zip'].map((f) => path.join(T, f)));
    await page.waitForSelector('#x-list li:nth-child(3)');
    await page.waitForFunction(() => document.getElementById('x-dest').value);
    assert.equal(await page.inputValue('#x-dest'), path.join(T, 'backup'));
    assert.ok(await page.isChecked('[value=name][name=scope]'));
    await page.click('#x-analyze');
    await page.waitForSelector('#x-preview:not([hidden])');
    assert.match(await page.innerText('#x-preview'), /중복 제외\s*2개[\s\S]*이름 바꿔 저장\s*1개/);
    await shot('2-analyzed');

    await page.click('#x-go');
    await page.waitForSelector('#d-result[open]');
    await page.click('#r-tabs button:nth-child(2)');
    await page.waitForFunction(() => document.getElementById('r-rows').innerText.includes('메모_2.txt'));
    await shot('3-result');
    assert.deepEqual(await tree(path.join(T, 'backup')), { '2014/p.jpg': 'PHOTO', '2014/q.jpg': 'QQ', '메모.txt': 'one', '메모_2.txt': 'two!', '한글.txt': 'kr' });
    await page.click('#r-close');

    // 내용 보기 → 하나만 풀기
    await page.click('#x-list li:first-child >> text=내용 보기');
    await page.waitForSelector('#d-browse[open] .vrow');
    await page.click('.folder');
    await shot('4-browse');
    await page.click('.vrow:has-text("q.jpg") input');
    await page.click('#b-close');
    await page.fill('#x-dest', path.join(T, 'one'));
    await page.click('#x-list li:first-child >> text=내용 보기');
    await page.fill('#b-search', 'Q.JPG');
    await page.click('.vrow input');
    await page.click('#b-go');
    await page.waitForSelector('#d-result[open]');
    assert.deepEqual(await tree(path.join(T, 'one')), { '2014/q.jpg': 'QQ' });
    await page.click('#r-close');

    // 검사
    await page.click('#x-test');
    await page.waitForSelector('#d-msg[open]');
    assert.match(await page.innerText('#d-msg'), /모두 정상/);
    await page.click('#m-ok');

    // 암호: 틀림 → 맞음
    await page.click('#x-clear');
    await send([locked]);
    await page.waitForFunction(() => document.getElementById('x-dest').value.endsWith('locked'));
    await page.click('#x-go');
    await page.waitForSelector('#d-pw[open]');
    await page.fill('#p-input', 'no'); await page.keyboard.press('Enter');
    await page.waitForSelector('#p-err:not([hidden])');
    await shot('5-password');
    await page.fill('#p-input', 'pw1'); await page.keyboard.press('Enter');
    await page.waitForSelector('#d-result[open]');
    assert.deepEqual(await tree(path.join(T, 'locked')), { 's.txt': 'secret' });
    await page.click('#r-close');

    // 압축하기
    await page.click('#tab-c');
    await send([path.join(T, 'backup'), path.join(T, 's.txt')]);
    await page.waitForSelector('#c-list li:nth-child(2)');
    await page.selectOption('#c-format', '7z');
    await page.fill('#c-out', path.join(T, '새 압축.7z'));
    await page.fill('#c-pw', 'a'); await page.click('#c-go');
    await page.waitForSelector('#d-msg[open]'); await page.click('#m-ok'); // 암호 불일치
    await page.fill('#c-pw2', 'a');
    await shot('6-compress');
    await page.click('#c-go');
    await page.waitForFunction(() => document.getElementById('m-title').textContent === '압축했습니다' && document.getElementById('d-msg').open);
    await page.click('#m-cancel');
    const l = await z.list(path.join(T, '새 압축.7z'), { password: 'a' });
    assert.ok(l.entries.some((e) => e.path === 'backup/메모_2.txt'));

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.click('#tab-x'); await shot('7-dark');
    assert.deepEqual(errors, []);
    console.log('UI 테스트 통과');
  } finally { await app.close(); await fs.rm(T, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
