'use strict';
/**
 * 扩展 popup：读取当前标签页 → 发给本地服务识别推理 → 在页面里点选答案。
 * 勾选「逐题作答」后会循环：作答 → 点「下一题」→ 等页面变化 → 继续，直到没有下一题。
 *
 * 注入方式：先 executeScript({files:['page-actions.js']}) 把 clickInPage/grabPage/
 * advancePage/pageSignature 挂到页面的 globalThis.__quizActions 上，再用 args 传参调用。
 * 这样复用与 Playwright 完全相同的一份逻辑，也不需要 eval
 * （MV3 的内容安全策略禁止 eval / new Function）。
 */

const DEFAULT_SERVER = 'http://127.0.0.1:7788';
// 版本页脚：发布时改这里（版本号本身在 manifest.json / package.json / background.js）
const RELEASE_DATE = '2026.12.31';
const AUTHORS = 'Jeerry v1.0、HaneDaniko v2.0';
const $ = (s) => document.querySelector(s);
let tabId = null;
let running = false;

/* ------------------------------------------------------------------ *
 * 外观主题：深色 / 浅色 + 自定义强调色 + 背景图片（压缩后存 local）+ 透明度
 * ------------------------------------------------------------------ */

const THEME_KEY = 'themeSettings';

/** 图片缩小并压成 JPEG，避免大图塞爆 chrome.storage.local 配额 */
function compressImage(dataUrl, maxSide, quality) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = reject;
    img.src = dataUrl;
  });
}

async function applyTheme() {
  const root = document.documentElement;
  const saved = await chrome.storage.local.get(THEME_KEY);
  const s = saved[THEME_KEY] || {};
  const mode = s.mode === 'light' ? 'light' : 'dark';
  const accent = typeof s.accent === 'string' ? s.accent : '';
  const bgImage = typeof s.bgImage === 'string' ? s.bgImage : '';
  const bgOpacity = typeof s.bgOpacity === 'number' ? s.bgOpacity : 1;

  document.body.dataset.theme = mode;
  const modeSel = $('#themeMode');
  if (modeSel) modeSel.value = mode;
  if (accent) {
    root.style.setProperty('--accent', accent);
    root.style.setProperty('--accent-light', accent);
    const ac = $('#themeAccent');
    if (ac) ac.value = accent;
  }
  root.style.setProperty('--bg-image', bgImage ? `url(${bgImage})` : 'none');
  root.style.setProperty('--bg-opacity', String(bgOpacity));
  const op = $('#bgOpacity');
  if (op) op.value = Math.round(bgOpacity * 100);
  const ov = $('#bgOpacityVal');
  if (ov) ov.textContent = Math.round(bgOpacity * 100) + '%';
}

async function initTheme() {
  const readTheme = async () => (await chrome.storage.local.get(THEME_KEY))[THEME_KEY] || {};

  $('#themeMode').addEventListener('change', async () => {
    const s = await readTheme();
    s.mode = $('#themeMode').value;
    await chrome.storage.local.set({ [THEME_KEY]: s });
    await applyTheme();
  });

  $('#themeAccent').addEventListener('input', async () => {
    const accent = $('#themeAccent').value;
    const s = await readTheme();
    s.accent = accent;
    await chrome.storage.local.set({ [THEME_KEY]: s });
    const root = document.documentElement;
    root.style.setProperty('--accent', accent);
    root.style.setProperty('--accent-light', accent);
  });

  $('#bgImage').addEventListener('change', async () => {
    const file = $('#bgImage').files && $('#bgImage').files[0];
    if (!file || !/^image\//.test(file.type)) return;
    let dataUrl = await new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.readAsDataURL(file);
    });
    try {
      dataUrl = await compressImage(dataUrl, 1280, 0.85);
    } catch (_) { /* 压缩失败就用原图 */ }
    const s = await readTheme();
    s.bgImage = dataUrl;
    await chrome.storage.local.set({ [THEME_KEY]: s });
    await applyTheme();
  });

  $('#bgClear').addEventListener('click', async () => {
    const s = await readTheme();
    delete s.bgImage;
    await chrome.storage.local.set({ [THEME_KEY]: s });
    const fi = $('#bgImage');
    if (fi) fi.value = '';
    await applyTheme();
  });

  $('#bgOpacity').addEventListener('input', async () => {
    const v = Number($('#bgOpacity').value) / 100;
    const s = await readTheme();
    s.bgOpacity = v;
    await chrome.storage.local.set({ [THEME_KEY]: s });
    document.documentElement.style.setProperty('--bg-opacity', String(v));
    const ov = $('#bgOpacityVal');
    if (ov) ov.textContent = Math.round(v * 100) + '%';
  });

  await applyTheme();
}

async function getServer() {
  const { server } = await chrome.storage.local.get('server');
  return (server || DEFAULT_SERVER).replace(/\/+$/, '');
}

/* ------------------------------------------------------------------ *
 * 本地服务控制（Native Messaging）：启动 / 停止 / 状态 + 自动启动
 * ------------------------------------------------------------------ */

const NATIVE_HOST = 'com.quizsolver.host';

