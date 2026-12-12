/* 字体收藏夹 · 随文件夹同步  v1.8.1
 *
 * 把收藏同时存在两个地方：
 *   1) 浏览器（字体收藏夹自己那套 localStorage + IndexedDB）
 *   2) data/default-user/user/files/  —— 跟着文件夹走
 *        fontlib_index.json     清单：在线字体存链接，本地字体存文件名
 *        fontlib_<id>.woff2     本地字体文件本体
 *
 * 打开酒馆 → 文件夹里有新的就拉回来；面板里改了收藏 → 几秒后写回文件夹。
 * 不依赖服务端插件，只用酒馆自带的 /api/files 接口。
 */

const INDEX_NAME = 'fontlib_index.json';
const FILE_PREFIX = 'fontlib_';
const KEY_BASE = 'kk_font_library_v1:';
const STATE_KEY = 'kkfl_sync_state';
const DB_NAME = 'kk-st-font-library';
const STORE = 'fonts';
const SAFETY_MS = 60 * 1000;

const DEFAULTS = {
  entries: [],
  activeId: '',
  enabled: true,
  weight: 400,
  weightScope: 'off',
  scope: 'chat',
  pageSize: 10,
  previewBoldMode: 'stroke',
  previewLanguage: 'zh-CN',
  customSample: '',
};

const log = (...args) => console.info('[fontlib-sync]', ...args);
const nowIso = () => new Date().toISOString();

let handle = 'default-user';
let settingsKey = KEY_BASE + handle;
let stateKey = STATE_KEY + ':' + handle;
let state = { stamp: '', sig: '', files: [] };
let lastIndex = null;
let busy = false;
let started = false;

/* ---------------- 基础工具 ---------------- */

function requestHeaders() {
  try {
    return window.SillyTavern.getContext().getRequestHeaders() || {};
  } catch {
    return {};
  }
}

function jsonHeaders() {
  return { ...requestHeaders(), 'Content-Type': 'application/json' };
}

function bytesToBase64(bytes) {
  let out = '';
  // 每段必须是 3 的倍数：否则每段末尾都会被补上 '=', 拼起来以后服务端只解到第一个 '='
  // （之前用 0x8000 就踩了这个坑，5.8 MB 的字体只存进去 32 KB）。
  const chunk = 32766;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
  }
  return out;
}

function textToBase64(text) {
  return bytesToBase64(new TextEncoder().encode(text));
}

async function blobToBase64(blob) {
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

function readSettings() {
  try {
    const raw = localStorage.getItem(settingsKey);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeSettings(settings) {
  localStorage.setItem(settingsKey, JSON.stringify(settings));
}

function loadState() {
  try {
    const raw = localStorage.getItem(stateKey);
    if (raw) return { stamp: '', sig: '', files: [], ...JSON.parse(raw) };
  } catch { /* ignore */ }
  return { stamp: '', sig: '', files: [] };
}

function saveState() {
  try { localStorage.setItem(stateKey, JSON.stringify(state)); } catch { /* ignore */ }
}

function localSig(settings) {
  if (!settings) return '';
  return JSON.stringify({
    entries: (settings.entries || []).map(e => [e.id, e.type, e.name, e.url || e.filename || '']),
    activeId: settings.activeId,
    enabled: settings.enabled,
    weight: settings.weight,
    weightScope: settings.weightScope,
    scope: settings.scope,
  });
}

function pickPrefs(settings) {
  return {
    activeId: settings.activeId || '',
    enabled: settings.enabled !== false,
    weight: settings.weight,
    weightScope: settings.weightScope,
    scope: settings.scope,
    pageSize: settings.pageSize,
    previewBoldMode: settings.previewBoldMode,
    previewLanguage: settings.previewLanguage,
  };
}

function cleanPrefs(prefs) {
  const out = {};
  if (!prefs || typeof prefs !== 'object') return out;
  if (typeof prefs.activeId === 'string') out.activeId = prefs.activeId;
  if (typeof prefs.enabled === 'boolean') out.enabled = prefs.enabled;
  if (Number.isFinite(Number(prefs.weight))) out.weight = Number(prefs.weight);
  if (['off', 'chat', 'global'].includes(prefs.weightScope)) out.weightScope = prefs.weightScope;
  if (['chat', 'global', 'all'].includes(prefs.scope)) out.scope = prefs.scope;
  if (Number(prefs.pageSize) > 0) out.pageSize = Math.round(Number(prefs.pageSize));
  if (['stroke', 'native'].includes(prefs.previewBoldMode)) out.previewBoldMode = prefs.previewBoldMode;
  if (['zh-CN', 'ja', 'en', 'ko', 'all', 'custom'].includes(prefs.previewLanguage)) out.previewLanguage = prefs.previewLanguage;
  return out;
}

function fileExt(filename) {
  const match = /\.(woff2?|ttf|otf)$/i.exec(String(filename || ''));
  return match ? match[1].toLowerCase() : 'woff2';
}

/* ---------------- IndexedDB（和字体收藏夹共用） ---------------- */

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  }).catch(error => { dbPromise = null; throw error; });
  return dbPromise;
}

