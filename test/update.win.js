'use strict';
// 윈도우 전용(자동 테스트용 컴퓨터에서 실행): 설치본을 조용히 설치하고, 설치된 앱의 화면 테스트와 업데이트를 확인한다.
const { _electron } = require('playwright-core');
const assert = require('assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim();
(async () => {
  assert.equal(process.platform, 'win32');
  assert.ok(process.env.CI, '설치된 앱을 바꾸므로 자동 테스트 환경에서만 실행합니다');
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'dz-win-'));
  const dir = path.join(T, 'app');
  const exe = path.join(dir, 'dalcomsZip.exe');
  // NSIS 규칙: /D= 는 마지막에, 따옴표 없이
  execFileSync(path.resolve(process.argv[2]), ['/S', `/D=${dir}`], { windowsVerbatimArguments: true });
  const version = () => ps(`(Get-Item '${exe}').VersionInfo.ProductVersion`).split('.').slice(0, 3).join('.');
  assert.equal(version(), '1.0.9');
  console.log('설치 통과');
  execFileSync(process.execPath, [path.join(__dirname, 'ui.e2e.js')], { stdio: 'inherit', env: { ...process.env, APP: exe } });

  const app = await _electron.launch({ executablePath: exe, args: [`--user-data-dir=${path.join(T, 'profile')}`] });
  const page = await app.firstWindow();
  await page.waitForSelector('#u-check.new', { timeout: 30000 });
  const want = (await page.innerText('#u-check')).match(/\d+\.\d+\.\d+/)[0];
  await page.click('#u-check');
  await page.click('#m-ok');
  let now = '';
  for (let i = 0; i < 120 && now !== want; i++) {
    const t = await page.innerText('#d-msg[open]', { timeout: 100 }).catch(() => '');
    if (t.includes('못했습니다')) throw new Error(t);
    await sleep(2000);
    try { now = version(); } catch { now = ''; } // 교체되는 동안에는 파일이 없을 수 있음
  }
  assert.equal(now, want);
  let running = '';
  for (let i = 0; i < 30 && !running; i++) { running = ps(`(Get-Process dalcomsZip -ErrorAction SilentlyContinue | Select-Object -First 1).Id`); await sleep(1000); }
  assert.ok(running, '업데이트 뒤 다시 실행되어야 함');
  console.log(`업데이트 통과: 1.0.9 → ${now}`);
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