function sendNative(msg) {
  return new Promise((resolve) => {
    try {
      if (!chrome.runtime || !chrome.runtime.sendNativeMessage) return resolve(null);
      chrome.runtime.sendNativeMessage(NATIVE_HOST, msg, (resp) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(resp || null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

async function probeServer() {
  try {
    const server = await getServer();
    const res = await fetch(server + '/api/ext-version', { cache: 'no-store' });
    if (res.ok) return true;
  } catch (_) {}
  return false;
}

/** 确保本地服务在运行：已运行直接返回；否则用原生宿主后台启动并等待就绪。 */
async function ensureServer() {
  if (await probeServer()) return true;
  const r = await sendNative({ action: 'start' });
  if (!r || !r.ok) return false;
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    if (await probeServer()) return true;
  }
  return false;
}

async function refreshServerStatus() {
  const el = $('#srvStatus');
  if (!el) return;
  const up = await probeServer();
  el.textContent = up ? '服务：运行中' : '服务：未运行';
  el.classList.toggle('down', !up);
}

async function startServerNative() {
  const el = $('#srvStatus');
  if (!el) return;
  el.textContent = '服务：启动中…';
  el.classList.remove('down');
  const r = await sendNative({ action: 'start' });
  if (!r || !r.ok) {
    el.textContent = '服务：启动失败（请运行 native-host\\install-host.bat 安装宿主，或双击 start-bg.bat）';
    el.classList.add('down');
    return;
  }
  let up = false;
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    if (await probeServer()) { up = true; break; }
  }
  el.textContent = up ? '服务：运行中' : '服务：启动中（未就绪）';
  el.classList.toggle('down', !up);
}

async function stopServerNative() {
  const el = $('#srvStatus');
  if (!el) return;
  await sendNative({ action: 'stop' });
  el.textContent = '服务：已停止';
  el.classList.add('down');
}

/** 注入公共脚本并确认可用 */
async function ensureActions() {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['page-actions.js'] });
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => !!(globalThis.__quizActions && globalThis.__quizActions.clickInPage),
  });
  if (!result) throw new Error('注入页面脚本失败（该页面可能禁止脚本注入）');
}

async function evalInPage(func, args) {
  const [out] = await chrome.scripting.executeScript({ target: { tabId }, func, args: args || [] });
  return out?.result;
}

/* ------------------------------------------------------------------ *
 * 真实鼠标点击（chrome.debugger → CDP Input.dispatchMouseEvent）
 *
 * 为什么需要它：DOM 派发的事件 isTrusted 恒为 false，很多站点会忽略；
 * 只有走 CDP 注入的鼠标事件才是可信的。
 * 注意：debugger 会在页面顶部显示一条「正在调试此浏览器」的横幅，
 * 所以只在「页面内点击没生效」时才 attach，用完立刻 detach。
 * ------------------------------------------------------------------ */

let debuggerAttached = false;

async function withDebugger(fn) {
  if (!debuggerAttached) {
    await new Promise((resolve, reject) => {
      chrome.debugger.attach({ tabId }, '1.3', () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    });
    debuggerAttached = true;
  }
  try {
    return await fn();
  } finally {
    /* 由调用方决定何时 detach */
  }
}

async function detachDebugger() {
  if (!debuggerAttached) return;
  debuggerAttached = false;
  await new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function cdp(method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (res) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(res);
    });
  });
}

/** 用真实鼠标点一下（视口坐标） */
async function realClick(point) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  await withDebugger(async () => {
    const base = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none', buttons: 0 });
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, buttons: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 });
  });
  return true;
}

/** 取页面文本 + 截图（长页整页逐屏截图，短页单张可见区截图） */
async function collect(tab) {
  await ensureActions();
  // 站点配置里的 rootSel 优先：只抽页面这一块
  const { siteRules } = await chrome.storage.local.get('siteRules');
  const { rule } = findSiteRule(siteRules || {}, hostKey(currentUrl));
  const rootSel = String(rule?.rootSel || '').trim();
  const page = await evalInPage((sel) => globalThis.__quizActions.grabPage(100000, sel), rootSel);

  let shots = [];
  if ($('#withShot').checked) {
    try {
      // 长页（题目排在同一页、需要滚动）只截当前视口会漏掉屏幕外的题：
      // 复用 watcher 的整页逐屏截图（captureLongPage）。它只在确实可滚动时才拍多屏，
      // 不可滚动返回 null，这里退回单张可见区截图。
      const [{ result: hasWatcher }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => !!globalThis.__quizWatcher,
      });
      if (!hasWatcher) {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['watcher.js'] });
      }
      const [{ result: full }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => globalThis.__quizWatcher?.captureLongPage?.() || null,
      });
      if (Array.isArray(full) && full.length) {
        shots = full.map((base64) => ({ base64, mime: 'image/png' }));
      } else {
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
        const base64 = String(dataUrl).split(',')[1];
        if (base64) shots = [{ base64, mime: 'image/png' }];
      }
    } catch (_) {
      /* 某些页面不允许截图/注入失败，退回单张可见区截图，再失败退回纯文本识别 */
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
        const base64 = String(dataUrl).split(',')[1];
        if (base64) shots = [{ base64, mime: 'image/png' }];
      } catch (_) {}
    }
  }
  return { page, shots };
}