async function dbGet(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(id);
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    } catch (error) {
      dbPromise = null;
      reject(error);
    }
  });
}

async function dbPut(id, blob) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(blob, id);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    } catch (error) {
      dbPromise = null;
      reject(error);
    }
  });
}

/* ---------------- 服务端文件 ---------------- */

async function fetchIndex() {
  const response = await fetch(`/user/files/${INDEX_NAME}?t=${Date.now()}`, {
    cache: 'no-store',
    headers: requestHeaders(),
  });
  if (!response.ok) return null;
  const text = (await response.text()).replace(/^\uFEFF/, '');
  try {
    const data = JSON.parse(text);
    return data && Array.isArray(data.entries) ? data : null;
  } catch {
    return null;
  }
}

async function uploadFile(name, base64) {
  const response = await fetch('/api/files/upload', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ name, data: base64 }),
  });
  if (!response.ok) throw new Error(`上传 ${name} 失败（HTTP ${response.status}）`);
}

async function removeFile(name) {
  try {
    await fetch('/api/files/delete', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ path: `user/files/${name}` }),
    });
  } catch { /* 删不掉就留着，index 里已经不引用它 */ }
}

async function downloadFont(file, id) {
  const response = await fetch(`/user/files/${file}?t=${Date.now()}`, { cache: 'no-store', headers: requestHeaders() });
  if (!response.ok) return false;
  await dbPut(id, await response.blob());
  return true;
}

/* ---------------- 拉取 / 写回 ---------------- */

async function applyIndex(index, mergeLocal) {
  const previous = readSettings();
  const entries = index.entries.map(({ file, ...entry }) => entry);
  if (mergeLocal && previous && Array.isArray(previous.entries)) {
    // 文件夹里的清单比本机记得的还旧（比如拿到的是旧备份）：把本机多出来的条目留住，稍后重新写回。
    const known = new Set(entries.map(entry => entry.id));
    for (const entry of previous.entries) {
      if (entry && entry.id && !known.has(entry.id)) entries.push(entry);
    }
  }
  const settings = { ...DEFAULTS, ...(previous || {}), entries, ...cleanPrefs(index.prefs) };
  if (!settings.entries.some(entry => entry.id === settings.activeId)) {
    settings.activeId = settings.entries[0] ? settings.entries[0].id : '';
  }

  let fonts = 0;
  for (const entry of index.entries) {
    if (!entry.file || entry.type !== 'local') continue;
    try {
      const existing = await dbGet(entry.id);
      if (existing && (!entry.size || existing.size === entry.size)) continue;
      if (await downloadFont(entry.file, entry.id)) fonts += 1;
    } catch (error) {
      log('字体文件下载失败：' + entry.name, error);
    }
  }

  const changed = !previous || localSig(previous) !== localSig(settings);
  writeSettings(settings);
  state = { stamp: index.updatedAt || '', sig: localSig(settings), files: index.entries.map(e => e.file).filter(Boolean) };
  saveState();
  log(`已从文件夹读取：${entries.length} 条${fonts ? `、补了 ${fonts} 个字体文件` : ''}`);
  return changed;
}

