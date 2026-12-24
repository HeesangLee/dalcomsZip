'use strict';
const $ = (id) => document.getElementById(id);
const api = window.dalcoms;
const num = (n) => n.toLocaleString('ko-KR');
function size(b) {
  if (b < 1000) return `${b} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { b /= 1000; i++; } while (b >= 1000 && i < 3);
  return `${b.toFixed(b < 10 ? 1 : 0)} ${u[i]}`;
}
function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}
const baseName = (p) => p.split(/[\\/]/).pop();

// ---------- 공통 대화상자 ----------
function message(title, text = '', { confirm = false, ok = '확인' } = {}) {
  $('m-title').textContent = title; $('m-text').textContent = text;
  $('m-cancel').hidden = !confirm; $('m-ok').textContent = ok;
  const d = $('d-msg');
  d.showModal();
  return new Promise((res) => {
    let v = false;
    $('m-ok').onclick = () => { v = true; d.close(); };
    $('m-cancel').onclick = () => d.close();
    d.onclose = () => res(v);
  });
}
const PHASE = { analyze: '분석 중', extract: '푸는 중', merge: '비교하며 옮기는 중', test: '검사 중', compress: '압축하는 중', update: '내려받는 중' };

/** 진행 창을 띄우고 작업 실행. 취소·실패하면 undefined */
async function work(title, fn) {
  const d = $('d-work');
  $('w-title').textContent = title; $('w-bar').removeAttribute('value');
  $('w-text').textContent = '준비 중'; $('w-stats').textContent = '';
  $('w-cancel').disabled = false; $('w-cancel').textContent = '취소';
  d.showModal();
  try { return await fn(); } catch (e) {
    d.close();
    if (!e.message.endsWith('CANCELLED')) await message('작업을 마치지 못했습니다', e.message.replace(/^Error: /, ''));
    return undefined;
  } finally { d.close(); }
}
api.onProgress((p) => {
  $('w-bar').value = p.percent;
  $('w-text').textContent = p.archive ? `${PHASE[p.phase]} (${p.index + 1}/${p.count}) ${baseName(p.archive)}` : `${PHASE[p.phase]} ${Math.round(p.percent)}%`;
  if (p.stats) $('w-stats').textContent = `저장 ${num(p.stats.saved)}개 · 중복 제외 ${num(p.stats.duplicates)}개 · 이름 변경 ${num(p.stats.renamed)}개`;
});
const cancel = () => { $('w-cancel').disabled = true; $('w-cancel').textContent = '정리 중'; api.cancel(); };
$('w-cancel').onclick = cancel;
$('d-work').addEventListener('cancel', (e) => { e.preventDefault(); cancel(); });

api.onAskPassword(({ archive, retry }) => {
  $('p-text').textContent = baseName(archive); $('p-err').hidden = !retry; $('p-input').value = '';
  const d = $('d-pw');
  d.returnValue = '';
  d.showModal(); $('p-input').focus();
  d.onclose = () => { api.password(d.returnValue === 'ok' ? $('p-input').value : null); $('p-input').value = ''; };
});
$('p-skip').onclick = () => $('d-pw').close('');

// ---------- 탭 ----------
function tab(which) {
  for (const t of ['x', 'c']) { $(`tab-${t}`).setAttribute('aria-selected', t === which); $(`view-${t}`).hidden = t !== which; }
}
$('tab-x').onclick = () => tab('x');
$('tab-c').onclick = () => tab('c');
const current = () => ($('view-x').hidden ? 'c' : 'x');

// ---------- 파일 목록 ----------
const lists = { x: [], c: [] };
const touched = { dest: false, scope: false, out: false };

async function add(kind, paths) {
  if (!paths.length) return;
  let items;
  try { items = await api.classify(paths); } catch (e) { await message('파일을 읽을 수 없습니다', e.message); return; }
  const rejected = [];
  for (const it of items) {
    if (lists[kind].some((o) => o.path === it.path)) continue;
    if (kind === 'x' && it.laterVolume) continue; // 분할 조각은 첫 조각에 포함
    if (kind === 'x' && !it.archive) { rejected.push(it.name); continue; }
    lists[kind].push(it);
  }
  if (kind === 'x') lists.x.sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
  await refresh(kind);
  if (rejected.length) await message('지원하지 않는 파일은 뺐습니다', rejected.slice(0, 8).join('\n') + (rejected.length > 8 ? `\n외 ${rejected.length - 8}개` : ''));
}

async function refresh(kind) {
  const l = lists[kind];
  $(`${kind}-empty`).hidden = l.length > 0; $(`${kind}-list`).hidden = !l.length;
  $(`${kind}-clear`).disabled = $(`${kind}-go`).disabled = !l.length;
  $(`${kind}-sum`).textContent = l.length ? `${num(l.length)}개 · ${size(l.reduce((s, i) => s + i.size, 0))}` : '';
  $(`${kind}-list`).replaceChildren(...l.map((it) => {
    const li = el('li', {}, el('span', { className: 'grow ellipsis', textContent: it.name, title: it.path }));
    if (it.state) li.append(el('span', { className: `state ${it.state.ok ? 'ok' : 'bad'}`, textContent: it.state.text, title: it.state.text }));
    li.append(el('span', { className: 'size', textContent: it.dir ? '폴더' : size(it.size) }));
    if (kind === 'x') li.append(el('button', { textContent: '내용 보기', className: 'quiet', onclick: () => browse(it) }));
    li.append(el('button', { textContent: '빼기', className: 'quiet', ariaLabel: `${it.name} 빼기`, onclick: () => { lists[kind] = lists[kind].filter((o) => o !== it); refresh(kind); } }));
    return li;
  }));
  if (kind === 'x') {
    $('x-test').disabled = $('x-analyze').disabled = !l.length;
    clearPreview();
    // 하나만 풀 때는 폴더 구성을 지키고, 여러 개일 때는 폴더를 넘어 비교하는 것이 기본
    if (!touched.scope) setScope(l.length > 1 ? 'name' : 'path');
    if (!touched.dest) $('x-dest').value = await api.suggestDest(l.map((i) => i.path));
  } else if (!touched.out) await suggestOut();
}
for (const k of ['x', 'c']) $(`${k}-clear`).onclick = () => { lists[k] = []; touched.dest = touched.scope = touched.out = false; refresh(k); };
$('x-add').onclick = async () => add('x', await api.pickFiles('archives'));
$('c-add').onclick = async () => add('c', await api.pickFiles('files'));
$('c-addf').onclick = async () => add('c', await api.pickFiles('folders'));

// ---------- 끌어다 놓기 ----------
let depth = 0;
const busy = () => !!document.querySelector('dialog[open]');
const isFiles = (e) => e.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (e) => { if (isFiles(e) && !busy()) { depth++; $('drop').hidden = false; } });
addEventListener('dragleave', (e) => { if (isFiles(e) && depth && !--depth) $('drop').hidden = true; });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault(); depth = 0; $('drop').hidden = true;
  if (busy()) return;
  dropped([...e.dataTransfer.files].map((f) => api.pathOf(f)).filter(Boolean));
});
/** 압축파일만 놓으면 풀기, 다른 파일이 섞이면 압축하기. 압축하기 화면에서는 항상 압축 대상 */
async function dropped(paths) {
  if (!paths.length) return;
  if (current() === 'x') {
    const items = await api.classify(paths).catch(() => []);
    if (items.some((i) => !i.archive && !i.laterVolume) && !lists.x.length) tab('c');
  }
  await add(current(), paths);
}

// ---------- 압축 풀기 ----------
const setScope = (v) => { document.querySelector(`[name=scope][value=${v}]`).checked = true; };
const xopt = () => ({
  scope: document.querySelector('[name=scope]:checked').value, conflict: $('x-conflict').value,
  separate: $('x-separate').checked, flatten: $('x-flatten').checked, skipJunk: $('x-junk').checked,
});
const clearPreview = () => { $('x-preview').hidden = true; };
for (const r of document.querySelectorAll('[name=scope]')) r.onchange = () => { touched.scope = true; clearPreview(); };
for (const id of ['x-separate', 'x-flatten', 'x-junk']) $(id).onchange = clearPreview;
$('x-conflict').onchange = () => { $('scope').disabled = $('x-conflict').value !== 'smart'; clearPreview(); };
$('x-dest').oninput = () => { touched.dest = !!$('x-dest').value.trim(); };
$('x-pick').onclick = async () => { const p = await api.pickFolder($('x-dest').value || undefined); if (p) { $('x-dest').value = p; touched.dest = true; } };

const rows = (pairs) => el('dl', {}, ...pairs.flatMap(([k, v, key]) => [el('dt', { textContent: k, className: key ? 'key' : '' }), el('dd', { textContent: v, className: key ? 'key' : '' })]));

$('x-analyze').onclick = async () => {
  const paths = lists.x.map((i) => i.path);
  const a = await work('겹치는 파일을 찾고 있습니다', () => api.analyze(paths, xopt()));
  if (!a) return;
  const free = await api.freeSpace($('x-dest').value);
  const box = $('x-preview');
  box.replaceChildren(rows([
    ['들어 있는 파일', `${num(a.files)}개 · ${size(a.bytes)}`],
    ['중복 제외', `${num(a.duplicates)}개 · ${size(a.duplicateBytes)}`],
    ['이름 바꿔 저장', `${num(a.renamed)}개`],
    ['풀고 나면', `${num(a.saved)}개 · ${size(a.savedBytes)}`, true],
    ...(free === null ? [] : [['디스크 여유', size(free)]]),
  ]));
  if (free !== null && a.savedBytes > free) box.append(el('p', { className: 'error', textContent: '여유 공간이 부족합니다. 다른 디스크의 폴더를 선택하세요.' }));
  for (const f of a.failed) box.append(el('p', { className: 'error wrap', textContent: `${baseName(f.archive)}: ${f.message}` }));
  box.hidden = false; box.scrollIntoView({ block: 'end' });
};

async function runExtract(paths, opt) {
  const dest = $('x-dest').value.trim();
  if (!/^(\/|[a-z]:[\\/]|\\\\)/i.test(dest)) { await message('저장할 폴더를 선택하세요'); return; }
  if (opt.conflict === 'overwrite' && !(await message('기존 파일을 덮어쓸까요?', `${dest}\n이 폴더에 같은 이름의 파일이 있으면 되돌릴 수 없이 바뀝니다.`, { confirm: true, ok: '덮어쓰며 풀기' }))) return;
  const r = await work(paths.length > 1 ? `압축파일 ${paths.length}개를 풀고 있습니다` : '압축을 풀고 있습니다', () => api.extract(paths, dest, opt));
  if (r) await showResult(r);
}
$('x-go').onclick = () => runExtract(lists.x.map((i) => i.path), xopt());

$('x-test').onclick = async () => {
  const res = await work('압축파일에 이상이 없는지 검사합니다', () => api.test(lists.x.map((i) => i.path)));
  if (!res) return;
  for (const r of res) { const it = lists.x.find((i) => i.path === r.archive); if (it) it.state = { ok: r.ok, text: r.ok ? '정상' : r.message }; }
  await refresh('x');
  const bad = res.filter((r) => !r.ok);
  await message(bad.length ? `${bad.length}개 파일에 문제가 있습니다` : '모두 정상입니다', bad.map((r) => `${baseName(r.archive)}: ${r.message}`).join('\n'));
};

// ---------- 결과 ----------
async function showResult(r) {
  const s = r.stats;
  $('r-title').textContent = r.failed.length ? '일부 문제가 있었습니다' : '압축을 풀었습니다';
  const fig = (n, t) => el('div', {}, el('b', { textContent: n }), el('span', { textContent: t }));
  $('r-body').replaceChildren(el('div', { className: 'figures' },
    fig(num(s.saved), '저장한 파일'), fig(num(s.duplicates), '중복이라 뺀 파일'), fig(size(s.duplicateBytes), '아낀 공간'), fig(num(s.renamed), '이름 바꿔 저장')));
  if (r.failed.length) $('r-body').append(el('ul', { className: 'fails' }, ...r.failed.map((f) => el('li', { textContent: `${baseName(f.archive)}: ${f.message}` }))));
  const tabs = [['duplicate', '중복 제외', s.duplicates], ['renamed', '이름 변경', s.renamed], ['overwritten', '덮어씀', s.overwritten], ['skipped', '건너뜀', s.skipped], ['error', '오류', s.errors]].filter(([k, , n]) => n || ['duplicate', 'renamed'].includes(k));
  const show = async (action, btn) => {
    for (const b of $('r-tabs').children) b.setAttribute('aria-pressed', b === btn);
    const box = $('r-rows');
    box.replaceChildren(); box.scrollTop = 0;
    let end = false; let loading = false;
    const more = async () => {
      if (end || loading) return;
      loading = true;
      const list = await api.report(action, box.childElementCount, 200);
      box.append(...list.map((x) => el('div', {}, x.path || x.archive, el('small', { textContent: x.target ? `${action === 'renamed' ? '저장된 이름' : '남긴 파일'}: ${x.target}  (${x.archive})` : x.note }))));
      end = list.length < 200; loading = false;
      if (!box.childElementCount) box.append(el('div', { className: 'none', textContent: '해당하는 파일이 없습니다.' }));
    };
    box.onscroll = () => { if (box.scrollTop + box.clientHeight > box.scrollHeight - 300) more(); };
    await more();
  };
  $('r-tabs').replaceChildren(...tabs.map(([k, t, n]) => { const b = el('button', { textContent: `${t} ${num(n)}` }); b.onclick = () => show(k, b); return b; }));
  $('r-open').onclick = () => api.openFolder(r.dest);
  $('r-save').onclick = async () => { const p = await api.saveReport(r.dest); if (p) api.reveal(p); };
  await show(tabs[0][0], $('r-tabs').children[0]);
  $('d-result').showModal();
}
$('r-close').onclick = () => $('d-result').close();

// ---------- 내용 보기 ----------
const ROW = 30;
let B = null;
async function browse(it) {
  const r = await work('목록을 읽고 있습니다', () => api.list(it.path));
  if (!r) return;
  B = { it, files: r.entries.filter((e) => !e.dir), cwd: '', picked: new Set(), view: [] };
  $('b-title').textContent = it.name; $('b-search').value = '';
  $('d-browse').showModal();
  renderBrowse();
}
function renderBrowse() {
  const q = $('b-search').value.trim().normalize('NFC').toLowerCase();
  const dirs = new Map(); const files = [];
  for (const f of B.files) {
    if (q) { if (f.path.toLowerCase().includes(q)) files.push({ label: f.path, items: [f], size: f.size, date: f.modified }); continue; }
    if (!f.path.startsWith(B.cwd)) continue;
    const rest = f.path.slice(B.cwd.length); const i = rest.indexOf('/');
    if (i < 0) { files.push({ label: rest, items: [f], size: f.size, date: f.modified }); continue; }
    const d = rest.slice(0, i);
    if (!dirs.has(d)) dirs.set(d, { label: d, folder: true, items: [], size: 0, date: '' });
    const o = dirs.get(d); o.items.push(f); o.size += f.size;
  }
  const by = (a, b) => a.label.localeCompare(b.label, 'ko', { numeric: true });
  B.view = [...[...dirs.values()].sort(by), ...files.sort(by)];
  $('b-path').textContent = q ? `찾은 파일 ${num(files.length)}개` : `/${B.cwd}`;
  $('b-up').disabled = !B.cwd || !!q;
  $('b-space').style.height = `${B.view.length * ROW}px`;
  $('b-rows').scrollTop = 0;
  paint();
}
/** 수만 개 파일도 가볍게: 화면에 보이는 줄만 그린다 */
function paint() {
  const box = $('b-rows');
  const from = Math.max(0, Math.floor(box.scrollTop / ROW) - 5);
  const to = Math.min(B.view.length, Math.ceil((box.scrollTop + box.clientHeight) / ROW) + 5);
  $('b-space').replaceChildren(...B.view.slice(from, to).map((v, i) => {
    const n = v.items.filter((f) => B.picked.has(f)).length;
    const cb = el('input', { type: 'checkbox', checked: n === v.items.length, indeterminate: n > 0 && n < v.items.length, ariaLabel: `${v.label} 선택` });
    cb.onchange = () => { for (const f of v.items) cb.checked ? B.picked.add(f) : B.picked.delete(f); paint(); };
    const name = v.folder
      ? el('button', { className: 'folder ellipsis', textContent: `${v.label}/`, onclick: () => { B.cwd += `${v.label}/`; renderBrowse(); } })
      : el('span', { className: 'ellipsis', textContent: v.label, title: v.label });
    const row = el('div', { className: 'vrow' }, cb, name, el('span', { textContent: size(v.size) }), el('span', { className: 'muted', textContent: v.folder ? `파일 ${num(v.items.length)}개` : v.date }));
    row.style.top = `${(from + i) * ROW}px`;
    return row;
  }));
  const all = B.view.length > 0 && B.view.every((v) => v.items.every((f) => B.picked.has(f)));
  $('b-all').checked = all;
  $('b-sum').textContent = B.picked.size ? `${num(B.picked.size)}개 선택 · ${size([...B.picked].reduce((s, f) => s + f.size, 0))}` : `파일 ${num(B.files.length)}개`;
  $('b-go').disabled = !B.picked.size;
}
$('b-rows').onscroll = paint;
$('b-search').oninput = renderBrowse;
$('b-up').onclick = () => { B.cwd = B.cwd.replace(/[^/]+\/$/, ''); renderBrowse(); };
$('b-all').onchange = () => { for (const v of B.view) for (const f of v.items) $('b-all').checked ? B.picked.add(f) : B.picked.delete(f); paint(); };
$('b-close').onclick = () => $('d-browse').close();
$('b-go').onclick = async () => {
  const only = { [B.it.path]: [...B.picked].map((f) => f.raw) };
  $('d-browse').close();
  await runExtract([B.it.path], { ...xopt(), separate: false, only });
};

// ---------- 압축하기 ----------
async function suggestOut() { $('c-out').value = await api.suggestOutput(lists.c.map((i) => i.path), $('c-format').value); }
$('c-out').oninput = () => { touched.out = !!$('c-out').value.trim(); };
$('c-pick').onclick = async () => {
  const p = await api.pickFolder(); if (!p) return;
  const sep = p.includes('\\') ? '\\' : '/';
  $('c-out').value = p.replace(/[\\/]$/, '') + sep + (baseName($('c-out').value) || `압축.${$('c-format').value}`);
  touched.out = true;
};
function formatChanged() {
  const f = $('c-format').value;
  const pw = f === 'zip' || f === '7z';
  $('c-pw').disabled = $('c-pw2').disabled = !pw;
  if (!pw) $('c-pw').value = $('c-pw2').value = '';
  $('c-hide-l').hidden = f !== '7z';
  $('c-level').disabled = f === 'tar';
  $('c-out').value = $('c-out').value.replace(/(\.tar\.(gz|xz)|\.(zip|7z|tar))$/i, `.${f}`);
}
$('c-format').onchange = formatChanged;
formatChanged();
$('c-go').onclick = async () => {
  const format = $('c-format').value;
  let out = $('c-out').value.trim();
  if (!/^(\/|[a-z]:[\\/]|\\\\)/i.test(out)) { await message('저장할 파일 위치를 선택하세요'); return; }
  if (!out.toLowerCase().endsWith(`.${format}`)) out += `.${format}`;
  if ($('c-pw').value !== $('c-pw2').value) { await message('암호가 서로 다릅니다', '두 칸에 같은 암호를 입력하세요.'); return; }
  const total = lists.c.reduce((s, i) => s + i.size, 0);
  const hasDir = lists.c.some((i) => i.dir);
  const r = await work('압축하고 있습니다', () => api.compress(lists.c.map((i) => i.path), out, {
    format, level: Number($('c-level').value), password: $('c-pw').value, hideNames: $('c-hide').checked, split: $('c-split').value, skipJunk: $('c-junk').checked,
  }));
  if (!r) return;
  $('c-pw').value = $('c-pw2').value = '';
  const ratio = !hasDir && total ? ` (원본의 ${Math.round((r.bytes / total) * 100)}%)` : '';
  if (await message('압축했습니다', `${r.output}\n${size(r.bytes)}${ratio}${r.warning ? `\n\n${r.warning}` : ''}`, { confirm: true, ok: '폴더에서 보기' })) api.reveal(r.output);
};
$('m-text').style.whiteSpace = 'pre-line';

// ---------- 업데이트 ----------
let update = null;
function showUpdate(u) {
  update = u;
  const b = $('u-check');
  b.textContent = u.latest ? `새 버전 ${u.latest} 설치` : `버전 ${u.current} · 업데이트 확인`;
  b.classList.toggle('new', !!u.latest);
}
$('u-check').onclick = async () => {
  const b = $('u-check');
  if (!update?.latest) {
    b.disabled = true;
    try { showUpdate(await api.checkUpdate()); } catch (e) { await message('업데이트를 확인하지 못했습니다', e.message); return; } finally { b.disabled = false; }
    if (busy()) return;
    if (!update.latest) { await message('최신 버전입니다', `dalcomsZip ${update.current}`); return; }
  }
  if (update.manual) {
    if (await message(`새 버전 ${update.latest}이 있습니다`, '무설치본은 새 파일을 직접 내려받아야 합니다.', { confirm: true, ok: '내려받기 페이지 열기' })) api.openReleases();
    return;
  }
  if (!(await message(`새 버전 ${update.latest}이 있습니다`, `지금 버전은 ${update.current}입니다.\n내려받은 뒤 앱을 다시 시작합니다.`, { confirm: true, ok: '업데이트' }))) return;
  const done = await work('업데이트를 내려받고 있습니다', async () => { await api.downloadUpdate(); return true; });
  if (!done) return;
  try { await api.installUpdate(); } catch (e) {
    if (await message('업데이트를 설치하지 못했습니다', e.message, { confirm: true, ok: '내려받기 페이지 열기' })) api.openReleases();
  }
};

// ---------- 시작 ----------
api.onOpenFiles((files) => { if (!busy()) dropped(files); });
setScope('path');
api.ready().then(({ files }) => dropped(files));
api.checkUpdate().then(showUpdate, () => {}); // 시작할 때 조용히 한 번