/* ------------------------------------------------------------------ *
 * API 配置（模型服务）：从本地服务读 / 写 baseURL + apiKey + model
 * ------------------------------------------------------------------ */

const API_PRESETS = {
  deepseek: { baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  tongji: { baseURL: 'https://agi.tongji.edu.cn/v1', model: 'DeepSeek-V4.1-Flash' },
};

async function loadApiConfig() {
  try {
    const server = await getServer();
    const res = await fetch(server + '/api/config', { cache: 'no-store' });
    const cfg = await res.json();
    if (cfg && cfg.baseURL) $('#apiBaseURL').value = cfg.baseURL;
    if (cfg && cfg.model) $('#apiModel').value = cfg.model;
    if (cfg && typeof cfg.essayPrompt === 'string') $('#essayPrompt').value = cfg.essayPrompt;
    $('#apiStatus').textContent = cfg?.hasKey ? '已配置密钥' : '未配置密钥';
  } catch (e) {
    $('#apiStatus').textContent = '读配置失败：' + e.message;
  }
}

async function saveApiConfig() {
  const baseURL = $('#apiBaseURL').value.trim();
  const model = $('#apiModel').value.trim();
  const apiKey = $('#apiKey').value.trim();
  const essayPrompt = $('#essayPrompt')?.value ?? '';
  if (!baseURL) {
    $('#apiStatus').textContent = 'Base URL 不能为空';
    return;
  }
  const payload = { baseURL, model, essayPrompt };
  if (apiKey) payload.apiKey = apiKey; // 留空则不修改（密钥不回显，避免误清）
  $('#apiStatus').textContent = '保存中…';
  try {
    const server = await getServer();
    const res = await fetch(server + '/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const out = await res.json();
    if (out && out.ok) {
      $('#apiKey').value = '';
      $('#apiStatus').textContent = '已保存：' + out.baseURL + ' · ' + out.model;
    } else {
      $('#apiStatus').textContent = '保存失败：' + (out?.error || res.status);
    }
  } catch (e) {
    $('#apiStatus').textContent = '保存失败：' + e.message;
  }
}

async function init() {
  await initTheme();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    $('#status').textContent = '找不到当前标签页';
    return;
  }
  tabId = tab.id;
  currentUrl = tab.url || '';
  $('#url').textContent = tab.url || '';
  if (!/^https?:/i.test(tab.url || '')) {
    $('#status').innerHTML = '<span class="err">当前不是普通网页（浏览器内部页无法注入脚本），请切换到题目页面。</span>';
    $('#go').disabled = true;
  }

  // 记住上次的勾选
  const saved = await chrome.storage.local.get([
    'autoAdvance', 'allowSubmit', 'maxPages', 'pageDelay', 'useMouse', 'visual', 'watchInterval', 'watchShot', 'imageOnly', 'watchOnce', 'answerOnly',
  ]);
  if (saved.autoAdvance) $('#autoAdvance').checked = true;
  if (saved.allowSubmit) $('#allowSubmit').checked = true;
  if (saved.maxPages) $('#maxPages').value = saved.maxPages;
  if (saved.pageDelay) $('#pageDelay').value = saved.pageDelay;
  if (saved.useMouse === false) $('#useMouse').checked = false;
  if (saved.visual) $('#visual').checked = true;
  if (saved.watchInterval) $('#watchInterval').value = saved.watchInterval;
  if (saved.imageOnly) $('#imageOnly').checked = true;
  if (saved.watchOnce) $('#watchOnce').checked = true;
  if (saved.answerOnly) $('#answerOnly').checked = true;

  // 监测按钮的当前状态
  chrome.runtime.sendMessage({ type: 'watch-query', tabId }, (r) => {
    if (r?.watching) setWatchBtn(true);
  });
  $('#watch').addEventListener('click', toggleWatch);
  // 模型用量与余额（折叠面板，默认不占地方）
  $('#usageRefresh')?.addEventListener('click', () => loadUsage(true));
  loadUsage(false);

  // 当前网页配置区
  $('#siteSave').addEventListener('click', () => saveSiteRule(false));
  $('#siteReset').addEventListener('click', () => saveSiteRule(true));
  await fillSiteRule();

  showVersion();

  // API 配置区
  $('#apiPreset').addEventListener('change', () => {
    const p = API_PRESETS[$('#apiPreset').value];
    if (p) {
      $('#apiBaseURL').value = p.baseURL;
      $('#apiModel').value = p.model;
    }
  });
  $('#apiSave').addEventListener('click', saveApiConfig);
  loadApiConfig();

  // 服务启动 / 停止按钮（原生宿主）
  $('#srvStart').addEventListener('click', startServerNative);
  $('#srvStop').addEventListener('click', stopServerNative);
  refreshServerStatus();
}

/**
 * 显示扩展版本，并检查「文件已更新但浏览器里还是旧版」。
 *
 * 这是踩过的坑：Edge 里装的是几天前的 1.1.0，代码早就到 1.5.0 了，
 * 于是用户看到的现象是「监测识别不到题目」——其实是旧代码没有逐 frame 读取。
 *
 * 判定办法必须是「浏览器里加载的版本」vs「磁盘上的版本」：
 *
 *   - 浏览器里加载的：chrome.runtime.getManifest().version —— 可信。
 *   - 磁盘上的：只能问本机服务（GET /api/ext-version），它直接读 extension/manifest.json。
 *
 * 曾经试过拿 background.js 里写死的 BUILD_VERSION 当「磁盘版本」，**这是错的**：
 * 实测把磁盘上的 BUILD_VERSION 改成 9.9.9 并重启 service worker 后，
 * 返回的仍然是旧值 1.5.0 —— 浏览器把脚本也一起缓存了，两者永远相等，
 * 这个警告永远不会触发。必须由外部（本机服务）读磁盘才能知道真实情况。
 *
 * 服务没启动时就不显示警告（无法判断，不能瞎报）。
 */
async function showVersion() {
  const el = $('#ver');
  const warn = $('#verWarn');
  if (!el) return;

  const loaded = chrome.runtime.getManifest().version;
  el.textContent = 'v' + loaded + ' · ' + RELEASE_DATE + ' · ' + AUTHORS;
  el.classList.remove('old');
  if (warn) warn.hidden = true;

  let disk = '';
  try {
    const server = await getServer();
    const res = await fetch(server + '/api/ext-version', { cache: 'no-store' });
    if (res.ok) {
      const j = await res.json();
      disk = (j && j.disk) || '';
    }
  } catch (_) {
    // 服务没开，无从判断
    return;
  }

  if (disk && disk !== loaded) {
    el.classList.add('old');
    if (warn) {
      warn.textContent = '磁盘上的扩展已是 v' + disk + '，请到扩展页点「重新加载」';
      warn.hidden = false;
    }
  }
}

function setWatchBtn(on) {
  const b = $('#watch');
  if (!b) return;
  b.classList.toggle('on', on);
  b.textContent = on ? '停止实时监测' : '开始实时监测（只看答案，不点页面）';
}

/* ---------- 当前网页配置（按域名保存到 chrome.storage.local.siteRules） ---------- */
function hostKey(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (_) {
    return '';
  }
}

function findSiteRule(rules, host) {
  const out = { key: '', rule: null };
  for (const k of Object.keys(rules || {})) {
    const key = String(k || '').toLowerCase().trim();
    if (!key) continue;
    if (host === key || host.endsWith('.' + key)) {
      if (key.length > out.key.length) out.key = k;
    }
  }
  out.rule = out.key ? rules[out.key] || {} : null;
  return out;
}

async function fillSiteRule() {
  const host = hostKey(currentUrl);
  $('#siteHost').textContent = host ? '· ' + host : '';
  const { siteRules } = await chrome.storage.local.get('siteRules');
  const { rule } = findSiteRule(siteRules || {}, host);
  const r = rule || {};
  $('#rootSel').value = r.rootSel || '';
  $('#siteMode').value = r.recognizeMode === 'image' ? 'image' : 'auto';
  $('#siteShot').checked = r.withShot !== false;
  $('#siteInterval').value = r.intervalMs || 2500;
  $('#siteHint').textContent = rule
    ? '本站已保存配置；监测时优先使用这里的设置。'
    : '还没有为本站保存配置，监测时使用上面的全局设置。';
}

async function saveSiteRule(reset) {
  const host = hostKey(currentUrl);
  if (!host) return;
  const { siteRules } = await chrome.storage.local.get('siteRules');
  const rules = { ...(siteRules || {}) };
  if (reset) {
    delete rules[host];
    await chrome.storage.local.set({ siteRules: rules });
    $('#siteHint').textContent = '已清除本站配置。';
    await fillSiteRule();
    return;
  }
  const rule = {
    rootSel: String($('#rootSel').value || '').trim(),
    recognizeMode: $('#siteMode').value === 'image' ? 'image' : 'auto',
    withShot: $('#siteShot').checked,
    intervalMs: Math.max(1200, Number($('#siteInterval').value) || 2500),
  };
  rules[host] = rule;
  await chrome.storage.local.set({ siteRules: rules });
  $('#siteHint').textContent = '已保存：' + host + '（' + (rule.rootSel || '自动题目区域') + '，' + (rule.recognizeMode === 'image' ? '只认截图' : '截图+文字') + '）';
  // 全局默认也同步，避免下次没填站点时不一致
  $('#watchInterval').value = rule.intervalMs;
  $('#withShot').checked = rule.withShot;
  $('#imageOnly').checked = rule.recognizeMode === 'image';
}

let currentUrl = '';

async function toggleWatch() {
  if (!tabId) return;
  const btn = $('#watch');
  btn.disabled = true;
  try {
    const on = btn.classList.contains('on');
    if (on) {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: () => globalThis.__quizWatcher?.stop(),
      });
      setWatchBtn(false);
      $('#watchHint').textContent = '已停止。';
      return;
    }

    const server = await getServer();
    if (!(await ensureServer())) {
      $('#watchHint').textContent = '本地服务未启动。请点上方「启动服务」，或双击项目根目录的 start-bg.bat。';
      return;
    }
    // 站点配置优先，其次才是上面的全局勾选
    const { siteRules } = await chrome.storage.local.get('siteRules');
    const { rule } = findSiteRule(siteRules || {}, hostKey(currentUrl));
    const interval = Number(rule?.intervalMs || $('#watchInterval').value) || 2500;
    const withShot = typeof rule?.withShot === 'boolean' ? rule.withShot : $('#withShot').checked;
    const recognizeMode = (rule?.recognizeMode || ($('#imageOnly').checked ? 'image' : 'auto')) === 'image' ? 'image' : 'auto';
    const rootSel = String(rule?.rootSel || '').trim();
    const once = !!$('#watchOnce')?.checked;
    const answerOnly = !!$('#answerOnly')?.checked;
    await chrome.storage.local.set({ watchInterval: interval, watchShot: withShot, imageOnly: $('#imageOnly').checked, watchOnce: once, answerOnly });

    await chrome.scripting.executeScript({ target: { tabId }, files: ['page-actions.js'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['vendor/katex/katex.min.js'] });
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        if (!document.querySelector('link[data-qw-katex]')) {
          const l = document.createElement('link');
          l.rel = 'stylesheet';
          l.href = chrome.runtime.getURL('vendor/katex/katex.min.css');
          l.dataset.qwKatex = '1';
          (document.head || document.documentElement).appendChild(l);
        }
      },
    });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['watcher.js'] });
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (o) => globalThis.__quizWatcher?.start(o) || { ok: false, error: '注入失败' },
      args: [{ server, withShot, intervalMs: interval, recognizeMode, rootSel, once, answerOnly }],
    });
    if (!result?.ok) throw new Error(result?.error || '启动失败');

    setWatchBtn(true);
    $('#watchHint').textContent = once
      ? '识别一次就停：识别出本页答案后自动停止刷新，答案留在右下角浮层里。'
      : '监测中：答案浮在页面右下角，可以关掉这个弹窗。你自己点选项、翻页即可。';
  } catch (e) {
    $('#watchHint').textContent = '启动失败：' + e.message;
  } finally {
    btn.disabled = false;
  }
}

