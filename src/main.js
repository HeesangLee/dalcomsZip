'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const fs = require('fs/promises');
const path = require('path');
const z = require('./engine/sevenzip');
const updater = require('./updater');
const { analyze, extractAll, testAll, listWith, Passwords } = require('./engine/job');
const { isArchive, isLaterVolume, archiveStem } = require('./engine/names');

let win = null;
let ready = false;
let pending = []; // 창이 뜨기 전에 더블클릭/연결 프로그램으로 들어온 파일
let job = null; // 동시에 하나의 작업만
let report = null;
let pwWait = null;

function openFiles(files) {
  if (!files.length) return;
  if (ready) win.webContents.send('open-files', files); else pending.push(...files);
}
const fromArgv = (argv) => argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith('-') && path.isAbsolute(a));

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', (_e, argv) => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  openFiles(fromArgv(argv));
});
app.on('open-file', (e, p) => { e.preventDefault(); openFiles([p]); if (app.isReady() && !win) createWindow(); });

function createWindow() {
  ready = false;
  win = new BrowserWindow({
    width: 1040, height: 720, minWidth: 820, minHeight: 560, title: 'dalcomsZip', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (!job) return;
    const n = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['계속 작업', '중단하고 닫기'], defaultId: 0, cancelId: 0, message: '작업이 진행 중입니다.', detail: '지금 닫으면 작업이 중단됩니다. 이미 풀린 파일은 남아 있습니다.' });
    if (n === 0) return e.preventDefault();
    // 임시 파일 정리가 끝난 뒤 닫는다
    e.preventDefault();
    job.done.then(() => win?.close());
    stopJob();
  });
  win.on('closed', () => { win = null; ready = false; });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

app.whenReady().then(() => {
  const mac = process.platform === 'darwin';
  Menu.setApplicationMenu(mac ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null);
  openFiles(fromArgv(process.argv));
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});
app.on('window-all-closed', () => app.quit());

function stopJob() {
  job?.abort.abort();
  pwWait?.(null);
}
function askPassword(archive, retry) {
  return new Promise((resolve) => {
    pwWait = (v) => { pwWait = null; resolve(v); };
    win.webContents.send('ask-password', { archive, retry });
  });
}

/** 결과를 { ok, value | error } 로 통일해 화면에 돌려준다 */
function handle(name, fn) {
  ipcMain.handle(name, async (_e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; } catch (e) { return { ok: false, error: e.message, code: e.code }; }
  });
}
function handleJob(name, fn) {
  handle(name, async (...args) => {
    if (job) throw new Error('다른 작업이 진행 중입니다.');
    const abort = new AbortController();
    let finish;
    job = { abort, done: new Promise((r) => { finish = r; }) };
    let last = 0;
    const onProgress = (p) => {
      const now = Date.now();
      if (now - last < 80) return;
      last = now;
      win?.setProgressBar(Math.min(1, p.percent / 100));
      win?.webContents.send('progress', p);
    };
    try { return await fn({ signal: abort.signal, onProgress, askPassword }, ...args); } finally {
      job = null;
      win?.setProgressBar(-1);
      finish();
    }
  });
}

handle('ready', () => { ready = true; const f = pending; pending = []; return { files: f, platform: process.platform }; });
handle('classify', async (files) => Promise.all(files.map(async (p) => {
  const st = await fs.stat(p);
  return { path: p, name: path.basename(p), dir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, archive: !st.isDirectory() && isArchive(p), laterVolume: isLaterVolume(p) };
})));
handle('pick-files', async (kind) => {
  const mac = process.platform === 'darwin';
  const properties = kind === 'folders' ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections', ...(mac && kind === 'sources' ? ['openDirectory'] : [])];
  return (await dialog.showOpenDialog(win, { properties })).filePaths;
});
handle('pick-folder', async (defaultPath) => (await dialog.showOpenDialog(win, { defaultPath, properties: ['openDirectory', 'createDirectory'] })).filePaths[0] || null);

/** 기본 저장 위치: 압축파일 옆에, 공통된 이름의 새 폴더 */
handle('suggest-dest', (archives) => {
  if (!archives.length) return '';
  const stems = archives.map(archiveStem);
  let common = stems[0];
  for (const s of stems) while (!s.startsWith(common)) common = common.slice(0, -1);
  if (stems.length > 1) common = common.replace(/[-_ .(]*\d{0,3}$/, '');
  return path.join(path.dirname(archives[0]), common.length >= 2 ? common : '압축해제');
});
handle('suggest-output', async (sources, format) => {
  if (!sources.length) return '';
  const p = sources[0];
  const isDir = (await fs.stat(p)).isDirectory();
  const name = sources.length === 1 ? (isDir ? path.basename(p) : path.parse(p).name) : path.basename(path.dirname(p)) || '압축';
  return path.join(path.dirname(p), `${name}.${format}`);
});
handle('free-space', async (dest) => {
  for (let p = dest; ; p = path.dirname(p)) {
    try { const s = await fs.statfs(p); return s.bavail * s.bsize; } catch { if (path.dirname(p) === p) return null; }
  }
});

handleJob('list', (ctx, archive) => listWith(new Passwords(ctx.askPassword), archive, ctx.signal));
handleJob('analyze', (ctx, archives, opt) => analyze(archives, { ...opt, ...ctx }));
handleJob('extract', async (ctx, archives, dest, opt) => {
  const r = await extractAll(archives, dest, { ...opt, ...ctx });
  report = r.report;
  return { ...r, report: undefined };
});
handleJob('test', (ctx, archives) => testAll(archives, ctx));
handleJob('compress', (ctx, sources, output, opt) => z.compress(sources, output, { ...opt, signal: ctx.signal, onProgress: (percent) => ctx.onProgress({ phase: 'compress', percent }) }));

handle('report', (action, offset, limit) => {
  const rows = (report || []).filter((r) => r.action === action);
  return rows.slice(offset, offset + limit);
});
handle('save-report', async (dest) => {
  const { filePath } = await dialog.showSaveDialog(win, { defaultPath: path.join(dest, '..', 'dalcomsZip-결과.csv'), filters: [{ name: 'CSV', extensions: ['csv'] }] });
  if (!filePath) return null;
  const label = { duplicate: '중복 제외', renamed: '이름 변경', overwritten: '덮어씀', skipped: '건너뜀', error: '오류' };
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const rows = [['처리', '압축파일', '원래 경로', '남은(저장된) 파일', '비고'], ...(report || []).map((r) => [label[r.action], r.archive, r.path, r.target, r.note])];
  await fs.writeFile(filePath, '\uFEFF' + rows.map((r) => r.map(q).join(',')).join('\r\n'), 'utf8');
  return filePath;
});
handle('reveal', (p) => { shell.showItemInFolder(p); });
handle('open-folder', async (p) => {
  if (!(await fs.stat(p)).isDirectory()) throw new Error('폴더가 아닙니다.');
  await shell.openPath(p);
});
handle('check-update', updater.check);
handleJob('download-update', updater.download);
handle('install-update', () => { if (job) throw new Error('작업이 끝난 뒤 다시 시도하세요.'); return updater.install(); });
handle('open-releases', updater.openPage);
ipcMain.on('cancel', stopJob);
ipcMain.on('password', (_e, v) => pwWait?.(v));
