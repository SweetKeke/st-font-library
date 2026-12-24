/* SillyTavern Font Library */
import { fallbackFor, pruneFallbacks, readFallback } from './fallback.js';
const EXT_KEY = 'kk_font_library_v1';
// Keep in sync with manifest.json.
const VERSION = '2.1.1';
const DB_NAME = 'kk-st-font-library';
const STORE = 'fonts';
const STYLE_ID = 'kk-font-library-applied';
const PANEL_ID = 'kk-font-library-panel';
const PREVIEW_SAMPLES = {
  'zh-CN': '山有木兮木有枝，\n心悦君兮君不知。',
  ja: '窓辺に月の光が差す。「あの手紙、まだ覚えてる？」',
  en: '“Still awake?” The quick brown fox jumps over the lazy dog!',
  ko: '창가에 달빛이 비쳤다. “그 편지, 아직 기억해?”',
};
const DEFAULTS = { entries: [], followIds: [], activeId: '', enabled: true, weight: 400, weightScope: 'off', scope: 'chat', pageSize: 10, previewBoldMode: 'stroke', previewLanguage: 'zh-CN', customSample: '' };
let settings, save;
let currentPage = 1;
let storageKey;
let activeFace;
let activeFamily;
let fallbackFamilies = [];
let fallbackNote='';
function setFallbackNote(text){
  fallbackNote=text;
  const el=byId('kkfl-fallback-note');
  if(el) el.textContent=text;
}
const fallbackFaces = new Set();
const fallbackLinks = new Set();
let onlineBase;
let onlineWeights = [];
let onlineVariable = false;
let currentToken = 0;
const byId = (id) => document.getElementById(id);
const uuid = () => (crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`);
const quoteCss = (s) => `"${String(s).replace(/[\\"\n\r\f]/g, '')}"`;
const info = (m, error = false) => { const el = byId('kkfl-status'); if (el) { el.textContent=m; el.classList.toggle('error', error); } if (error) console.error('[Font Library]', m); };
const EXTENSION_ID = 'third-party/st-font-library';
const EXTENSION_NAME = 'st-font-library';
const UPDATE_CACHE_KEY = 'kkfl-update-check';
let updateBusy = false;
let updateAbort = null;
async function extensionTarget() {
  const { extensionTypes } = await import('/scripts/extensions.js');
  const type = extensionTypes[EXTENSION_ID];
  if (!['local', 'global'].includes(type)) throw new Error('未能识别字体库的安装位置，请通过「管理扩展程序」更新。');
  return { extensionName: EXTENSION_NAME, global: type === 'global' };
}
async function extensionRequest(path, payload, timeout = 20000, controller = null) {
  // The server runs a real git fetch here; without a timeout the button can hang forever.
  const ctrl = controller || new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const response = await fetch('/api/extensions/' + path, {
      method: 'POST',
      headers: window.SillyTavern.getContext().getRequestHeaders(),
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!response.ok) throw new Error('更新请求失败（HTTP ' + response.status + '）。请检查酒馆终端日志。');
    return await response.json();
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new Error('请求超时或已取消。酒馆访问 GitHub 可能较慢，请稍后重试；若刚才已经更新过，直接刷新页面即可。');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
// The update endpoint can stall after a successful pull (it fetches again before replying),
// so watch the served files instead of trusting the response.
async function extensionFileStamp() {
  try {
    const response = await fetch(`/scripts/extensions/${EXTENSION_ID}/index.js?ts=${Date.now()}`, {
      method: 'HEAD',
      cache: 'no-store',
    });
    if (!response.ok) return '';
    return response.headers.get('last-modified') || response.headers.get('etag') || '';
  } catch {
    return '';
  }
}
function setUpdateBadge(visible) {
  const badge = byId('kkfl-update-badge');
  if (badge) badge.hidden = !visible;
}
// Quiet check on load: the hint sits next to the update button, never a popup.
async function checkForUpdates(force = false) {
  if (updateBusy) return;
  try {
    const cached = sessionStorage.getItem(UPDATE_CACHE_KEY);
    if (!force && cached) {
      const { at, stale } = JSON.parse(cached);
      // 只缓存两分钟：刚推送完刷新一下页面就能看到「有新版本」，不用等半小时。
      if (Date.now() - at < 2 * 60 * 1000) { setUpdateBadge(Boolean(stale)); return; }
    }
    const version = await extensionRequest('version', await extensionTarget());
    const stale = Boolean(version.currentCommitHash) && !version.isUpToDate;
    sessionStorage.setItem(UPDATE_CACHE_KEY, JSON.stringify({ at: Date.now(), stale }));
    setUpdateBadge(stale);
  } catch (error) {
    console.debug('[Font Library] 检查更新失败：', error.message);
  }
}

let dbPromise;
function getDb() {
  // Keep one connection: opening IndexedDB per operation made bulk import slow.
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
      req.onsuccess = () => {
        const db = req.result;
        // Another tab upgraded the schema: drop the handle so the next call reopens.
        db.onversionchange = () => { db.close(); dbPromise = undefined; };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    }).catch(error => { dbPromise = undefined; throw error; });
  }
  return dbPromise;
}
async function dbAct(mode, key, value) {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    let req;
    try {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      if (mode === 'readonly') req = store.get(key);
      else if (Array.isArray(key)) key.forEach(id => store.delete(id));
      else if (value === undefined) store.delete(key);
      else store.put(value, key);
      tx.oncomplete = () => resolve(req?.result);
      tx.onabort = () => reject(tx.error || new Error('字体数据库操作已取消'));
    } catch (error) {
      // A cached connection can be closed by the browser; reopen on the next call.
      dbPromise = undefined;
      reject(error);
    }
  });
}
const validWeight = (v) => {
  const weight = Number(v);
  return Number.isFinite(weight) ? Math.max(100, Math.min(900, Math.round(weight))) : 400;
};
function update(fn) { fn(); save(); renderList(); }
function parseCssLink(input) {
  let value = input.trim();
  const match = value.match(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?/i);
  if (match) value = match[1];
  if (!/^https?:\/\//i.test(value)) throw new Error('请输入 http(s) CSS 链接，或包含 @import 的代码。');
  const u = new URL(value);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('仅支持 HTTP(S) 链接。');
  return u.href;
}
function validFamily(v) {
  const family = v.trim();
  if (!family || family.length > 120) throw new Error('请填写字体的 CSS font-family 名称（最多 120 字）。');
  return family;
}
// Inspect only the table directory and name table. WOFF2 has a shared
// compressed stream, so use its filename without unpacking the whole font.
async function localName(file) {
  const fallback = file.name.replace(/\.[^.]+$/, '').trim() || '本地字体';
  try {
    const header = new DataView(await file.slice(0, 44).arrayBuffer());
    const signature = header.getUint32(0);
    if (![0x774f4646, 0x00010000, 0x4f54544f].includes(signature)) return fallback;
    const woff = signature === 0x774f4646;
    const count = header.getUint16(woff ? 12 : 4);
    const start = woff ? 44 : 12, stride = woff ? 20 : 16;
    const directory = new DataView(await file.slice(start, start + count * stride).arrayBuffer());
    for (let i = 0; i < directory.byteLength; i += stride) {
      if (directory.getUint32(i) !== 0x6e616d65) continue;
      const offset = directory.getUint32(i + (woff ? 4 : 8));
      const length = directory.getUint32(i + (woff ? 8 : 12));
      const original = woff ? directory.getUint32(i + 12) : length;
      if (original > 1024 * 1024 || length > original || offset + length > file.size) break;
      const table = file.slice(offset, offset + length);
      const bytes = original === length ? await table.arrayBuffer() :
        await new Response(table.stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();
      const names = new DataView(bytes);
      let best = '', score = 0;
      for (let j = 0; j < names.getUint16(2); j++) {
        const pos = 6 + j * 12, platform = names.getUint16(pos), id = names.getUint16(pos + 6);
        if (![0, 3].includes(platform) || ![1, 4, 16].includes(id)) continue;
        const rank = (names.getUint16(pos + 4) % 1024 === 4 ? 10 : 0) + (id === 16 ? 3 : id === 1 ? 2 : 1);
        if (rank <= score) continue;
        const data = new Uint8Array(bytes, names.getUint16(4) + names.getUint16(pos + 10), names.getUint16(pos + 8));
        const value = new TextDecoder('utf-16be').decode(data).trim();
        if (value) { best = value; score = rank; }
      }
      return best || fallback;
    }
  } catch { /* Optional metadata; the filename is always usable. */ }
  return fallback;
}
async function onlineFamily(url) {
  const candidate = new URL(url).searchParams.get('family')?.split(/[:|]/)[0];
  try {
    const response = await fetch(url, {credentials:'omit', signal:AbortSignal.timeout(7000)});
    if (response.ok) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(await response.text());
      for (const rule of sheet.cssRules) {
        if (rule.type !== CSSRule.FONT_FACE_RULE) continue;
        const family = rule.style.fontFamily.replace(/^(['"])(.*)\1$/, '$2');
        if (family) return family;
      }
    }
  } catch { /* Some font hosts block cross-origin stylesheet inspection. */ }
  if (candidate) return candidate;
  throw new Error('无法从这个链接读取字体名。请在“CSS 字体名”中填入字体网站提供的 font-family。');
}
// Use actual weight faces whenever they are available; unknown online families
// also stay native rather than risking a false single-weight classification.
function usesSimulatedWeight(item) {
  return Boolean(item && !item.variable &&
    (item.type === 'local' || (item.type === 'remote' && Number.isFinite(onlineBase))));
}
function weightStyle(item, value) {
  const target = validWeight(value);
  if (!usesSimulatedWeight(item)) {
    // The font ships real faces: use the closest one instead of faking the weight.
    if (item && item.type === 'remote' && onlineWeights.length > 1) {
      let best = onlineWeights[0];
      for (const candidate of onlineWeights) {
        const delta = Math.abs(candidate - target);
        const bestDelta = Math.abs(best - target);
        // Ties go to the heavier face, so the middle of the slider does not feel light.
        if (delta < bestDelta || (delta === bestDelta && candidate > best)) best = candidate;
      }
      return {weight: best, stroke: 0, alpha: 100};
    }
    return {weight: target, stroke: 0, alpha: 100};
  }
  const base = validWeight(item.type === 'remote' ? onlineBase : (item.fileWeight || 400));
  if (target === base) return {weight: base, stroke: 0, alpha: 100};
  if (target > base) {
    // Browsers cannot synthesise weight upward without a bold face, so stretch the
    // outline across the whole remaining range instead of saturating near the start.
    const span = Math.max(100, 900 - base);
    const amount = Math.min(1, (target - base) / span);
    // A 700-weight face has far less room to grow than a 400 one, so scale the outline
    // by that range. Linear growth keeps the low half soft instead of turning muddy.
    const maxStroke = 0.045 * Math.min(1, span / 500);
    return {weight: base, stroke: maxStroke * amount, alpha: 100};
  }
  // Nothing can thin a glyph in CSS, so fade it instead and spread that over the
  // lower half of the slider so every step is visible.
  const span = Math.max(100, base - 100);
  const amount = Math.min(1, (base - target) / span);
  return {weight: base, stroke: 0, alpha: 100 - 45 * amount};
}
function detectFamilyFaces(family) {
  const wanted = family.replace(/^['"]|['"]$/g, '').toLowerCase();
  const weights = new Set();
  let variable = false;
  for (const face of document.fonts) {
    if (face.family.replace(/^['"]|['"]$/g, '').toLowerCase() !== wanted) continue;
    const raw = String(face.weight).trim().toLowerCase();
    if (raw === 'normal') { weights.add(400); continue; }
    if (raw === 'bold') { weights.add(700); continue; }
    const parts = raw.split(/\s+/).map(Number);
    if (parts.length > 1 && parts.every(Number.isFinite)) { variable = true; continue; }
    if (Number.isFinite(parts[0])) weights.add(parts[0]);
  }
  return {weights: [...weights].sort((a, b) => a - b), variable};
}

function updateBoldModeControls() {
  const row = byId('kkfl-bold-mode-row');
  if (!row) return;
  const item = settings.entries.find(x => x.id === settings.activeId);
  row.hidden = !settings.enabled || !usesSimulatedWeight(item);
}
function updateWeightHint() {
  const el = byId('kkfl-weight-hint');
  if (!el) return;
  const item = settings.entries.find(entry => entry.id === settings.activeId);
  if (!item || !settings.enabled) { el.textContent = ''; return; }
  if (item.type === 'local' && item.variable) { el.textContent = '可变字体：100–900 为真实字重轴'; return; }
  if (item.type === 'remote' && onlineVariable) { el.textContent = '可变字体：粗细为真实字重轴'; return; }
  if (item.type === 'remote' && onlineWeights.length > 1) {
    el.textContent = `该字体提供 ${onlineWeights.join(' / ')}，已使用真实字重`;
    return;
  }
  const base = validWeight(item.type === 'remote' ? onlineBase : (item.fileWeight || 400));
  el.textContent = `单字重（${base}）：粗细为描边 / 淡化模拟`;
}

function updateWeightMarker() {
  const mark = byId('kkfl-weight-mark');
  const chip = byId('kkfl-weight-chip');
  if (!mark || !chip) return;
  const item = settings.entries.find(entry => entry.id === settings.activeId);
  if (!item || !settings.enabled) {
    mark.hidden = true;
    chip.hidden = true;
    return;
  }
  chip.hidden = false;
  if (item.type === 'local' && item.variable) {
    mark.hidden = true;
    chip.textContent = '可变 100–900';
    return;
  }
  if (item.type === 'remote' && onlineVariable) {
    mark.hidden = true;
    chip.textContent = '可变字重';
    return;
  }
  if (item.type === 'remote' && onlineWeights.length > 1) {
    mark.hidden = true;
    chip.textContent = '多字重';
    return;
  }
  const base = validWeight(item.type === 'remote' ? (Number.isFinite(onlineBase) ? onlineBase : 400) : (item.fileWeight || 400));
  mark.hidden = false;
  mark.style.setProperty('--kkfl-p', String((base - 100) / 800));
  mark.style.left = '';
  chip.textContent = `原字重 ${base}`;
}
function updateWeightScopeNote() {
  const el = byId('kkfl-weight-scope-note');
  if (!el) return;
  const mode = settings.weightScope;
  el.classList.toggle('warn', mode === 'global');
  el.textContent = mode === 'global'
    ? '字重应用到界面和聊天正文。单字重字体模拟描边时，若出现卡顿可切回「聊天正文」。'
    : mode === 'chat'
      ? '松开滑块后，只调整聊天正文字重。'
      : '不应用字重，没有额外渲染开销。';
}
function updateScopeNote() {
  const el = byId('kkfl-scope-note');
  if (!el) return;
  const mode = settings.scope;
  el.classList.toggle('warn', mode === 'all');
  el.textContent = mode === 'all'
    ? '强制覆盖所有元素（图标与代码块除外）；可能影响其它扩展排版，与同类插件同权重、谁后加载谁生效。'
    : mode === 'global'
      ? '跟随酒馆默认字；插件自带字体保持原样。'
      : '只影响聊天正文与角色名。';
}
function cssSelectors(scope) {
  if (scope === 'all') return ['*'];
  if (scope === 'global') {
    // Only touch what inherits from the tavern: <body> itself plus the --mainFontFamily
    // variable. Anything that declares its own font-family keeps it.
    return ['body'];
  }
  return ['#chat .mes_text', '#chat .mes_text *:not(i):not(svg):not(path)', '#chat .mes .name_text'];
}
function fontStack(family) {
  return [...new Set([family, ...fallbackFamilies])].map(quoteCss).join(', ') + ', sans-serif';
}

function injectCSS(family) {
  const selectors = cssSelectors(settings.scope);
  const item = settings.entries.find(entry => entry.id === settings.activeId);
  const {weight, stroke, alpha} = weightStyle(item, settings.weight);
  const familyList = fontStack(family);
  const declaration = `font-family: ${familyList} !important;`;
  // Icon fonts also live on buttons, divs and spans, not just <i> elements.
  // Let their own styles select the font, including inherited icon children.
  const iconSelector = [
    'i', 'svg', 'path', '.fa', '.fas', '.far', '.fab', '.fal', '.fad', '.fat',
    '[class^="fa-"]', '[class*=" fa-"]', '[class^="fa "]',
    '.material-icons', '.material-icons-outlined', '.material-icons-round',
    '.material-icons-sharp', '.material-icons-two-tone',
    '.material-symbols-outlined', '.material-symbols-rounded', '.material-symbols-sharp',
    '.iconfont', '[data-icon]',
  ].join(', ');
  const codeSelector = 'code, kbd, samp, pre, .hljs';
  const codeExcluded = settings.scope === 'all' ? `, ${codeSelector}, ${codeSelector} *` : '';
  const excluded = `:not(#${PANEL_ID}, #${PANEL_ID} *, :is(${iconSelector}), :is(${iconSelector}) *${codeExcluded})`;
  let rules = selectors.map(s => `${s}${excluded} { ${declaration} }`).join('\n');
  // Widgets such as the prompt list (<ul id="completion_prompt_manager_list"
  // class="text_pole">) read their font from --mainFontFamily instead of
  // inheriting it, so overriding body alone leaves whole panels on the theme font.
  if (settings.scope !== 'chat') {
    rules += `\n:root, body { --mainFontFamily: ${familyList} !important; }`;
  }
  if (settings.weightScope === 'chat' || settings.weightScope === 'global') {
    // SillyTavern sets .mes_text to 500, overriding inherited and layered weights.
    // Target the container only so strong text and headings keep their own weights.
    const weightTargets = ['#chat .mes_text'];
    if (settings.weightScope === 'global') weightTargets.unshift(`body${excluded}`);
    const weightRules = [`font-weight: ${weight} !important;`];
    if (stroke) weightRules.push(`-webkit-text-stroke-width: ${stroke}em;`);
    if (stroke) weightRules.push('text-shadow: none !important;');
    if (alpha < 100) weightRules.push(`-webkit-text-fill-color: color-mix(in srgb, currentColor ${alpha}%, transparent);`);
    rules += `\n${weightTargets.join(', ')} { ${weightRules.join(' ')} }`;
  }
  // A button may inherit a forced text face from the theme. Supply a
  // low-priority glyph default so explicit themed captions still win.
  rules += `
    @layer kkfl-icon-defaults {
      :where(button:is(.fa-solid, .fas, .fa:not(.far, .fab, .fa-brands, .fa-regular, .fa-light, .fa-thin, .fa-duotone)))::before {
        font-family: var(--fa-style-family-classic, "Font Awesome 6 Free");
        font-weight: 900;
      }
      :where(button:is(.fa-brands, .fab))::before {
        font-family: var(--fa-style-family-brands, "Font Awesome 6 Brands");
        font-weight: 400;
      }
    }`;
  // The panel inherits stroke/fill from <body> in global mode; keep its own text crisp.
  rules += `\n#${PANEL_ID} { -webkit-text-stroke-width: 0; -webkit-text-fill-color: currentColor; }`;
  const node = byId(STYLE_ID) || Object.assign(document.createElement('style'), { id: STYLE_ID });
  node.textContent = rules;
  if (!node.isConnected) document.head.append(node);
}
function clearApplied() {
  ++currentToken;
  byId(STYLE_ID)?.remove();
  byId('kkfl-remote-style')?.remove();
  if (activeFace) document.fonts.delete(activeFace);
  activeFace = undefined;
  for (const face of fallbackFaces) document.fonts.delete(face);
  for (const link of fallbackLinks) {
    link.kkflCancel();
    link.remove();
  }
  fallbackFaces.clear();
  fallbackLinks.clear();
  fallbackFamilies = [];
  activeFamily = undefined;
  onlineBase = undefined;
  onlineWeights = [];
  onlineVariable = false;
}
function localFamily(item) {
  return `kkfl-${item.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

async function loadFallback(item, token) {
  if (item.type === 'remote') {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = item.url;
    return new Promise(resolve => {
      const finish = family => {
        clearTimeout(timer);
        link.onload = link.onerror = null;
        if (!family) {
          fallbackLinks.delete(link);
          link.remove();
        }
        resolve(family);
      };
      const timer = setTimeout(() => finish(undefined), 12000);
      link.kkflCancel = () => finish(undefined);
      link.onload = () => finish(token === currentToken ? item.family : undefined);
      link.onerror = link.kkflCancel;
      fallbackLinks.add(link);
      document.head.append(link);
    });
  }
  const file = await dbAct('readonly', item.id);
  if (!file || token !== currentToken) return undefined;
  const url = URL.createObjectURL(file);
  try {
    const family = localFamily(item);
    const face = new FontFace(family, `url(${quoteCss(url)})`, {
      weight: item.variable ? '100 900' : String(validWeight(item.fileWeight || 400)), style: 'normal',
    });
    await face.load();
    if (token !== currentToken) return undefined;
    document.fonts.add(face);
    fallbackFaces.add(face);
    return family;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function apply() {
  clearApplied();
  setFallbackNote(settings.enabled ? '请从收藏中选择补充字体。' : '启用字体覆盖后，补充字体才会生效。');
  const token = currentToken;
  if (!settings.enabled || !settings.activeId) { setActiveLabel(); return; }
  const item = settings.entries.find(x => x.id === settings.activeId);
  if (!item) { setActiveLabel(); return; }
  let family;
  if (item.type === 'remote') {
    family = item.family;
    const link = document.createElement('link');
    link.id = 'kkfl-remote-style';
    link.rel = 'stylesheet';
    link.href = item.url;
    link.onload = () => {
      if (token !== currentToken) return;
      const faces = detectFamilyFaces(family);
      onlineVariable = faces.variable;
      onlineWeights = faces.weights;
      onlineBase = faces.variable || faces.weights.length !== 1 ? undefined : faces.weights[0];
      injectCSS(family);
      updateBoldModeControls();
      updatePreview();
      updateWeightHint();
      updateWeightMarker();
    };
    document.head.append(link);
  } else {
    const file = await dbAct('readonly', item.id);
    if (token !== currentToken) return;
    if (!file) { info(`找不到本地字体「${item.name}」。可能是在另一台设备或浏览器添加的，请重新上传。`, true); setActiveLabel(); return; }
    const url = URL.createObjectURL(file);
    family = localFamily(item);
    try {
      const face = new FontFace(family, `url(${quoteCss(url)})`, { weight: item.variable ? '100 900' : String(validWeight(item.fileWeight || 400)), style: 'normal' });
      await face.load();
      if (token !== currentToken) return;
      document.fonts.add(face);
      activeFace = face;
    } catch (error) {
      if (token === currentToken) info(`字体文件加载失败：${error.message}`, true);
      return;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  if (token !== currentToken) return;
  activeFamily = family;
  injectCSS(family);
  setActiveLabel();
  updateBoldModeControls();
  updateWeightHint();
  updateWeightMarker();
  updateWeightScopeNote();
  updateScopeNote();
  updatePreview();
  const byEntryId = new Map(settings.entries.map(entry => [entry.id, entry]));
  const fallback = fallbackFor(pairing(item), item.id, byEntryId);
  if (fallback?.enabled && fallback.ids.length) {
    setFallbackNote('正在加载补充字体…');
    const results = Array(fallback.ids.length);
    void Promise.all(fallback.ids.map(async (id, index) => {
      try { results[index] = await loadFallback(byEntryId.get(id), token); }
      catch { /* One failed fallback must not disable the primary. */ }
      if (token !== currentToken) return;
      fallbackFamilies = results.filter(Boolean);
      injectCSS(family);
      updatePreview();
    })).then(() => {
      if(token!==currentToken) return;
      const failed=[], missing=[], same=[];
      fallback.ids.forEach((id,i)=>{
        const entry=byEntryId.get(id);
        if(!results[i]) failed.push(entry.name);
        else if(results[i].toLowerCase()===family.toLowerCase()) same.push(entry.name);
        else if(entry.type==='remote' && !Array.from(document.fonts).some(face=>
          face.family.replace(/^['"]|['"]$/g,'').toLowerCase()===entry.family.toLowerCase())) missing.push(entry.name);
      });
      setFallbackNote([
        failed.length && '加载失败：'+failed.join('、'),
        missing.length && '未检测到字体声明，请核对 CSS 字体名：'+missing.join('、'),
        same.length && '与主字体同名：'+same.join('、')
      ].filter(Boolean).join('。') || '主字体缺字时，按列表顺序使用补充字体。');
    });
  }
}
function setActiveLabel() {
  const item = settings.entries.find(x => x.id === settings.activeId);
  const el = byId('kkfl-current');
  if (el) {
    const name = document.createElement('span');
    name.className = 'kkfl-current-name';
    name.textContent = item ? item.name : '选择字体';
    // The label stays in the UI font; only the selected font's name previews the loaded face.
    if (settings.enabled && item && activeFamily) {
      name.style.fontFamily = quoteCss(activeFamily) + ', sans-serif';
    }
    el.replaceChildren(name);
  }
  const b = byId('kkfl-toggle');
  if (b) b.checked = Boolean(settings.enabled);
}
let backupMode=false;
function openLibrary(backup) {
  backupMode=backup && settings.entries.some(e=>e.id===settings.activeId);
  currentPage=1;
  byId('kkfl-search').value='';
  showView('library');
}
// Untouched fonts inherit live defaults. Editing a pairing keeps it local.
function isBound(item) {
  return !!item?.fallback && item.fallback.fixed !== false;
}
function pairing(item) {
  if (!item) return;
  const local = readFallback(item.fallback);
  if (local && (isBound(item) || item.id === settings.activeId)) return local;
  const ids = settings.followIds.filter(id => id !== item.id);
  return ids.length ? {enabled: true, ids} : undefined;
}

// Preserve the positions of other followed fonts outside this pairing.
function orderFollowing(ids) {
  const shared = new Set(settings.followIds);
  const ordered = ids.filter(id => shared.has(id));
  const visible = new Set(ordered);
  let i = 0;
  settings.followIds = settings.followIds.map(id => visible.has(id) ? ordered[i++] : id);
}
function saveBackup(item,ids){
  if (!isBound(item)) {
    const removed = new Set(pairing(item)?.ids.filter(id => !ids.includes(id)));
    settings.followIds = settings.followIds.filter(id => !removed.has(id));
    orderFollowing(ids);
  }
  const enabled=item.fallback?.enabled ?? true;
  item.fallback={fixed:isBound(item),enabled,ids};
  save();
  renderList();
  if(enabled) apply().catch(e=>info(e.message,true));
}
function renderFallback() {
  const row = byId('kkfl-fallback');
  if (!row) return;
  const toggle = byId('kkfl-fallback-enabled');
  const body = byId('kkfl-fallback-body');
  const item = settings.entries.find(entry => entry.id === settings.activeId);
  const byEntryId = new Map(settings.entries.map(entry => [entry.id, entry]));
  const config = item && fallbackFor(pairing(item), item.id, byEntryId);
  const ids = config?.ids || [];
  toggle.disabled = !item;
  toggle.checked = config?.enabled === true;
  byId('kkfl-count').textContent=!item?'先选主字体':ids.length?ids.length+' 款':'未设置';
  const summary=byId('kkfl-summary');
  const disclosure=byId('kkfl-choose-backup');
  disclosure.setAttribute('aria-label','查看补充字体，'+byId('kkfl-count').textContent);
  if(summary.dataset.owner!==settings.activeId){
    summary.dataset.owner=settings.activeId;
    summary.hidden=true;
  }
  disclosure.setAttribute('aria-expanded',String(!summary.hidden));
  summary.replaceChildren();
  if(!summary.hidden){
    for(const id of ids) summary.append(makeEl('li','',byEntryId.get(id).name));
    if(!ids.length){
      const hint=makeEl('li','',item?'在「当前字体 → 补充字体」中选择。':'请先选择当前字体。');
      hint.className='kf-empty';
      summary.append(hint);
    }
  }
  body.hidden=!backupMode;
  if(!backupMode || !item) return;
  const selected = byId('kkfl-selected');
  selected.textContent = '已选 · ' + ids.length;
  const bound = isBound(item);
  const bind = byId('kkfl-bind');
  bind.checked = bound;
  bind.onchange = () => {
    if (bind.checked) item.fallback = {fixed:true, enabled:toggle.checked, ids:[...ids]};
    else item.fallback = {fixed:false, enabled:true, ids:settings.followIds.filter(id => id !== item.id)};
    save();
    renderList();
    apply().catch(e=>info(e.message,true));
  };
  if (ids.length && !bound) selected.append(makeEl('span', '', '跟随切换'));
  byId('kkfl-follow-help').hidden = bound || !ids.length;
  byId('kkfl-owner').textContent='当前主字体：'+item.name;
  byId('kkfl-fallback-note').textContent=!settings.enabled?'启用字体覆盖后生效。':!ids.length?'在下方勾选，可多选。':!toggle.checked?'搭配已保留，回到主面板打开补充字体即可生效。':fallbackNote;
  const change = (nextIds, focusIndex) => {
    saveBackup(item,nextIds);
    if (focusIndex !== undefined) byId(`kkfl-fallback-label-${focusIndex}`)?.focus();
  };
  const list = byId('kkfl-fallback-list');
  list.replaceChildren();
  for (const [index, id] of ids.entries()) {
    const entry = byEntryId.get(id);
    const line = makeEl('li');
    const label = makeEl('span', `kkfl-fallback-label-${index}`, entry.name, {tabindex: '-1'});
    attachHandle(line,label,index,ids,change);
    const remove=makeEl('button','','×',{type:'button','aria-label':'移除 '+entry.name});
    remove.onclick=()=>{
      const next=ids.filter(value=>value!==id);
      change(next,Math.min(index,next.length-1));
      if(!next.length) byId('kkfl-search')?.focus();
    };
    if (!bound) {
      const follow = makeEl('label');
      follow.className = 'kf-follow';
      const input = makeEl('input', '', null, {
        type: 'checkbox', role: 'switch', 'aria-label': entry.name + ' 跟随切换',
        'aria-describedby': 'kkfl-follow-help'
      });
      input.className = 'kf-switch';
      input.checked = settings.followIds.includes(id);
      input.onchange = () => {
        // Changing the default must not remove the font being used right now.
        item.fallback ??= {...config, fixed:false};
        if (input.checked) settings.followIds.push(id);
        else settings.followIds = settings.followIds.filter(value => value !== id);
        orderFollowing(ids);
        save();
      };
      follow.append(input);
      line.append(follow);
    }
    line.append(remove);
    list.append(line);
  }
}

function showView(view) {
  for(const id of ['main','library','new']) byId('kkfl-'+id).hidden=id!==view;
  byId('kkfl-status').textContent='';
  if(view!=='library') backupMode=false;
  if(view==='library') renderList();
  else clearThumbnails();
  const header=byId(PANEL_ID).querySelector('.inline-drawer-header');
  if(header.getBoundingClientRect().top<0) header.scrollIntoView({block:'start'});
}
const thumbs=new Map();
function clearThumbnails(){
  for(const face of thumbs.values()) if(face) document.fonts.delete(face);
  thumbs.clear(); visibleFonts.disconnect();
}
const visibleFonts=new IntersectionObserver(records=>{
  for(const {target,isIntersecting} of records) if(isIntersecting){
    visibleFonts.unobserve(target);
    target.loadSample?.();
  }
});
function thumbnail(entry,pick) {
  if(entry.type==='remote'){
    // Only use already available families. Opening the picker must not contact every saved host.
    pick.style.fontFamily=quoteCss(entry.family)+', sans-serif';
    return;
  }
  const family='kkfl-sample-'+entry.id;
  pick.style.fontFamily=quoteCss(family)+', sans-serif';
  pick.loadSample=async()=>{
    if(thumbs.has(entry.id)) return;
    thumbs.set(entry.id,null);
    try {
      const file=await dbAct('readonly',entry.id);
      if(!file || !pick.isConnected || byId('kkfl-library').hidden) return;
      const face=new FontFace(family,await file.arrayBuffer());
      if(!pick.isConnected || byId('kkfl-library').hidden) return;
      thumbs.set(entry.id,face); document.fonts.add(face);
    }catch{ /* Keep the label readable if this device lacks the file. */ }
  };
  visibleFonts.observe(pick);
}
function attachHandle(line,label,index,ids,change) {
  const grip=makeEl('button','','',{type:'button',title:'拖动排序，或使用上下方向键','aria-label':'排序 '+label.textContent});
  grip.className='kf-grip'; grip.disabled=ids.length<2;
  const number=makeEl('small','',String(index+1).padStart(2,'0'));
  line.append(grip,number,label);
  function move(to){
    if(to<0||to>=ids.length||to===index) return;
    const next=[...ids]; next.splice(to,0,...next.splice(index,1)); change(next,to);
    byId('kkfl-fallback-label-'+to)?.parentElement.firstElementChild.focus({preventScroll:true});
  }
  grip.onkeydown=e=>{
    if(['ArrowUp','ArrowDown'].includes(e.key)){
      e.preventDefault(); move(index+(e.key==='ArrowUp'?-1:1));
    }
  };
  grip.onpointerdown=e=>{
    if(e.button!==0 || !e.isPrimary) return;
    grip.setPointerCapture(e.pointerId);
    const rows=[...line.parentElement.children];
    let to=index;
    grip.onpointermove=p=>{
      if(p.pointerId!==e.pointerId) return;
      let distance=Infinity;
      rows.forEach((row,i)=>{
        const r=row.getBoundingClientRect(), d=Math.abs(p.clientY-r.top-r.height/2);
        if(d<distance){distance=d;to=i;}
      });
      rows.forEach((row,i)=>row.classList.toggle('kf-target',i===to));
    };
    grip.onlostpointercapture=grip.onpointercancel=grip.onpointerup=p=>{
      rows.forEach(row=>row.classList.remove('kf-target'));
      grip.onpointermove=grip.onpointerup=grip.onpointercancel=grip.onlostpointercapture=null;
      if(p.type==='pointerup') move(to);
    };
  };
}

function renderList() {
  const list = byId('kkfl-list');
  if (!list) return;
  updateBoldModeControls();
  const pageSize = Math.max(1, Math.min(100, Number(settings.pageSize) || 10));
  byId("kkfl-preview-bold-mode").value=settings.previewBoldMode;
  const owner=settings.entries.find(e=>e.id===settings.activeId);
  if(!owner || byId('kkfl-library').hidden) backupMode=false;
  byId('kkfl-primary').setAttribute('aria-pressed',String(!backupMode));
  byId('kkfl-secondary').setAttribute('aria-pressed',String(backupMode));
  byId('kkfl-secondary').disabled=!owner;
  byId('kkfl-binding').hidden=!backupMode;
  byId('kkfl-add').textContent=backupMode?'完成':'＋ 添加';
  const selected=pairing(owner)?.ids || [];
  const query=byId('kkfl-search').value.trim().toLowerCase();
  const entries=settings.entries.filter(e=>(!backupMode || e!==owner) && [e.name,e.family,e.filename].some(v=>v?.toLowerCase().includes(query)));
  const totalPages=Math.max(1,Math.ceil(entries.length/pageSize));
  currentPage = Math.min(Math.max(1, currentPage), totalPages);
  const start = (currentPage - 1) * pageSize;
  list.replaceChildren();
  list.scrollTop = 0;
  clearThumbnails();
  if(!entries.length) list.append(makeEl('p','',query?'没有匹配的字体':backupMode?'请先在主字体页添加其他字体。':'点击右上角「添加」收藏字体'));
  if(entries.length) list.append(makeEl('h5','',(query?'搜索结果':'全部收藏')+' · '+entries.length));
  entries.slice(start,start+pageSize).forEach(addRow);
  function addRow(entry) {
    const row=makeEl('div'); row.className='kkfl-entry';
    const pick=makeEl('button','',entry.name,{type:'button','aria-pressed':String(entry.id===settings.activeId)});
    pick.className='kkfl-pick';
    if(backupMode){
      const checked=selected.includes(entry.id);
      pick.setAttribute('aria-pressed',String(checked));
      row.classList.add('kf-option');
      if(!byId('kkfl-library').hidden) thumbnail(entry,pick);
      pick.onclick=()=>{
        saveBackup(owner,checked?selected.filter(id=>id!==entry.id):[...selected,entry.id]);
        list.querySelectorAll('.kkfl-pick')[entries.indexOf(entry)-start]?.focus({preventScroll:true});
      };
      row.append(pick);list.append(row);return;
    }
    pick.onclick=()=>{
      if (entry.id !== settings.activeId && entry.fallback?.fixed === false) {
        entry.fallback = {fixed:false, enabled:true, ids:settings.followIds.filter(id => id !== entry.id)};
      }
      settings.activeId=entry.id; settings.enabled=true;
      save(); showView('main'); renderList();
      apply().catch(e=>info(e.message,true));
    };
    const menu=makeEl('button','','···',{type:'button','aria-label':'管理 '+entry.name,'aria-expanded':'false'});
    const actions=makeEl('div'); actions.className='kkfl-actions'; actions.hidden=true;
    menu.onclick=()=>{actions.hidden=!actions.hidden;menu.setAttribute('aria-expanded',String(!actions.hidden))};
    const detail=makeEl('small','',entry.type==='remote'?'在线 · '+entry.family:'本地 · '+entry.filename+(entry.variable?' · 可变字重':''));
    if(!byId('kkfl-library').hidden) thumbnail(entry,pick);
    const rename = document.createElement('button'); rename.type='button'; rename.textContent='改名'; rename.addEventListener('click', async () => {
      const v = prompt('新的显示名称', entry.name);
      if (v===null) return;
      if (!v.trim()) return info('名称不能为空。', true);
      const name=v.trim().slice(0,100);
      update(() => { entry.name=name; }); setActiveLabel();
    });
    const del = document.createElement('button'); del.type='button'; del.textContent='删除'; del.addEventListener('click', async () => {
      if (!confirm(`删除字体「${entry.name}」？`)) return;
      if (entry.type==='local') { try { await dbAct('readwrite', entry.id); } catch (e) { info('删除本地文件失败：'+e.message, true); return; } }
      const active = settings.entries.find(x => x.id === settings.activeId);
      const affectsActive = active?.id === entry.id || pairing(active)?.ids.includes(entry.id);
      update(() => {
        settings.entries = settings.entries.filter(x => x.id !== entry.id);
        settings.followIds = settings.followIds.filter(id => id !== entry.id);
        pruneFallbacks(settings.entries);
        if (settings.activeId === entry.id) settings.activeId = '';
      });
      if (affectsActive) apply().catch(e => info(e.message, true));
    });
    actions.append(detail,rename,del);
    row.append(pick,menu,actions);list.append(row);
  }
  const pageInput = byId('kkfl-page-size');
  if (pageInput && document.activeElement !== pageInput) pageInput.value = String(pageSize);
  const pageIndicator = byId('kkfl-page-indicator');
  if (pageIndicator) pageIndicator.textContent = currentPage + ' / ' + totalPages;
  const prev = byId('kkfl-page-prev');
  const next = byId('kkfl-page-next');
  if (prev) prev.disabled = currentPage <= 1;
  if (next) next.disabled = currentPage >= totalPages;
  const current = byId('kkfl-current'); if (current) setActiveLabel();
  renderFallback();
  const w = byId('kkfl-weight'); if (w) { w.value=String(settings.weight); w.oninput?.(); }
  const weightScope = byId('kkfl-weight-scope'); if (weightScope) weightScope.value = settings.weightScope;
  const out = byId('kkfl-weight-label'); if(out) out.value=String(settings.weight);
  const scope = byId('kkfl-scope'); if (scope) scope.value=settings.scope;
  updatePreview();
  updateWeightHint();
  updateWeightMarker();
  updateWeightScopeNote();
  updateScopeNote();
}
function updatePreview(value = settings.weight) {
  const el = byId('kkfl-preview'); if (!el) return;
  const item = settings.entries.find(x => x.id === settings.activeId);
  const {weight, stroke, alpha} = weightStyle(item, value);
  // The native synthesis experiment applies to preview only.
  // Chat CSS and the existing weightStyle() logic remain unchanged.
  const isStatic = usesSimulatedWeight(item);
  const nativeBold = settings.enabled && isStatic && settings.previewBoldMode === 'native' &&
    validWeight(value) > weight;
  el.style.filter = '';
  // Never clear these: both properties inherit, so an empty inline value falls back to
  // whatever the last committed weight left on <body>, which made the preview invert
  // while dragging and only snap back on release.
  el.style.webkitTextStrokeWidth = settings.enabled && !nativeBold && stroke ? stroke + 'em' : '0';
  el.style.textShadow = settings.enabled && !nativeBold && stroke ? 'none' : '';
  el.style.webkitTextFillColor = settings.enabled && !nativeBold && alpha < 100
    ? `color-mix(in srgb, currentColor ${alpha}%, transparent)` : 'currentColor';
  el.style.fontSynthesisWeight = nativeBold ? 'auto' : '';
  if (!item || !settings.enabled) {
    el.style.fontFamily = '';
    el.style.fontWeight = '';
    return;
  }
  el.style.fontFamily = fontStack(item.type === 'remote' ? item.family : localFamily(item));
  el.style.fontWeight = String(nativeBold ? validWeight(value) : weight);
}

const EXPORT_APP = 'st-font-library';
const EXPORT_SCHEMA = 1;

function readBlobAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error('读取字体文件失败'));
    reader.readAsDataURL(blob);
  });
}

async function exportCollection() {
  const entries = [];
  const missing = [];
  for (const entry of settings.entries) {
    if (entry.type !== 'local') { entries.push(entry); continue; }
    const file = await dbAct('readonly', entry.id);
    if (!file) { missing.push(entry.name); continue; }
    entries.push({...entry, data: await readBlobAsDataUrl(file)});
  }
  const payload = {
    app: EXPORT_APP,
    schema: EXPORT_SCHEMA,
    exportedAt: new Date().toISOString(),
    entries,
    prefs: {
      activeId: settings.activeId,
      followIds: settings.followIds,
      enabled: settings.enabled,
      weight: settings.weight,
      weightScope: settings.weightScope,
      scope: settings.scope,
      pageSize: settings.pageSize,
      previewBoldMode: settings.previewBoldMode,
    },
  };
  const blob = new Blob([JSON.stringify(payload)], {type: 'application/json'});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `st-font-library-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  info(`已导出 ${entries.length} 个收藏${missing.length ? '，跳过缺少文件的：' + missing.join('、') : ''}。`, missing.length > 0);
}

function dataUrlToBlob(dataUrl) {
  const [meta, base64] = String(dataUrl).split(',');
  const binary = atob(base64 || '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], {type: /data:([^;]+)/.exec(meta || '')?.[1] || 'application/octet-stream'});
}

// Only compare bytes on a possible local duplicate. Two users can have
// different builds with identical filenames and display names.
async function sameFontBytes(a, b) {
  if (!a || a.size !== b.size) return false;
  const chunk = 65536;
  for (let i = 0; i < a.size; i += chunk) {
    const x = new Uint8Array(await a.slice(i, i + chunk).arrayBuffer());
    const y = new Uint8Array(await b.slice(i, i + chunk).arrayBuffer());
    for (let j = 0; j < x.length; j++) if (x[j] !== y[j]) return false;
  }
  return true;
}

async function findImportedDuplicate(entry, blob) {
  for (const old of settings.entries) {
    if (old.type !== entry.type) continue;
    if (entry.type === 'remote') {
      if (old.family === entry.family && old.url === entry.url) return old;
    } else if (old.filename === entry.filename && (old.id === entry.id || old.name === entry.name)) {
      const stored = await dbAct('readonly', old.id);
      if (await sameFontBytes(stored, blob)) return old;
    }
  }
}

async function importCollection(file) {
  let payload;
  try {
    payload = JSON.parse(await file.text());
  } catch {
    throw new Error('不是有效的 JSON 文件。');
  }
  if (!payload || payload.app !== EXPORT_APP || !Array.isArray(payload.entries)) {
    throw new Error('这不是字体收藏夹导出的备份文件。');
  }
  const known = new Set(settings.entries.map(entry => entry.id));
  const remap = new Map();
  const ambiguous = new Set();
  const bindings = [];
  const mapImportedId = (id, actual) => {
    if (typeof id !== 'string' || !id || ambiguous.has(id)) return;
    if (remap.has(id) && remap.get(id) !== actual) {
      remap.delete(id);
      ambiguous.add(id);
    } else remap.set(id, actual);
  };
  let added = 0, updated = 0, skipped = 0;
  for (const raw of payload.entries) {
    if (!raw || typeof raw !== 'object') continue;
    const type = raw.type === 'remote' ? 'remote' : raw.type === 'local' ? 'local' : '';
    if (!type || typeof raw.name !== 'string' || !raw.name.trim()) continue;
    if (type === 'remote' && (!raw.url || !raw.family)) continue;
    let blob;
    if (type === 'local') {
      try { blob = dataUrlToBlob(raw.data); } catch { /* bad data URL */ }
      if (!blob?.size) { skipped++; continue; }
    }
    const entry = {
      id: typeof raw.id === 'string' && raw.id ? raw.id : uuid(),
      type,
      name: raw.name.trim().slice(0, 100),
      ...(type === 'remote'
        ? {url: raw.url, family: raw.family}
        : {filename: String(raw.filename || 'font'), variable: Boolean(raw.variable), fileWeight: validWeight(raw.fileWeight || 400)}),
    };
    const duplicate = await findImportedDuplicate(entry, blob);
    if (duplicate) {
      mapImportedId(raw.id, duplicate.id);
      bindings.push({raw, entry: duplicate});
      continue;
    }
    if (known.has(entry.id)) entry.id = uuid();
    if (type === 'local') {
      try { await dbAct('readwrite', entry.id, blob); }
      catch { skipped++; continue; }
    }
    settings.entries.push(entry);
    known.add(entry.id);
    mapImportedId(raw.id, entry.id);
    bindings.push({raw, entry});
    added++;
  }
  for (const {raw, entry} of bindings) {
    if (ambiguous.has(raw.id)) continue;
    const fallback = fallbackFor(raw.fallback, entry.id, known, remap);
    if (!fallback) continue;
    // An explicit [] clears the list. An unresolved list in a partial
    // backup must not erase a working configuration on this device.
    if (raw.fallback.ids.length && !fallback.ids.length && entry.fallback?.ids?.length) {
      skipped++;
      continue;
    }
    if (JSON.stringify(readFallback(entry.fallback)) !== JSON.stringify(fallback)) {
      entry.fallback = fallback;
      updated++;
    }
  }
  const prefs = payload.prefs && typeof payload.prefs === 'object' ? payload.prefs : {};
  if (typeof prefs.enabled === 'boolean') settings.enabled = prefs.enabled;
  if (prefs.weight !== undefined) settings.weight = validWeight(prefs.weight);
  if (['off', 'chat', 'global'].includes(prefs.weightScope)) settings.weightScope = prefs.weightScope;
  if (['chat', 'global', 'all'].includes(prefs.scope)) settings.scope = prefs.scope;
  if (prefs.pageSize !== undefined) settings.pageSize = Math.max(1, Math.min(100, Math.round(Number(prefs.pageSize) || 10)));
  if (['stroke', 'native'].includes(prefs.previewBoldMode)) settings.previewBoldMode = prefs.previewBoldMode;
  if (Array.isArray(prefs.followIds)) {
    const ids = fallbackFor({enabled:true, ids:prefs.followIds}, '', known, remap).ids;
    if (!prefs.followIds.length || ids.length) settings.followIds = ids;
  }
  if (remap.has(prefs.activeId)) settings.activeId = remap.get(prefs.activeId);
  if (!settings.activeId && settings.entries.length) settings.activeId = settings.entries[0].id;
  save();
  renderList();
  await apply();
  info(`新增 ${added} 个收藏，更新 ${updated} 组补充字体。` +
    (skipped ? `跳过 ${skipped} 项无效文件或绑定。` : ''), skipped > 0);
}

function makeEl(tag, id, text, attrs={}) {
  const e=document.createElement(tag); if(id)e.id=id;if(text!==undefined&&text!==null)e.textContent=text;
  Object.entries(attrs).forEach(([k,v])=>e.setAttribute(k,v)); return e;
}
function createUI() {
  const host=document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
  if(!host) return false;
  if(byId(PANEL_ID)) return true;
  const root=makeEl('div',PANEL_ID); root.className='kkfl-root';
  root.innerHTML=`
<div class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header"><b>字体收藏夹</b>
    <button type="button" id="kkfl-more" aria-label="字体管理" aria-expanded="false">•••<span id="kkfl-update-badge" hidden></span></button>
    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
  <div class="inline-drawer-content"><div class="kkfl-content">
    <div id="kkfl-tools" hidden>
      <small id="kkfl-version"></small>
      <button type="button" id="kkfl-import">导入收藏</button><input id="kkfl-import-file" type="file" accept=".json,application/json" hidden>
      <button type="button" id="kkfl-export">导出收藏</button>
      <button type="button" id="kkfl-update-extension">检查并更新</button>
    </div>
    <div id="kkfl-status" role="status" aria-live="polite"></div>
    <div id="kkfl-main">
      <label class="kf-row">启用字体覆盖<input id="kkfl-toggle" type="checkbox" class="kf-switch"></label>
      <button type="button" class="kf-row" id="kkfl-open">当前字体<span id="kkfl-current"></span><span class="kf-arrow"></span></button>
      <div class="kf-row" id="kkfl-fallback">
        <label>补充字体<input id="kkfl-fallback-enabled" class="kf-switch" type="checkbox"></label>
        <button type="button" id="kkfl-choose-backup" aria-expanded="false" aria-controls="kkfl-summary"><span id="kkfl-count"></span><span class="kf-arrow"></span></button>
      </div>
      <ol id="kkfl-summary" hidden></ol>
      <div class="kf-preview">
        <div id="kkfl-preview"></div>
        <button type="button" id="kkfl-edit" aria-label="预览文字及字重设置" title="预览文字及字重设置"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 16 17 3q1-1 2 0l2 2q1 1 0 2L8 20l-5 1zM15 5l4 4"/></svg></button>
      </div>
      <div id="kkfl-editor" hidden>
          <select id="kkfl-preview-language" aria-label="预览语言" title="预览语言">
            <option value="zh-CN">中文</option><option value="ja">日本語</option>
            <option value="en">English</option><option value="ko">한국어</option>
            <option value="all">多语对照</option>
                      <option value="custom">自定义</option>
          </select>
        <textarea id="kkfl-custom-sample" rows="3" placeholder="输入预览文字" aria-label="自定义预览"></textarea>
        <span id="kkfl-weight-chip" hidden></span>
        <div id="kkfl-weight-hint" class="kkfl-muted"></div>
        <div class="kkfl-bold-mode-row" id="kkfl-bold-mode-row" hidden>
          <label for="kkfl-preview-bold-mode">单字重模拟加粗（仅预览）</label>
          <select id="kkfl-preview-bold-mode" aria-label="预览加粗方式">
            <option value="stroke">CSS 描边</option>
            <option value="native">浏览器原生合成</option>
          </select>
        </div>
        <button type="button" id="kkfl-done">完成</button>
      </div>
      <div class="kf-row kf-weight"><label for="kkfl-weight">字重</label>
        <button type="button" id="kkfl-minus" aria-label="减小字重">−</button>
        <input id="kkfl-weight-label" type="number" inputmode="numeric" min="100" max="900" aria-label="直接输入字重，100 到 900" title="直接输入字重（100–900）">
        <button type="button" id="kkfl-plus" aria-label="增大字重">＋</button>
      </div>
        <div class="kkfl-range-wrap"><span id="kkfl-weight-mark" class="kkfl-weight-mark" hidden></span><input type="range" id="kkfl-weight" min="100" max="900" step="1" value="400" /></div>
      <div class="kf-scope-line"><div class="kf-scope-title"><label for="kkfl-scope">应用范围</label><button type="button" class="kf-info" aria-label="应用范围说明" aria-expanded="false" aria-controls="kkfl-scope-note">ⓘ</button></div>
      <label class="kf-row"><select id="kkfl-scope"><option value="chat">聊天与角色名</option><option value="global">主要界面</option><option value="all">全覆盖</option></select><span class="kf-arrow"></span></label>
      </div>
        <div hidden id="kkfl-scope-note" class="kkfl-muted kkfl-scope-note"></div>
      <div class="kf-scope-line"><div class="kf-scope-title"><label for="kkfl-weight-scope">字重范围</label><button type="button" class="kf-info" aria-label="字重范围说明" aria-expanded="false" aria-controls="kkfl-weight-scope-note">ⓘ</button></div>
      <label class="kf-row"><select id="kkfl-weight-scope"><option value="off">仅预览</option><option value="chat">聊天正文</option><option value="global">整个界面</option></select><span class="kf-arrow"></span></label>
      </div>
        <div hidden id="kkfl-weight-scope-note" class="kkfl-muted kkfl-scope-note"></div>
    </div>
    <div id="kkfl-library" hidden>
      <div class="kf-row"><button type="button" id="kkfl-back">‹ 我的字体</button><button type="button" id="kkfl-add">＋ 添加</button></div>
      <div class="kf-tabs" role="group" aria-label="选择字体用途">
        <button type="button" id="kkfl-primary">主字体</button>
        <button type="button" id="kkfl-secondary">补充字体</button>
      </div>
      <div id="kkfl-binding"><span id="kkfl-owner"></span>
        <label>独立绑定<input id="kkfl-bind" type="checkbox" role="switch" class="kf-switch"></label>
      </div>
      <input type="search" id="kkfl-search" placeholder="搜索名称、字体名或文件名" aria-label="搜索字体">
      <div id="kkfl-fallback-body" hidden>
        <div id="kkfl-selected"></div><ol id="kkfl-fallback-list"></ol>
        <div id="kkfl-follow-help">未设置搭配的主字体会沿用开启跟随的字体。</div>
        <div id="kkfl-fallback-note" role="status"></div>
      </div>
      <div id="kkfl-list"></div>
        <div class="kkfl-pagination">
          <label for="kkfl-page-size">每页显示</label>
          <input id="kkfl-page-size" type="number" min="1" max="100" step="1" value="10" aria-label="每页字体数量" />
          <span>条</span>
          <span class="kkfl-page-spacer"></span>
          <button type="button" id="kkfl-page-prev" class="menu_button" aria-label="上一页" title="上一页">‹</button>
          <span id="kkfl-page-indicator" aria-live="polite">1 / 1</span>
          <button type="button" id="kkfl-page-next" class="menu_button" aria-label="下一页" title="下一页">›</button>
        </div>
    </div>
    <div id="kkfl-new" hidden>
      <div class="kf-row"><button type="button" id="kkfl-return">‹ 返回收藏</button></div>
        <div class="kkfl-form"><div class="kkfl-title">添加在线 CSS 字体</div>
          <label for="kkfl-remote-name">收藏名称（选填）</label><input id="kkfl-remote-name" type="text" placeholder="默认使用识别出的字体名" />
          <label for="kkfl-remote-family">CSS 字体名（选填）</label><input id="kkfl-remote-family" type="text" placeholder="留空时从 CSS 链接识别" />
          <label for="kkfl-remote-url">CSS 地址或整段 @import</label><textarea id="kkfl-remote-url" rows="2" placeholder='@import url("https://fontsapi.zeoseven.com/937/main/result.css");'></textarea>
          <button type="button" id="kkfl-add-remote">添加在线字体</button>
        </div>
        <div class="kkfl-form"><div class="kkfl-title">添加本地字体文件</div>
          <label for="kkfl-local-name">收藏名称（选填）</label><input id="kkfl-local-name" type="text" placeholder="自动使用字体内置名称或文件名" />
          <label for="kkfl-local-file">字体文件</label><div class="kkfl-file-picker"><input id="kkfl-local-file" type="file" accept=".woff2,.woff,.ttf,.otf,font/woff,font/woff2,font/ttf,font/otf" hidden /><button type="button" id="kkfl-choose-local" class="menu_button">选择字体文件</button><span id="kkfl-local-filename" class="kkfl-muted">未选择文件</span></div>
          <label class="kkfl-check"><input type="checkbox" id="kkfl-local-variable" /> 这是可变字体（支持 100–900 字重）</label>
          <label for="kkfl-file-weight">普通字体文件的原始字重</label><select id="kkfl-file-weight"><option value="400">400 常规</option><option value="100">100</option><option value="200">200</option><option value="300">300</option><option value="500">500</option><option value="600">600</option><option value="700">700 粗体</option><option value="800">800</option><option value="900">900</option></select>
          <button type="button" id="kkfl-add-local" disabled>添加本地字体</button>
      </div>
    </div>

    </div></div></div>`;
  host.append(root);
  for(const button of root.querySelectorAll('.kf-info')){
    const note=byId(button.getAttribute('aria-controls'));
    button.onclick=()=>{
      note.hidden=!note.hidden;
      button.setAttribute('aria-expanded',String(!note.hidden));
    };
  }
  const language = byId('kkfl-preview-language');
  const customInput = byId('kkfl-custom-sample');
  const preview = byId('kkfl-preview');
  language.value = settings.previewLanguage;
  customInput.value = settings.customSample;
  function showSample(){
    const lang=language.value;
    const codes=lang==='all'?Object.keys(PREVIEW_SAMPLES):[lang];
    preview.textContent=lang==='custom'?(customInput.value || PREVIEW_SAMPLES['zh-CN']):
      codes.map(code=>PREVIEW_SAMPLES[code]).join('\n')+'\nAa Bb Cc   0123456789';
    customInput.hidden=lang!=='custom';
  }
  showSample();
  language.onchange=()=>{settings.previewLanguage=language.value;if(language.value==="custom")settings.customSample=customInput.value;save();showSample()};
  customInput.oninput=()=>{settings.previewLanguage="custom";settings.customSample=customInput.value;save();showSample()};
  const editor=byId('kkfl-editor');
  byId('kkfl-edit').onclick=()=>{
    editor.hidden=!editor.hidden;
    if(!editor.hidden){
      if(!settings.customSample) customInput.value=preview.textContent;
      language.value='custom';showSample();customInput.focus();customInput.select();
    }else{language.value=settings.previewLanguage;showSample()}
  };
  byId('kkfl-done').onclick=()=>{
    if(language.value==='custom') settings.customSample=customInput.value;
    settings.previewLanguage=language.value;save();editor.hidden=true;showSample();
  };
  const more=byId('kkfl-more'), tools=byId('kkfl-tools');
  function menu(open){tools.hidden=!open;more.setAttribute('aria-expanded',String(open))}
  more.onclick=e=>{ e.stopPropagation(); menu(tools.hidden); };
  document.addEventListener('click',e=>{
    if(!tools.hidden && !more.contains(e.target) && (!tools.contains(e.target)||e.target.closest('#kkfl-import,#kkfl-export'))) menu(false);
  });
  root.addEventListener('keydown',e=>{if(e.key==='Escape') menu(false)});
  byId('kkfl-open').onclick=()=>openLibrary(false);
  byId('kkfl-choose-backup').onclick=()=>{
    const summary=byId('kkfl-summary');
    summary.hidden=!summary.hidden;
    renderFallback();
  };
  byId('kkfl-primary').onclick=()=>openLibrary(false);
  byId('kkfl-secondary').onclick=()=>openLibrary(true);
  byId('kkfl-search').oninput=()=>{currentPage=1;renderList()};
  byId('kkfl-back').onclick=()=>showView('main');
  byId('kkfl-add').onclick=()=>showView(backupMode?'main':'new');
  byId('kkfl-return').onclick=()=>showView('library');
  const slider=byId('kkfl-weight'), numeric=byId('kkfl-weight-label');
  function paint(){
    slider.style.setProperty('--progress',((Number(slider.value)-100)/8)+'%');
    byId('kkfl-minus').disabled=+slider.value<=100;
    byId('kkfl-plus').disabled=+slider.value>=900;
  }
  slider.oninput=paint;
  function commit(value){
    slider.value=String(validWeight(value));
    slider.dispatchEvent(new Event('input'));slider.dispatchEvent(new Event('change'));
  }
  numeric.onfocus=()=>numeric.select();
  numeric.onclick=()=>numeric.select();
  numeric.oninput=()=>{
    if(numeric.value && numeric.validity.valid){
      slider.value=numeric.value;
      paint();
      updatePreview(Number(numeric.value));
    }
  };
  numeric.onchange=()=>commit(numeric.value||settings.weight);
  numeric.onblur=()=>{
    if(!numeric.value || Number(numeric.value)!==settings.weight) commit(numeric.value||settings.weight);
    else if(+slider.value!==settings.weight) commit(settings.weight);
  };
  numeric.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();numeric.blur()}};
  byId('kkfl-minus').onclick=()=>commit(+slider.value-10);
  byId('kkfl-plus').onclick=()=>commit(+slider.value+10);

  byId('kkfl-export').addEventListener('click', () => { exportCollection().catch(error => info('导出失败：' + error.message, true)); });
  byId('kkfl-import').addEventListener('click', () => byId('kkfl-import-file').click());
  byId('kkfl-import-file').addEventListener('change', async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try { await importCollection(file); } catch (error) { info('导入失败：' + error.message, true); }
  });
  byId('kkfl-update-extension').addEventListener('click', async () => {
    const button = byId('kkfl-update-extension');
    if (updateBusy) {
      // Second click cancels the wait; the server may still finish in the background.
      updateAbort?.abort();
      return;
    }
    const original = button.innerHTML;
    updateBusy = true;
    updateAbort = new AbortController();
    const baseline = await extensionFileStamp();
    const started = Date.now();
    const tick = setInterval(() => {
      const seconds = Math.round((Date.now() - started) / 1000);
      button.textContent = `正在更新… ${seconds}s（点击取消）`;
    }, 1000);
    button.textContent = '正在更新… 0s（点击取消）';
    let succeeded = false;
    const watcher = baseline ? setInterval(async () => {
      const stamp = await extensionFileStamp();
      if (!stamp || stamp === baseline) return;
      clearInterval(watcher);
      succeeded = true;
      button.disabled = true;
      button.textContent = '已更新，正在刷新…';
      info('检测到插件文件已更新，正在刷新…');
      setTimeout(() => location.reload(), 400);
    }, 2500) : 0;
    try {
      const target = await extensionTarget();
      // /update already checks the repo before pulling, so an extra version round-trip
      // would only double the slow server-side git fetch.
      const result = await extensionRequest('update', target, 120000, updateAbort);
      if (result.isUpToDate) {
        setUpdateBadge(false);
        sessionStorage.setItem(UPDATE_CACHE_KEY, JSON.stringify({ at: 0, stale: false }));
        info('字体库已经是最新版本。');
        return;
      }
      succeeded = true;
      button.disabled = true;
      sessionStorage.removeItem(UPDATE_CACHE_KEY);
      setUpdateBadge(false);
      info('字体库已更新至 ' + result.shortCommitHash + '，正在刷新…');
      button.textContent = '已更新，正在刷新…';
      setTimeout(() => location.reload(), 700);
      // If the reload is blocked, leave a hint instead of hanging on “refreshing”.
      setTimeout(() => {
        if (document.visibilityState === 'visible') info('如果没有自动刷新，请手动刷新页面（Ctrl + F5）。');
      }, 6000);
      return;
    } catch (error) {
      info('字体库更新失败：' + error.message, true);
    } finally {
      clearInterval(watcher);
      clearInterval(tick);
      updateBusy = false;
      updateAbort = null;
      if (!succeeded) {
        button.innerHTML = original;
        button.disabled = false;
      }
    }
  });
  byId('kkfl-page-size').addEventListener('change', e => {
    const n = Math.round(Number(e.target.value));
    settings.pageSize = Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : 10;
    currentPage = 1;
    e.target.value = String(settings.pageSize);
    save();
    renderList();
  });
  byId('kkfl-page-prev').addEventListener('click', () => { currentPage--; renderList(); });
  byId('kkfl-page-next').addEventListener('click', () => { currentPage++; renderList(); });
  byId('kkfl-toggle').addEventListener('change',e=>{settings.enabled=e.target.checked;save();apply().catch(e=>info(e.message,true));renderList();});
  byId('kkfl-fallback-enabled').addEventListener('change', e => {
    const item = settings.entries.find(entry => entry.id === settings.activeId);
    if (!item) return;
    item.fallback = { fixed:isBound(item), enabled: e.target.checked, ids: pairing(item)?.ids || [] };
    save();
    renderFallback();
    apply().catch(error => info(error.message, true));
  });
  byId('kkfl-weight-scope').addEventListener('change', e => {
    settings.weightScope = ['off', 'chat', 'global'].includes(e.target.value) ? e.target.value : 'off';
    updateWeightScopeNote();
    if (activeFamily) injectCSS(activeFamily);
    save();
  });
  const boldMode = byId('kkfl-preview-bold-mode');
  boldMode.value = settings.previewBoldMode === 'native' ? 'native' : 'stroke';
  updateBoldModeControls();
  boldMode.addEventListener('change', e => {
    settings.previewBoldMode = e.target.value === 'native' ? 'native' : 'stroke';
    save();
    updatePreview(validWeight(byId('kkfl-weight').value));
  });
  let previewFrame = 0;
  byId('kkfl-weight').addEventListener('input', e => {
    byId('kkfl-weight-label').value = validWeight(e.target.value);
    // Coalesce pointer-rate events into a single paint per frame.
    if (previewFrame) return;
    previewFrame = requestAnimationFrame(() => {
      previewFrame = 0;
      updatePreview(validWeight(byId('kkfl-weight').value));
    });
  });
  byId('kkfl-weight').addEventListener('change',e=>{
    settings.weight = validWeight(e.target.value);
    if (activeFamily && settings.weightScope !== 'off') injectCSS(activeFamily);
    save();
  });
  byId('kkfl-scope').addEventListener('change',e=>{
    settings.scope = ['chat','global','all'].includes(e.target.value) ? e.target.value : 'chat';
    updateScopeNote();
    if (activeFamily) injectCSS(activeFamily);
    save();
  });
  byId('kkfl-add-remote').addEventListener('click',async ()=>{
    root.inert = true;
    try {
      const url=parseCssLink(byId('kkfl-remote-url').value);
      const family=validFamily(byId('kkfl-remote-family').value.trim() || await onlineFamily(url));
      const name=byId('kkfl-remote-name').value.trim() || family;
      const item={id:uuid(),name:name.slice(0,100),family,url,type:'remote'};
      settings.entries.push(item); settings.activeId=item.id; settings.enabled=true;save();showView('main');renderList();
      apply().then(()=>info('已添加在线字体。如果显示未变化，请确认 CSS 的真实 font-family 名称。')).catch(e=>info(e.message,true));
      byId('kkfl-remote-name').value='';byId('kkfl-remote-family').value='';byId('kkfl-remote-url').value='';
    } catch(e) {info(e.message,true);} finally { root.inert = false; }
  });
  byId('kkfl-choose-local').addEventListener('click', () => byId('kkfl-local-file').click());
  byId('kkfl-local-file').addEventListener('change', e => {
    byId('kkfl-local-filename').textContent = e.target.files?.[0]?.name || '未选择文件';
    byId('kkfl-add-local').disabled = !e.target.files?.length;
  });
  byId('kkfl-add-local').addEventListener('click',async()=>{
    const button=byId('kkfl-add-local');
    try {
      const file=byId('kkfl-local-file').files?.[0];if(!file)throw new Error('请选择字体文件。');
      if(!/\.(woff2?|ttf|otf)$/i.test(file.name))throw new Error('只支持 woff2 / woff / ttf / otf 文件。');
      if(file.size>25*1024*1024)throw new Error('单个字体文件大小上限为 25 MB。');
      button.disabled=true;
      root.inert = true;
      const name=byId('kkfl-local-name').value.trim() || await localName(file);
      const id=uuid();
      const item={id,type:'local',name:name.slice(0,100),filename:file.name,variable:byId('kkfl-local-variable').checked,fileWeight:validWeight(byId('kkfl-file-weight').value)};
      await dbAct('readwrite',id,file);
      settings.entries.push(item);
      settings.activeId=id;settings.enabled=true;save();showView('main');renderList();await apply();
      info(`已添加本地字体「${name}」。`);byId('kkfl-local-name').value='';byId('kkfl-local-file').value='';byId('kkfl-local-filename').textContent='未选择文件';
    }catch(e){info(e.message,true);}finally{button.disabled=!byId('kkfl-local-file').files?.length;root.inert=false;}
  });
  renderList();
  byId('kkfl-version').textContent = 'v' + VERSION;
  setTimeout(checkForUpdates, 2000);
  return true;
}
async function boot() {
  if(!window.SillyTavern?.getContext) { console.warn('[Font Library] SillyTavern context unavailable'); return; }
  const {getCurrentUserHandle} = await import('/scripts/user.js');
  storageKey = EXT_KEY + ':' + getCurrentUserHandle();
  const saved = localStorage.getItem(storageKey);
  settings = saved ? JSON.parse(saved) : structuredClone(DEFAULTS);
  // v1.4.0 dropped the optional server plugin; keep the shared-mode preferences.
  const sharedPrefs = localStorage.getItem(storageKey + ':prefs');
  if (sharedPrefs) {
    try {
      const { entries, ...prefs } = JSON.parse(sharedPrefs);
      Object.assign(settings, prefs);
    } catch { /* Corrupt preferences are ignored. */ }
    localStorage.removeItem(storageKey + ':prefs');
  }
  localStorage.removeItem(storageKey + ':shared');
  // v1.3.5 replaced the adjustBody checkbox with a three-way weight scope.
  if ('adjustBody' in settings) {
    if (!settings.weightScope) settings.weightScope = settings.adjustBody ? 'chat' : 'off';
    delete settings.adjustBody;
  }
  for (const [k,v] of Object.entries(DEFAULTS)) if (!(k in settings)) settings[k]=structuredClone(v);
  if(!Array.isArray(settings.entries))settings.entries=[];
  pruneFallbacks(settings.entries);
  settings.followIds = fallbackFor({enabled:true, ids:settings.followIds}, '', new Set(settings.entries.map(e=>e.id)))?.ids || [];
  if(!['chat','global','all'].includes(settings.scope))settings.scope='chat';
  if(!['off','chat','global'].includes(settings.weightScope)) settings.weightScope='off';
  if(!['stroke','native'].includes(settings.previewBoldMode))settings.previewBoldMode='stroke';
  if(!['zh-CN','ja','en','ko','all','custom'].includes(settings.previewLanguage)) settings.previewLanguage='zh-CN';
  if(typeof settings.customSample !== 'string') settings.customSample='';
  settings.pageSize = Math.max(1, Math.min(100, Math.round(Number(settings.pageSize) || 10)));
  save = () => {
    localStorage.setItem(storageKey, JSON.stringify(settings));
    // 通知同步模块：收藏变了，该写回文件夹了（没有监听者时不会有任何开销）。
    document.dispatchEvent(new CustomEvent('kkfl:settings-changed'));
  };
  if (sharedPrefs) save();
  await apply().catch(e=>console.error('[Font Library]', e));
  // 跟随 data/default-user 文件夹同步收藏（实现见 sync.js）
  import('./sync.js').then(m=>m.startSync()).catch(e=>console.warn('[Font Library] 同步模块加载失败', e));
  if(createUI())return;
  const observer=new MutationObserver(()=>{if(createUI()) observer.disconnect();});
  observer.observe(document.body,{childList:true,subtree:true});
  setTimeout(()=>observer.disconnect(),30000);
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot,{once:true});else boot();