function setStatus(msg, isErr) {
  const el = $('#status');
  el.textContent = msg || '';
  el.className = 'status' + (isErr ? ' err' : '');
}

function setProgress(p) {
  $('#bar').style.width = Math.round(Math.max(0, Math.min(1, p)) * 100) + '%';
}

/** 复核徽章：多模型复核后给出「复核通过 / 改答 / 裁决 / 存疑」标记与票数。 */
function reviewBadge(q) {
  const rv = q && q.review;
  if (!rv) return '';
  const ok = rv.consensus && !rv.viaJudge;
  const label = rv.changed ? '复核改答' : rv.viaJudge ? '复核裁决' : ok ? '复核通过' : '复核存疑';
  const votes = rv.total > 1 ? ` ${rv.agree}/${rv.total}` : '';
  return ` <span class="badge ${ok ? 'ok' : 'warn'}">${label}${votes}</span>`;
}
function reviewDetail(q) {
  const rv = q && q.review;
  if (!rv || !rv.votes) return '';
  const items = rv.votes.map((v) => `${escapeHtml(v.model)}：${escapeHtml(v.answer)}${v.primary ? '（主模型）' : ''}`).join(' · ');
  const orig = rv.changed ? ` · 原答案 ${escapeHtml(rv.originalAnswer)}（${Math.round((rv.originalConfidence || 0) * 100)}%）` : '';
  const errs = (rv.errors || []).length ? ` · 失败：${escapeHtml(rv.errors.join('；'))}` : '';
  return `<div class="hint2">复核投票：${items}${orig}${errs}</div>`;
}