async function push() {
  if (busy) return;
  busy = true;
  try {
    const settings = readSettings();
    if (!settings || !Array.isArray(settings.entries)) {
      log('浏览器里还没有收藏，先不写回。');
      return;
    }

    const entries = [];
    const files = [];
    for (const entry of settings.entries) {
      if (entry.type === 'local') {
        const file = FILE_PREFIX + entry.id + '.' + fileExt(entry.filename);
        const blob = await dbGet(entry.id).catch(() => null);
        const size = blob ? blob.size : 0;
        entries.push({
          id: entry.id,
          type: 'local',
          name: entry.name,
          filename: entry.filename,
          variable: Boolean(entry.variable),
          fileWeight: entry.fileWeight || 400,
          file,
          ...(size ? { size } : {}),
        });
        files.push(file);
        // 旧清单没有 size 字段，或者本地文件大小变了（比如上次只存进去半截），就重传。
        const old = lastIndex && (lastIndex.entries || []).find(item => item.id === entry.id && item.file === file);
        if (!old || old.size !== size) {
          if (blob) await uploadFile(file, await blobToBase64(blob));
          else log('本地字体文件不在浏览器里，跳过：' + entry.name);
        }
      } else {
        entries.push({ id: entry.id, type: 'remote', name: entry.name, url: entry.url, family: entry.family });
      }
    }

    const payload = { app: 'st-fontlib-sync', schema: 1, updatedAt: nowIso(), entries, prefs: pickPrefs(settings) };
    await uploadFile(INDEX_NAME, textToBase64(JSON.stringify(payload)));

    if (lastIndex) {
      for (const old of lastIndex.entries || []) {
        if (!old.file || files.includes(old.file)) continue;
        const stillUsed = entries.some(entry => entry.file === old.file);
        if (!stillUsed) await removeFile(old.file);
      }
    }

    lastIndex = payload;
    state = { stamp: payload.updatedAt, sig: localSig(settings), files };
    saveState();
    log(`已写回文件夹：${entries.length} 条${files.length ? `、${files.length} 个字体文件` : ''}`);
  } catch (error) {
    log('写回失败：' + error.message);
  } finally {
    busy = false;
  }
}

async function tick() {
  const settings = readSettings();
  if (!settings) return;
  if (localSig(settings) !== state.sig) await push();
}

/* ---------------- 启动 ---------------- */

async function main() {
  try {
    const { getCurrentUserHandle } = await import('/scripts/user.js');
    handle = getCurrentUserHandle() || 'default-user';
  } catch { /* 用默认 handle */ }
  settingsKey = KEY_BASE + handle;
  stateKey = STATE_KEY + ':' + handle;
  state = loadState();

  let index = null;
  try {
    index = await fetchIndex();
  } catch (error) {
    log('读取文件夹失败：' + error.message);
    return;
  }

  if (!index) {
    // 文件夹里还没有清单：把浏览器里现成的这份写上去
    await push();
    startWatcher();
    return;
  }

  lastIndex = index;
  if (index.updatedAt && index.updatedAt === state.stamp) {
    // 和上次一致，只需要盯着浏览器这一侧的变化
  } else {
    const stale = Boolean(state.stamp) && Boolean(index.updatedAt) && index.updatedAt < state.stamp;
    const changed = await applyIndex(index, stale);
    if (stale) await push();
    if (changed) {
      log('页面即将刷新一次，让字体面板读到新数据。');
      location.reload();
      return;
    }
  }

  // 旧清单没有 size 字段（1.8.1 之前写的），里面可能是被截断的字体文件，重传一次。
  if ((index.entries || []).some(entry => entry.type === 'local' && !entry.size)) await push();

  startWatcher();
}

let pushTimer = 0;

function startWatcher() {
  if (started) return;
  started = true;
  // 面板每次保存都会喊一声，这时才去写回；平时不开定时器。
  document.addEventListener('kkfl:settings-changed', () => {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(tick, 1200);
  });
  // 兜底：万一有改动没经过面板（比如别的脚本直接写 localStorage），一分钟才查一次。
  setInterval(tick, SAFETY_MS);
}

let booted = false;

/** 由 index.js 在 boot() 末尾调用，保证只跑一次。 */
export function startSync() {
  if (booted) return;
  booted = true;
  main().catch(error => console.error('[fontlib-sync]', error));
}
