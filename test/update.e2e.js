'use strict';
// 맥 업데이트 시험: OLD(이전 버전 .app)를 복사해 실행하고, 버튼을 눌러 WANT 버전으로 바뀌는지 확인한다.
// FEED(폴더)를 주면 그 폴더를 http://127.0.0.1:8123 으로 제공한다. 없으면 앱에 설정된 GitHub 릴리스를 쓴다.
const { _electron } = require('playwright-core');
const assert = require('assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { OLD, WANT, FEED } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dz-up-')));
  const target = path.join(T, 'dalcomsZip.app');
  execFileSync('ditto', [OLD, target]);
  const version = () => execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', path.join(target, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
  const pids = () => { try { return execFileSync('pgrep', ['-f', `^${target}/Contents/MacOS/`], { encoding: 'utf8' }).trim().split('\n').map(Number); } catch { return []; } };
  const server = FEED && http.createServer((q, s) => {
    const f = path.join(FEED, path.basename(new URL(q.url, 'http://x').pathname));
    if (!fs.existsSync(f)) { s.writeHead(404); s.end(); return; }
    s.writeHead(200, { 'content-length': fs.statSync(f).size }); fs.createReadStream(f).pipe(s);
  }).listen(8123, '127.0.0.1');
  try {
    const before = version();
    assert.notEqual(before, WANT);
    const app = await _electron.launch({ executablePath: path.join(target, 'Contents/MacOS/dalcomsZip'), args: [`--user-data-dir=${T}/profile`] });
    const page = await app.firstWindow();
    await page.waitForSelector('#u-check.new', { timeout: 20000 });
    fs.mkdirSync(path.join(__dirname, 'shots'), { recursive: true });
    await page.click('#u-check');
    await page.screenshot({ path: path.join(__dirname, 'shots', '8-update.png') });
    await page.click('#m-ok');
    const old = app.process().pid;
    for (let i = 0; i < 180 && !(version0() === WANT && pids().some((p) => p !== old)); i++) {
      const t = await page.innerText('#d-msg[open]', { timeout: 100 }).catch(() => '');
      if (t.includes('못했습니다')) throw new Error(t);
      await sleep(500);
    }
    function version0() { try { return version(); } catch { return ''; } }
    assert.equal(version(), WANT);
    assert.ok(pids().some((p) => p !== old), '새 버전이 다시 실행되어야 함');
    await sleep(1500);
    assert.deepEqual(fs.readdirSync(T).filter((f) => f.startsWith('.dalcomsZip')), []);
    console.log(`업데이트 통과: ${before} → ${version()}`);
  } finally {
    for (const p of pids()) try { process.kill(p); } catch { /* 이미 종료 */ }
    server?.close(); await sleep(500);
    fs.rmSync(T, { recursive: true, force: true });
  }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