function renderResult(r, pageNo) {
  const html = [];
  if (r.warnings?.length) {
    html.push(`<div class="warnings">${r.warnings.map((w) => `⚠ ${escapeHtml(w)}`).join('<br>')}</div>`);
  }
  if (pageNo) html.push(`<div class="pagehead">— 第 ${pageNo} 题 —</div>`);
  const answerOnly = !!$('#answerOnly')?.checked;
  r.questions.forEach((q, i) => {
    const picked = String(q.answer || '').toUpperCase().split('');
    if (answerOnly) {
      const ans = q.type === 'blank'
        ? renderTex(q.answerText || q.answer || '—')
        : q.type === 'essay'
          ? renderTex(q.answerText || q.answer || '—').replace(/\n/g, '<br>')
          : escapeHtml(q.answer || '—') + (q.answerText ? ' · ' + renderTex(q.answerText) : '');
      html.push(`<div class="q"><div class="head"><span>第 ${i + 1} 题</span><span class="ans">答案 ${ans}</span></div>${reviewDetail(q)}</div>`);
      return;
    }
    if (q.type === 'blank') {
      html.push(`
        <div class="q">
          <div class="head"><span>第 ${i + 1} 题（填空）</span><span class="ans">答案 ${renderTex(q.answerText || q.answer || '—')}</span></div>${reviewBadge(q)}
          <div class="stem">${renderTex(q.stem)}</div>
          ${q.reasoning ? `<div class="reason">${renderTex(q.reasoning)}</div>` : ''}
          ${reviewDetail(q)}
        </div>`);
      return;
    }
    if (q.type === 'essay') {
      html.push(`
        <div class="q">
          <div class="head"><span>第 ${i + 1} 题（大题）</span><span class="ans">解答</span></div>${reviewBadge(q)}
          <div class="stem">${renderTex(q.stem)}</div>
          <div class="reason">${renderTex(q.answerText || q.answer || '—').replace(/\n/g, '<br>')}</div>
          ${reviewDetail(q)}
        </div>`);
      return;
    }
    html.push(`
      <div class="q">
        <div class="head"><span>第 ${i + 1} 题${q.multi ? '（多选）' : ''}</span><span class="ans">答案 ${escapeHtml(q.answer)}${reviewBadge(q)}</span></div>
        <div class="stem">${renderTex(q.stem)}</div>
        ${q.options.map((o) => `<div class="opt ${picked.includes(o.label) ? 'correct' : ''}"><span class="lb">${escapeHtml(o.label)}</span><span>${renderTex(o.text)}</span></div>`).join('')}
        ${q.reasoning ? `<div class="reason">${renderTex(q.reasoning)}</div>` : ''}
        ${reviewDetail(q)}
      </div>`);
  });
  $('#results').insertAdjacentHTML('beforeend', html.join(''));
}

