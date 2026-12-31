'use strict';
/**
 * 极简 HTTP 服务：静态页 + /api/solve（SSE 进度）+ /api/solve-json。
 * 无第三方依赖。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { loadConfig, CONFIG_PATH } = require('./src/config');
const { LLM } = require('./src/llm');
const { run, runPageContent } = require('./src/pipeline');
const { attachBrowser, listPages, pickPage, isJunkPage, closeBrowser, diagnose } = require('./src/browser');
const { readFromShot } = require('./src/visual');
const usageStore = require('./src/usage');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const OUT_DIR = path.join(ROOT, 'out');
const MAX_BODY = 40 * 1024 * 1024; // 图片 base64 可能很大

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大（上限 40MB）'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * 监测模式的「单次识别」结果缓存。
 *
 * 监测模式下扩展每隔一两秒就会来问一次「这一页我识别过没有」，
 * 但模型一次要 5~10 秒、还花钱，所以：
 *   - 用「页面文本 + 截图哈希」做 key，同一页只调一次模型；
 *   - 缓存 30 分钟，最多存 200 条（LRU 淘汰）。
 * 这样用户来回翻页也不会重复推理。
 */
const WATCH_CACHE = new Map();
const WATCH_TTL = 30 * 60 * 1000;
const WATCH_MAX = 200;

/**
 * 单张截图的识别结果缓存（长页用）。
 *
 * 长页会切成 N 屏，用户每次往下滚一点、或某题旁边的动画变了，整页指纹就变；
 * 以前 N 屏要全部重新识图。这里按「图片内容 + 视觉模型」缓存每一屏的转录结果，
 * 再次识别同一长页时只有真正变了的那一屏才会调模型。30 分钟过期，最多 120 条。
 */
const SHOT_CACHE = new Map();
const SHOT_CACHE_TTL = 30 * 60 * 1000;
const SHOT_CACHE_MAX = 120;

function shotCacheGet(key) {
  const hit = SHOT_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SHOT_CACHE_TTL) { SHOT_CACHE.delete(key); return null; }
  SHOT_CACHE.delete(key);
  SHOT_CACHE.set(key, hit);
  return hit.value;
}

function shotCacheSet(key, value) {
  SHOT_CACHE.set(key, { at: Date.now(), value });
  while (SHOT_CACHE.size > SHOT_CACHE_MAX) SHOT_CACHE.delete(SHOT_CACHE.keys().next().value);
}

const shotCache = {
  get: shotCacheGet,
  set: shotCacheSet,
};

function watchKey({ text, shotHash, url, mode }) {
  const h = require('crypto')
    .createHash('sha1')
    // 整段文本都参与 key：以前只取前 4000 字，题目排得靠后时，换了题也会命中旧缓存。
    .update(String(mode || 'auto') + '|' + String(url || '') + '|' + String(shotHash || '') + '|' + require('crypto').createHash('sha1').update(String(text || '')).digest('hex'))
    .digest('hex');
  return h;
}

function watchGet(key) {
  const hit = WATCH_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > WATCH_TTL) {
    WATCH_CACHE.delete(key);
    return null;
  }
  // 命中后移到队尾（LRU）
  WATCH_CACHE.delete(key);
  WATCH_CACHE.set(key, hit);
  return hit;
}

function watchSet(key, value) {
  WATCH_CACHE.set(key, { at: Date.now(), value });
  while (WATCH_CACHE.size > WATCH_MAX) {
    const oldest = WATCH_CACHE.keys().next().value;
    WATCH_CACHE.delete(oldest);
  }
}

/**
 * 监测模式的请求日志（排查「一会失败一会在识别」用）。
 *
 * 之前 /api/watch 一条日志都没有，出了问题只能靠猜。每来一次请求就记一行：
 * 时间、识别方式、文本长度、是否缓存命中、是否成功、耗时、题目数、错误，
 * 以及扩展传来的「指纹为什么变了」的差异片段（changeHint）。
 * 写到 out/watch.log，超过 2MB 轮转到 watch.old.log。
 */
const WATCH_LOG = path.join(OUT_DIR, 'watch.log');
const WATCH_LOG_MAX = 2 * 1024 * 1024;

