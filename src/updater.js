'use strict';
// GitHub 릴리스에서 새 버전을 확인하고 설치한다.
//  - 윈도우 설치본: electron-updater가 설치 프로그램을 실행
//  - 맥: 유료 인증서 서명이 없으면 기본 방식(Squirrel)이 동작하지 않으므로,
//        SHA-512가 확인된 zip을 풀어 앱을 직접 교체한다. 실패하면 원래 앱으로 되돌린다.
//  - 윈도우 무설치본: 스스로 교체할 수 없어 내려받기 페이지를 연다
const { app, shell } = require('electron');
const { autoUpdater, CancellationToken } = require('electron-updater');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const fs = require('fs/promises');
const path = require('path');
const { cancelled } = require('./engine/sevenzip');

const run = promisify(execFile);
const RELEASES = 'https://github.com/HeesangLee/dalcomsZip/releases/latest';
const BUNDLE_ID = 'com.dalcoms.zip';

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;
autoUpdater.logger = null;
autoUpdater.on('error', () => {}); // 오류는 아래 함수들의 예외로 전달됨

let found = null;
let file = null;

const isPortable = () => !!process.env.PORTABLE_EXECUTABLE_DIR;
const bundlePath = () => path.resolve(process.execPath, '../../..');

/** @returns {{current, latest: string|null, manual: boolean}} latest가 null이면 최신 */
async function check() {
  const current = app.getVersion();
  if (!app.isPackaged) return { current, latest: null, manual: false };
  let r;
  try { r = await autoUpdater.checkForUpdates(); } catch { throw new Error('업데이트 서버에 연결하지 못했습니다. 인터넷 연결을 확인하세요.'); }
  found = r?.isUpdateAvailable ? r.updateInfo.version : null;
  return { current, latest: found, manual: isPortable() };
}

async function download({ signal, onProgress }) {
  if (!found) throw new Error('먼저 업데이트를 확인하세요.');
  const token = new CancellationToken();
  const stop = () => token.cancel();
  const progress = (p) => onProgress({ phase: 'update', percent: p.percent });
  signal.addEventListener('abort', stop);
  autoUpdater.on('download-progress', progress);
  try { [file] = await autoUpdater.downloadUpdate(token); } catch (e) {
    if (signal.aborted) throw cancelled();
    throw new Error(`업데이트를 내려받지 못했습니다. (${e.message.split('\n')[0]})`);
  } finally {
    signal.removeEventListener('abort', stop);
    autoUpdater.off('download-progress', progress);
  }
}

async function installMac() {
  const current = bundlePath();
  if (!current.endsWith('.app')) throw new Error('앱 위치를 찾지 못했습니다.');
  if (/^\/Volumes\/|\/AppTranslocation\//.test(current)) throw new Error('앱을 응용 프로그램 폴더로 옮긴 뒤 다시 실행해서 업데이트하세요.');
  const work = await fs.mkdtemp(path.join(path.dirname(current), '.dalcomsZip-update-')).catch(() => { throw new Error('앱이 있는 폴더를 바꿀 권한이 없습니다. 내려받기 페이지에서 직접 설치하세요.'); });
  try {
    await run('/usr/bin/ditto', ['-x', '-k', file, work]);
    const name = (await fs.readdir(work)).find((f) => f.endsWith('.app'));
    if (!name) throw new Error('업데이트 파일에 앱이 없습니다.');
    const next = path.join(work, name);
    const plist = JSON.parse((await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(next, 'Contents/Info.plist')])).stdout);
    if (plist.CFBundleIdentifier !== BUNDLE_ID || plist.CFBundleShortVersionString !== found) throw new Error('업데이트 파일의 정보가 예상과 다릅니다.');
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', next]);
    const old = path.join(work, 'old');
    await fs.rename(current, old);
    try { await fs.rename(next, current); } catch (e) { await fs.rename(old, current); throw e; }
  } catch (e) {
    await fs.rm(work, { recursive: true, force: true });
    throw e;
  }
  // 이 프로세스가 끝난 뒤 이전 앱을 지우고 새 앱을 연다
  spawn('/bin/sh', ['-c', 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; rm -rf "$2"; open "$3"', 'sh', String(process.pid), work, current], { detached: true, stdio: 'ignore' }).unref();
  app.exit(0);
}

async function install() {
  if (!file) throw new Error('내려받은 업데이트가 없습니다.');
  if (process.platform === 'darwin') return installMac();
  return autoUpdater.quitAndInstall(true, true);
}

module.exports = { check, download, install, openPage: () => shell.openExternal(RELEASES) };