function renderClicks(clicked) {
  const bad = clicked.filter((c) => !c.clicked);
  if (bad.length) setStatus(`${bad.length} 道题未能点选，请手动选择`, true);
  else if (clicked.length) setStatus(`已自动点选 ${clicked.length} 道题`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 等页面翻到新题。优先用「答题卡 .current 题号」判断（最可靠、变化即时），
 * 没有答题卡时回退到题目指纹 questionSignature。
 *
 * @param {number|null} targetNo 期望到达的题号；题号 === targetNo 即视为已翻页。
 * @param {number|null} beforeNo  作答前的题号；题号 !== beforeNo 即视为已翻页。
 * @param {string}      beforeSig 作答前的题目指纹（无答题卡时的兜底参照）。
 */
async function waitForNav(targetNo, beforeNo, beforeSig, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 6000);
  while (Date.now() < deadline) {
    await sleep(250);
    const no = await evalInPage(() => globalThis.__quizActions.currentQuestionNo());
    if (no != null) {
      if (targetNo != null && no === targetNo) return true; // 已到目标题
      if (beforeNo != null && no !== beforeNo) return true; // 至少变了
      continue; // 有题号但还没变，继续等
    }
    if (beforeSig) {
      const sig = await evalInPage(() => globalThis.__quizActions.questionSignature());
      if (sig && sig !== beforeSig) return true;
    }
  }
  return false;
}

/** 单页：识别 → 推理 → 点选。返回 {ok, result} */
async function solveCurrent(tab) {
  if (!(await ensureServer())) throw new Error('本地服务未启动：请点「启动服务」或双击 start-bg.bat');
  const { page, shots } = await collect(tab);
  const server = await getServer();

  // 视觉模式：截图发给服务端，由像素算法算出每个选项的坐标，再按坐标点
  if ($('#visual').checked) {
    if (!shots.length) throw new Error('视觉模式需要截图，请勾选「附带截图」并确保页面允许截图');
    const dpr = await evalInPage(() => window.devicePixelRatio || 1);
    const res = await fetch(server + '/api/visual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        screenshot: shots[0].base64,
        dpr,
        url: page && page.url,
        title: page && page.title,
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '视觉识别失败');

    let clicked = [];
    if ($('#autoClick').checked && data.questions.length) {
      clicked = [];
      for (const q of data.questions) {
        const labels = String(q.answer || '').toUpperCase().split('');
        const hits = q.options.filter((o) => labels.includes(o.label) && o.point);
        const pts = [];
        for (const h of hits) {
          try {
            await realClick({ x: Math.round(h.point.x), y: Math.round(h.point.y) });
            pts.push(h.point);
            await sleep(120);
          } catch (_) {}
        }
        clicked.push({
          index: q.index,
          clicked: pts.length > 0,
          how: 'visual-point',
          labels: hits.map((h) => h.label),
          wantLabels: labels.join(''),
          points: pts,
        });
      }
    }
    return { result: data, clicked, page };
  }

  if (!page || !page.text) throw new Error('读不到页面文本');

  // 站点配置优先（与 toggleWatch 一致）：保存过的站点在「识别并作答」时也套用「识别方式」
  let recognizeMode = $('#imageOnly').checked ? 'image' : 'auto';
  try {
    const { siteRules } = await chrome.storage.local.get('siteRules');
    const { rule } = findSiteRule(siteRules || {}, hostKey(currentUrl || (page && page.url)));
    if (rule && (rule.recognizeMode === 'image' || rule.recognizeMode === 'auto')) recognizeMode = rule.recognizeMode;
  } catch (_) {}

  const res = await fetch(server + '/api/solve-page', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: page.url,
      title: page.title,
      text: page.text,
      recognizeMode,
      images: shots,
    }),
  });
  const result = await res.json();
  if (!result.ok) throw new Error(result.error || '识别失败');

  let clicked = [];
  if ($('#autoClick').checked && result.questions.length) {
    await ensureActions();
    clicked = await evalInPage((answers) => globalThis.__quizActions.clickInPage(answers), [result.questions]);
  }
  return { result, clicked: clicked || [], page };
}