function watchLog(fields) {
  try {
    const line = JSON.stringify({ t: new Date().toISOString(), ...fields }) + '\n';
    try {
      if (fs.statSync(WATCH_LOG).size > WATCH_LOG_MAX) fs.renameSync(WATCH_LOG, path.join(OUT_DIR, 'watch.old.log'));
    } catch (_) {}
    fs.appendFileSync(WATCH_LOG, line, 'utf8');
    // 同时打到标准输出，重定向的 server-run.log 也能看到
    console.log('[watch] ' + line.trim());
  } catch (_) {}
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = decodeURIComponent(rel);

  // /shots/xxx.png → out/xxx.png；其余 → public/
  let base = PUBLIC_DIR;
  let sub = rel;
  if (rel.startsWith('/shots/')) {
    base = OUT_DIR;
    sub = '/' + rel.slice('/shots/'.length);
  }

  const file = path.resolve(base, '.' + sub);
  if (!file.startsWith(path.resolve(base) + path.sep)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}

function buildPayload(body, cfg) {
  const overrides = {};
  if (typeof body.autoClick === 'boolean') overrides.autoClick = body.autoClick;
  if (typeof body.autoSubmit === 'boolean') overrides.autoSubmit = body.autoSubmit;
  if (typeof body.headless === 'boolean') overrides.headless = body.headless;
  if (typeof body.waitAfterLoadMs === 'number') overrides.waitAfterLoadMs = body.waitAfterLoadMs;
  if (typeof body.autoAdvance === 'boolean') overrides.autoAdvance = body.autoAdvance;
  if (typeof body.maxPages === 'number') overrides.maxPages = body.maxPages;
  if (typeof body.pageDelayMs === 'number') overrides.pageDelayMs = body.pageDelayMs;
  if (typeof body.clickMode === 'string' && /^(dom|visual)$/i.test(body.clickMode)) {
    overrides.clickMode = body.clickMode.toLowerCase();
  }
  if (typeof body.recognizeMode === 'string' && /^(auto|image)$/i.test(body.recognizeMode)) {
    overrides.recognizeMode = body.recognizeMode.toLowerCase();
  }
  if (typeof body.watchIntervalMs === 'number') overrides.watchIntervalMs = body.watchIntervalMs;
  if (typeof body.maxWatchMs === 'number') overrides.maxWatchMs = body.maxWatchMs;
  if (typeof body.watchOnce === 'boolean') overrides.watchOnce = body.watchOnce;

  const images = Array.isArray(body.images)
    ? body.images
        .filter((x) => x && x.base64)
        .map((x) => ({
          base64: String(x.base64).replace(/^data:[^;]+;base64,/, ''),
          mime: x.mime || 'image/png',
          name: x.name || '',
        }))
    : [];

  let url = body.url ? String(body.url).trim() : '';
  if (url) {
    // 只允许 http/https/file，避免把奇怪协议交给浏览器
    if (!/^(https?|file):\/\//i.test(url)) {
      throw new Error('网址必须以 http:// 或 https:// 开头');
    }
  }

  // 附加到已开启调试端口的浏览器
  let attach = body.attach ? String(body.attach).trim() : '';
  if (attach === true || attach === 'true') attach = cfg.attachURL || 'http://127.0.0.1:9222';
  if (attach && !/^https?:\/\//i.test(attach)) attach = 'http://' + attach;

  const pageMatch = body.pageMatch ? String(body.pageMatch) : '';

  return { url, images, overrides, cfg, attach, pageMatch, watch: body.watch === true };
}

function createServer({ config } = {}) {
  const cfg = config || loadConfig();

  return http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && u.pathname === '/api/config') {
      return sendJSON(res, 200, {
        model: cfg.solver?.model || cfg.model,
        visionModel: cfg.vision?.model || cfg.visionModel || cfg.model,
        baseURL: cfg.baseURL,
        hasKey: !!(cfg.apiKey || cfg.solver?.apiKey || cfg.vision?.apiKey),
        hasVisionKey: !!(cfg.vision?.apiKey || cfg.apiKey),
        autoClick: cfg.autoClick,
        autoSubmit: cfg.autoSubmit,
        autoAdvance: cfg.autoAdvance,
        maxPages: cfg.maxPages,
        pageDelayMs: cfg.pageDelayMs,
        clickMode: cfg.clickMode,
        recognizeMode: cfg.recognizeMode,
        viewportWidth: cfg.viewportWidth,
        viewportHeight: cfg.viewportHeight,
        headless: cfg.headless,
        browserChannel: cfg.browserChannel,
        attachURL: cfg.attachURL,
        watchIntervalMs: cfg.watchIntervalMs,
        watchOnce: !!cfg.watchOnce,
        essayPrompt: cfg.essayPrompt || '',
        pricing: cfg.pricing || null,
        balance: usageStore.normalizeManual(cfg.balance),
      });
    }

    // 运行时更新模型服务配置（apikey / baseURL / model），写回 config.json 持久化。
    // 扩展 popup 里「API 配置」区块调用；密钥不回传给前端，这里只收不吐。
    if (req.method === 'POST' && u.pathname === '/api/config') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return sendJSON(res, 400, { ok: false, error: '请求解析失败: ' + e.message });
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');

      const baseURL = typeof body.baseURL === 'string' ? body.baseURL.trim().replace(/\/+$/, '') : '';
      const model = typeof body.model === 'string' ? body.model.trim() : '';
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const essayPrompt = typeof body.essayPrompt === 'string' ? body.essayPrompt : null;

      // 运行时生效：直接改内存里的 cfg，后续每次 new LLM(cfg) 都读到新值
      if (baseURL) cfg.baseURL = baseURL;
      if (model) cfg.model = model;
      if (essayPrompt !== null) cfg.essayPrompt = essayPrompt;
      if (apiKey) {
        cfg.apiKey = apiKey;
        // 用户主动填了 key = 切换/自配服务商，走统一模式：识图与解题都用这一个 key，
        // 清除之前可能残留的独立 vision/solver 覆盖。只改 baseURL/model 不填 key 时不清，
        // 避免误清掉同济那套「Qwen 识图 + DeepSeek 解题」的分离配置。
        cfg.solver = null;
        cfg.vision = null;
      }

      // 持久化：只覆盖用户填过的字段；密钥留空则保留原值（避免把解析后的明文写回磁盘）
      let fileCfg = {};
      if (fs.existsSync(CONFIG_PATH)) {
        try { fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (_) {}
      }
      if (baseURL) fileCfg.baseURL = baseURL;
      if (model) fileCfg.model = model;
      if (essayPrompt !== null) fileCfg.essayPrompt = essayPrompt;
      if (apiKey) {
        fileCfg.apiKey = apiKey;
        delete fileCfg.solver;
        delete fileCfg.vision;
      }
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(fileCfg, null, 2) + '\n');

      return sendJSON(res, 200, { ok: true, baseURL: cfg.baseURL, model: cfg.model, hasKey: !!cfg.apiKey });
    }

    /**
     * 返回**磁盘上**扩展的版本，供扩展自己比对。
     *
     * 为什么需要这个接口：扩展里能拿到的两个版本号
     * （chrome.runtime.getManifest().version 和 background.js 里写死的 BUILD_VERSION）
     * 都来自浏览器**已加载**的那份副本，永远相等，检测不出「磁盘上的文件更新了、
     * 但浏览器没重新加载」——而这正是最容易踩的坑。
     * 只有本机服务能读到磁盘上的真实版本，所以由它来当裁判。
     */
    if (req.method === 'GET' && u.pathname === '/api/ext-version') {
      let disk = '';
      let build = '';
      let error = '';
      try {
        const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
        disk = mf.version || '';
      } catch (e) {
        error = '读不到扩展 manifest：' + e.message;
      }
      try {
        const bgSrc = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
        const m = bgSrc.match(/const BUILD_VERSION = '([^']+)'/);
        build = m ? m[1] : '';
      } catch (_) {}
      return sendJSON(res, 200, { ok: !error, disk, build, error });
    }

    /**
     * Token 用量 + 模型余额。
     * GET  /api/usage            → { ok, usage:{totals,today,byModel,byKind,byDay,recent,priced}, balance:{manual,providers,updatedAt} }
     * GET  /api/usage?balance=0  → 只返回 token 统计，不查余额（快）
     * GET  /api/usage?refresh=1  → 强制重新查余额（否则 60 秒内用缓存）
     * POST /api/usage/reset      → 清零累计用量
     * POST /api/usage/config     → 保存 pricing / balance（手填余额）到 config.json
     */
    if (req.method === 'GET' && u.pathname === '/api/usage') {
      const usage = usageStore.getUsage(cfg.pricing);
      if (u.searchParams.get('balance') === '0') {
        return sendJSON(res, 200, { ok: true, usage, balance: null });
      }
      let balance = null;
      try {
        balance = await usageStore.getBalance(cfg, { refresh: u.searchParams.get('refresh') === '1' });
      } catch (e) {
        balance = { ok: false, error: e.message, providers: [], manual: usageStore.normalizeManual(cfg.balance) };
      }
      return sendJSON(res, 200, { ok: true, usage, balance });
    }

    if (req.method === 'POST' && u.pathname === '/api/usage/reset') {
      const usage = usageStore.resetUsage();
      return sendJSON(res, 200, { ok: true, usage });
    }

    if (req.method === 'POST' && u.pathname === '/api/usage/config') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return sendJSON(res, 400, { ok: false, error: '请求解析失败: ' + e.message });
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');

      let fileCfg = {};
      if (fs.existsSync(CONFIG_PATH)) {
        try { fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (_) {}
      }
      if (body.pricing !== undefined) {
        cfg.pricing = body.pricing && typeof body.pricing === 'object' ? body.pricing : null;
        if (cfg.pricing) fileCfg.pricing = cfg.pricing; else delete fileCfg.pricing;
      }
      if (body.balance !== undefined) {
        cfg.balance = body.balance && typeof body.balance === 'object' ? body.balance : (typeof body.balance === 'number' ? body.balance : null);
        if (cfg.balance != null) fileCfg.balance = cfg.balance; else delete fileCfg.balance;
      }
      try {
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(fileCfg, null, 2) + '\n');
      } catch (e) {
        return sendJSON(res, 500, { ok: false, error: '写 config.json 失败: ' + e.message });
      }
      return sendJSON(res, 200, { ok: true, pricing: cfg.pricing || null, balance: usageStore.normalizeManual(cfg.balance) });
    }

    // 列出已打开浏览器里的标签页，供界面选择
    if (req.method === 'GET' && u.pathname === '/api/tabs') {
      const target = u.searchParams.get('endpoint') || cfg.attachURL;
      let handle;
      try {
        handle = await attachBrowser(cfg, target);
        // 注意：这里用 context.pages() 而不是 listPages()，
        // 因为要把「浏览器自带页」也列出来（并标成 junk），
        // 否则用户会困惑「我明明开着标签页，为什么列表是空的」——
        // Edge 的新标签页地址是 https://ntp.msn.cn/edge/ntp?...，最容易被误解。
        const pages = handle.context.pages();
        const tabs = [];
        for (const p of pages) {
          let url = '';
          let title = '';
          try { url = p.url(); } catch (_) {}
          try { title = await p.title(); } catch (_) {}
          tabs.push({ url, title, junk: isJunkPage(url) });
        }
        const picked = pickPage(handle, { match: u.searchParams.get('match') || '' });
        return sendJSON(res, 200, {
          ok: true,
          endpoint: target,
          tabs,
          picked: picked.page ? picked.page.url() : '',
          reason: picked.reason,
        });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message, endpoint: target, tabs: [] });
      } finally {
        await closeBrowser(handle);
      }
    }

    // 诊断某个标签页：列出可点的「下一题/提交」按钮、canvas、iframe
    if (req.method === 'GET' && u.pathname === '/api/diagnose') {
      const target = u.searchParams.get('endpoint') || cfg.attachURL;
      const match = u.searchParams.get('match') || '';
      let handle;
      try {
        handle = await attachBrowser(cfg, target);
        const picked = pickPage(handle, { match });
        const page = picked.page;
        if (!page) {
          const why = picked.reason === 'match-miss'
            ? `没有网址包含「${match}」的标签页`
            : '浏览器里没有可诊断的页面（只剩自带的新标签页/空白页）';
          return sendJSON(res, 200, { ok: false, error: why, endpoint: target });
        }
        const info = await diagnose(page);
        return sendJSON(res, 200, { ok: true, endpoint: target, url: page.url(), info });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message, endpoint: target });
      } finally {
        await closeBrowser(handle);
      }
    }

    // 浏览器扩展提交当前标签页内容（文本 + 可见区截图）
    // 监测模式：扩展每次页面变化就来问一次，服务端只负责识别+推理，不点任何东西。
    // 同一页（文本+截图哈希相同）只调一次模型，结果缓存 30 分钟。
    if (req.method === 'POST' && u.pathname === '/api/watch') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return sendJSON(res, 400, { ok: false, error: '请求解析失败: ' + e.message });
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');

      const llm = new LLM(cfg);
      if (!llm.enabled) {
        return sendJSON(res, 200, { ok: false, error: '未配置模型密钥，请编辑 config.json 填写 apiKey。' });
      }

      const text = String(body.text || '');
      const shotHash = String(body.shotHash || '');
      const recognizeMode = /^(auto|image)$/i.test(String(body.recognizeMode || ''))
        ? String(body.recognizeMode).toLowerCase()
        : String(cfg.recognizeMode || 'auto').toLowerCase();
      const key = watchKey({ text, shotHash, url: body.url, mode: recognizeMode });
      const t0 = Date.now();
      const baseLog = {
        url: String(body.url || '').slice(0, 160),
        mode: recognizeMode,
        textLen: text.length,
        shotHash: shotHash.slice(0, 16),
        hasShot: Array.isArray(body.images) && body.images.length > 0,
        hint: String(body.changeHint || '').slice(0, 240),
      };

      const cached = watchGet(key);
      if (cached) {
        watchLog({ ...baseLog, cached: true, ok: true, ms: Date.now() - t0, q: (cached.value.questions || []).length });
        return sendJSON(res, 200, { ...cached.value, cached: true });
      }

      try {
        const images = Array.isArray(body.images) ? body.images : [];
        const shots = images
          .filter((i) => i && i.base64)
          .map((i) => ({ base64: String(i.base64).replace(/^data:[^;]+;base64,/, ''), mime: i.mime || 'image/png' }));

        // 扩展可以指定识别方式：'image' = 只认截图（等同图片模式）
        const watchCfg = { ...cfg, recognizeMode };

        const result = await runPageContent({
          url: String(body.url || ''),
          title: String(body.title || ''),
          text,
          images: shots,
          cfg: watchCfg,
          llm,
          shotCache,
        });

        // 监测模式只要「题目 + 答案」，不需要截图路径之类的调试信息
        const slim = {
          ok: result.ok,
          questions: (result.questions || []).map((q) => ({
            stem: q.stem,
            multi: !!q.multi,
            options: (q.options || []).map((o) => ({ label: o.label, text: o.text })),
            answer: q.answer,
            answerText: q.answerText || '',
            reasoning: q.reasoning || '',
            confidence: q.confidence,
            review: q.review || null,
          })),
          warnings: result.warnings || [],
          error: result.error || '',
          elapsedMs: result.elapsedMs,
          usage: llm._delta(),
        };
        if (slim.ok) watchSet(key, slim);
        watchLog({
          ...baseLog,
          cached: false,
          ok: !!slim.ok,
          ms: Date.now() - t0,
          q: slim.questions.length,
          error: String(slim.error || '').slice(0, 300),
          warnings: (slim.warnings || []).slice(0, 4),
        });
        return sendJSON(res, 200, slim);
      } catch (e) {
        watchLog({ ...baseLog, cached: false, ok: false, ms: Date.now() - t0, q: 0, error: String(e.message || e).slice(0, 300) });
        return sendJSON(res, 200, { ok: false, error: e.message, questions: [] });
      }
    }

    if (req.method === 'POST' && u.pathname === '/api/solve-page') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return sendJSON(res, 400, { ok: false, error: '请求解析失败: ' + e.message });
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      const llm = new LLM(cfg);
      // 扩展可以指定识别方式：'image' = 只认截图（等同图片模式）
      const pageCfg = /^(auto|image)$/i.test(String(body.recognizeMode || ''))
        ? { ...cfg, recognizeMode: String(body.recognizeMode).toLowerCase() }
        : cfg;
      const result = await runPageContent({
        url: String(body.url || ''),
        title: String(body.title || ''),
        text: String(body.text || ''),
        images: Array.isArray(body.images) ? body.images : [],
        cfg: pageCfg,
        llm,
      });
      result.usage = llm._delta();
      return sendJSON(res, 200, result);
    }

    // 视觉模式：扩展把截图发过来，服务端算坐标 → 返回每题的点击点
    if (req.method === 'POST' && u.pathname === '/api/visual') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return sendJSON(res, 400, { ok: false, error: '请求解析失败: ' + e.message });
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');

      if (!body.screenshot) {
        return sendJSON(res, 400, { ok: false, error: '缺少截图（screenshot 字段，base64）' });
      }
      const llm = new LLM(cfg);
      if (!llm.hasVision) {
        return sendJSON(res, 400, { ok: false, error: '当前模型不支持图片输入，视觉模式需要配置 vision 模型' });
      }

      try {
        const shot = {
          base64: String(body.screenshot).replace(/^data:[^;]+;base64,/, ''),
          mime: 'image/png',
          dpr: Number(body.dpr) || 1,
          imgWidth: Number(body.imgWidth) || 0,
          imgHeight: Number(body.imgHeight) || 0,
          cssWidth: Number(body.cssWidth) || Number(body.imgWidth) || 0,
          cssHeight: Number(body.cssHeight) || Number(body.imgHeight) || 0,
        };

        const read = await readFromShot(shot, llm, {});
        const solved = await llm.solveQuestions(
          read.questions.map((q) => ({
            stem: q.stem,
            multi: q.multi,
            options: q.options.map((o) => ({ label: o.label, text: o.text })),
          })),
          { onEvent: (e) => { if (e.stage === 'warn') console.warn('[复核]', e.message); } }
        );

        // 把坐标合回推理结果
        const out = solved.map((s, i) => {
          const src = read.questions[i];
          return {
            ...s,
            options: s.options.map((o) => {
              const hit = src && src.options.find((x) => x.label === o.label);
              return { ...o, point: hit ? hit.point : null };
            }),
          };
        });

        return sendJSON(res, 200, {
          ok: true,
          mode: 'visual',
          questions: out,
          nav: read.nav,
          usage: llm._delta(),
          pixels: read.pixels
            ? { circles: read.pixels.circles.length, groups: read.pixels.groups.length, buttons: read.pixels.buttons.length }
            : null,
        });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message });
      }
    }

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      return res.writeHead(204).end();
    }

    if (req.method === 'POST' && (u.pathname === '/api/solve' || u.pathname === '/api/solve-json')) {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return sendJSON(res, 400, { ok: false, error: '请求解析失败: ' + e.message });
      }
      let payload;
      try {
        payload = buildPayload(body, cfg);
      } catch (e) {
        return sendJSON(res, 400, { ok: false, error: e.message });
      }
      const llm = new LLM(cfg);

      if (u.pathname === '/api/solve-json') {
        const result = await run({ ...payload, llm });
        result.usage = llm._delta();
        return sendJSON(res, 200, result);
      }

      // SSE 进度流
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const send = (obj) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
      };
      send({ stage: 'start', message: '开始', progress: 0 });
      const heartbeat = setInterval(() => send({ stage: 'ping' }), 15000);
      try {
        // 监测模式：连接断开就停止（不点页面，只推答案）
        const abort = new AbortController();
        res.on('close', () => abort.abort());
        const result = await run({
          ...payload,
          llm,
          signal: abort.signal,
          onEvent: (e) => send({ type: 'progress', ...e }),
        });
        result.usage = llm._delta();
        send({ type: 'result', result });
      } catch (e) {
        send({ type: 'result', result: { ok: false, error: e.message, questions: [] } });
      } finally {
        clearInterval(heartbeat);
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && u.pathname === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'GET') return serveStatic(req, res, u.pathname);
    res.writeHead(405).end('Method Not Allowed');
  });
}

if (require.main === module) {
  const cfg = loadConfig();
  const server = createServer({ config: cfg });
  // 浏览器扩展每 2~3 秒就用同一条 keep-alive 连接来问一次。
  // Node 默认 keepAliveTimeout 只有 5 秒：服务端刚关掉空闲连接时，
  // Chrome 恰好复用这条连接发请求，就会报 "Failed to fetch"（监测面板显示连不上）。
  // 把空闲连接留久一点，远大于扩展的轮询间隔，就避开了这个竞态。
  server.keepAliveTimeout = 120000;
  server.headersTimeout = 125000;

  server.listen(cfg.port, '127.0.0.1', () => {
    // 写 PID 文件，供 stop.bat / 原生宿主结束进程
    try {
      fs.writeFileSync(path.join(ROOT, 'server.pid'), String(process.pid));
    } catch (_) {}
    console.log(`\n  QuizSolver 已启动： http://127.0.0.1:${cfg.port}\n`);
    console.log(`  模型：${cfg.model}${cfg.visionModel ? ' / 视觉：' + cfg.visionModel : ''}`);
    console.log(`  接口：${cfg.baseURL}`);
    console.log(`  密钥：${cfg.apiKey ? '已配置' : '未配置（请在 config.json 填写 apiKey）'}`);
    console.log(`  附加模式：${cfg.attachURL}（浏览器需带 --remote-debugging-port 启动）\n`);
  });

  // 退出时清理 PID 文件
  const cleanup = () => {
    try { fs.unlinkSync(path.join(ROOT, 'server.pid')); } catch (_) {}
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

module.exports = { createServer };