$('#go').addEventListener('click', async () => {
  if (running) return;
  running = true;
  $('#go').disabled = true;
  $('#results').innerHTML = '';
  setProgress(0.05);

  const autoAdvance = $('#autoAdvance').checked;
  const allowSubmit = $('#allowSubmit').checked;
  const useMouse = $('#useMouse').checked;
  const visual = $('#visual').checked;
  const maxPages = Math.max(1, Number($('#maxPages').value) || 60);
  const pageDelay = Math.max(300, Number($('#pageDelay').value) || 1200);
  await chrome.storage.local.set({ autoAdvance, allowSubmit, maxPages, pageDelay, useMouse, visual });

  let totalQ = 0;
  let totalClick = 0;
  let pageNo = 0;
  const t0 = Date.now();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab.id;

    while (pageNo < maxPages) {
      pageNo++;
      setStatus(autoAdvance ? `第 ${pageNo} 题：识别与推理中…` : '识别与推理中…');
      setProgress(Math.min(0.9, 0.05 + pageNo * 0.05));

      // 作答前记录「当前题号」与「题目指纹」，用于翻页判定
      const beforeNo = autoAdvance ? await evalInPage(() => globalThis.__quizActions.currentQuestionNo()) : null;
      const beforeSig = autoAdvance ? await evalInPage(() => globalThis.__quizActions.questionSignature()) : '';
      const { result, clicked } = await solveCurrent(tab);

      totalQ += result.questions.length;
      totalClick += clicked.filter((c) => c.clicked).length;
      renderResult(result, autoAdvance ? pageNo : 0);
      renderClicks(clicked);

      if (!autoAdvance) break;

      // 等页面稳定（作答可能触发 toast / 选中高亮等异步状态），再开始检测翻页
      await sleep(400);

      // 自动翻页检测：答题卡题号优先（最可靠），无答题卡时回退题目指纹
      let autoAdvanced = false;
      for (let i = 0; i < 8; i++) {
        await sleep(250);
        const no = await evalInPage(() => globalThis.__quizActions.currentQuestionNo());
        if (no != null && beforeNo != null) {
          if (no !== beforeNo) { autoAdvanced = true; break; }
        } else {
          const sig = await evalInPage(() => globalThis.__quizActions.questionSignature());
          if (sig && sig !== beforeSig) { autoAdvanced = true; break; }
        }
      }
      if (autoAdvanced) {
        setStatus(`第 ${pageNo} 题：平台已自动翻页，继续…`);
        continue;
      }

      // 手动翻页：优先「下一题」按钮，没有则点答题卡「下一题」的题号。
      // targetNo 让答题卡点击按题号定位（幂等），即使平台竞态自动翻了页也不会连跳。
      const targetNo = pageNo + 1;
      const navOpts = { allowSubmit, targetNo };
      let step = null;
      const loc = await evalInPage(
        (opts) => globalThis.__quizActions.locateNext(opts),
        [navOpts]
      );

      if (loc && loc.found && !loc.disabled && !loc.reason && loc.point && $('#useMouse').checked) {
        try {
          // MAA 的 ensure_hittable：先确认点击点没被浮层盖住，盖住就临时放行
          let cleared = false;
          if (loc.hittable === false) {
            cleared = await evalInPage(
              (pt) => {
                globalThis.__quizRestore = globalThis.__quizActions.clearOverlays(pt);
                return true;
              },
              [loc.point]
            );
            if (cleared) await sleep(120);
          }
          try {
            await realClick(loc.point);
            // 点击已派发成功即视为「已点」，绝不因「验证超时」再走 advancePage 补一刀。
            // 真实鼠标点击派发后，平台可能因异步保存而延迟数秒才翻页，下方统一用长超时验证。
            step = { clicked: true, kind: loc.kind, text: loc.text, reason: '', mouse: true };
          } finally {
            if (cleared) {
              await evalInPage(() => {
                if (typeof globalThis.__quizRestore === 'function') globalThis.__quizRestore();
                globalThis.__quizRestore = null;
              }, []);
            }
          }
        } catch (e) {
          setStatus(`真实鼠标不可用（${e.message}），改用页面事件…`);
        }
      }

      if (!step) {
        step = await evalInPage(
          (opts) => globalThis.__quizActions.advancePage(opts),
          [navOpts]
        );
      }

      if (!step || !step.clicked) {
        const why =
          step?.reason === 'not-found'
            ? '没有找到「下一题」按钮，已到最后一题'
            : step?.reason === 'only-submit'
              ? '已到最后一题（只有提交按钮，未开启自动提交）'
              : step?.reason === 'next-disabled'
                ? '「下一题」已禁用，已到最后一题'
                : `翻页未成功（${step?.reason || '未知'}）`;
        setStatus(`完成：共 ${pageNo} 题 / ${totalQ} 道题，${why}，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        break;
      }

      if (step.kind === 'submit') {
        setStatus(`完成：共 ${pageNo} 题 / ${totalQ} 道题，已点「${step.text}」提交，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        break;
      }

      setStatus(`第 ${pageNo} 题已作答，点「${step.text}」翻页…`);
      await sleep(pageDelay);
      // 长超时等待翻页完成（平台「保存→翻页」异步可能耗时数秒），期间只验证、绝不补刀
      const changed = await waitForNav(targetNo, beforeNo, beforeSig, 15000);
      if (!changed) {
        setStatus(`完成：共 ${pageNo} 题 / ${totalQ} 道题（翻页后内容未变化，已停止），用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        break;
      }
    }

    if (autoAdvance && pageNo >= maxPages) {
      setStatus(`已到上限 ${maxPages} 题，停止。共 ${totalQ} 道题，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } else if (autoAdvance) {
      // 上面分支已经写过状态，这里只在正常走完循环时补一句
      const cur = $('#status').textContent || '';
      if (!cur.startsWith('完成')) {
        setStatus(`完成：共 ${pageNo} 题 / ${totalQ} 道题，点选 ${totalClick} 个，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      }
    } else {
      setStatus(`完成：${totalQ} 道题，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
    setProgress(1);
  } catch (e) {
    setStatus('失败：' + e.message, true);
    $('#results').insertAdjacentHTML('beforeend', `<div class="q"><div class="warnings">${escapeHtml(e.message)}</div></div>`);
  } finally {
    running = false;
    $('#go').disabled = false;
    await detachDebugger().catch(() => {});
  }
});

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** 把文本里的 LaTeX 公式渲染成 HTML（KaTeX），其余部分转义。找不到 KaTeX 时退回纯转义。 */
function renderTex(text) {
  const s = String(text == null ? '' : text);
  if (typeof katex === 'undefined' || !/[\\$]/.test(s)) return escapeHtml(s);
  // $$...$$ 显示公式 / $...$ 行内公式 / \[...\] / \(...\)
  const re = /(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$|\\\[[\s\S]+?\\\]|\\\([^\\\n]+?\\\))/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    out += escapeHtml(s.slice(last, m.index));
    const raw = m[1];
    let tex = '';
    let display = false;
    if (raw.startsWith('$$')) { tex = raw.slice(2, -2); display = true; }
    else if (raw.startsWith('\\[')) { tex = raw.slice(2, -2); display = true; }
    else if (raw.startsWith('\\(')) { tex = raw.slice(2, -2); }
    else tex = raw.slice(1, -1);
    tex = tex.trim();
    try {
      out += katex.renderToString(tex, { displayMode: display, throwOnError: true, strict: 'ignore' });
    } catch (_) {
      out += escapeHtml(raw);
    }
    last = m.index + raw.length;
  }
  out += escapeHtml(s.slice(last));
  return out;
}

init();

/* ---------- 模型用量与余额 ---------- */

function fmtTok(n) {
  n = Number(n) || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(1) + 'K';
  return String(Math.round(n));
}
function fmtMoney(v, cur) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const sym = cur === 'USD' ? '$' : cur === 'CNY' ? '¥' : (cur ? cur + ' ' : '¥');
  return sym + (Math.abs(n) >= 1000 ? n.toFixed(0) : n.toFixed(2));
}

async function loadUsage(refresh) {
  const box = $('#usageBox');
  if (!box) return;
  try {
    const server = await getServer();
    const res = await fetch(server + '/api/usage' + (refresh ? '?refresh=1' : ''), { cache: 'no-store' });
    const d = await res.json();
    if (!d || !d.ok) throw new Error((d && d.error) || '读取失败');
    const u = d.usage || {};
    const t = u.totals || {};
    const today = u.today || {};
    const cur = (u.pricing && u.pricing.currency) || 'CNY';
    const b = d.balance || {};
    const provs = b.providers || [];
    const okProv = provs.find((p) => p.supported);
    if (okProv) {
      $('#uBalance').textContent = fmtMoney(okProv.total, okProv.currency);
      $('#uBalanceSub').textContent = `${okProv.label} · 赠送 ${okProv.granted} / 充值 ${okProv.toppedUp}`;
    } else if (b.manual) {
      $('#uBalance').textContent = fmtMoney(b.manual.amount, b.manual.currency);
      $('#uBalanceSub').textContent = '手填余额';
    } else if (provs.length) {
      $('#uBalance').textContent = '不可查询';
      $('#uBalanceSub').textContent = provs[0].error || '服务商未提供余额接口';
    } else {
      $('#uBalance').textContent = '—';
      $('#uBalanceSub').textContent = '';
    }
    $('#uTotal').textContent = fmtTok(t.total);
    $('#uTotalSub').textContent = `${t.requests || 0} 次请求 · 入 ${fmtTok(t.prompt)} / 出 ${fmtTok(t.completion)}`;
    $('#uToday').textContent = fmtTok(today.total);
    $('#uTodaySub').textContent = `${today.date || ''} · 入 ${fmtTok(today.prompt)} / 出 ${fmtTok(today.completion)}` + (u.priced ? ` · 花费 ${fmtMoney(today.cost, cur)}` : '');
    $('#uCost').textContent = u.priced ? fmtMoney(t.cost, cur) : '未配置单价';
    $('#uCostSub').textContent = u.priced ? '按 config.json 的 pricing 估算' : '在网页界面填写单价';
    $('#usageMini').textContent = `累计 ${fmtTok(t.total)} token`;
  } catch (e) {
    const mini = $('#usageMini');
    if (mini) mini.textContent = '读取失败：' + e.message;
  }
}
