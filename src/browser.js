'use strict';
/**
 * 浏览器自动化：打开网址 → 等渲染 → 截图（长页自动分段）→ 提取文本 → 回填答案。
 * 用 playwright-core 驱动本机已安装的 Chrome/Edge（无需下载 Chromium）。
 * 也支持「附加到已开启调试端口的浏览器」，直接操作你正在用的标签页。
 */
const fs = require('fs');
const path = require('path');
const { decodePNG } = require('./image');
const ACTIONS = require('../extension/page-actions');
const { clickInPage, pageSignature, findNext, findSubmit, advancePage, diagnosePage } = ACTIONS;

function pickChannel(cfg) {
  const ch = String(cfg.browserChannel || '').trim();
  return ch || undefined;
}

async function launchBrowser(cfg) {
  let chromium;
  try {
    ({ chromium } = require('playwright-core'));
  } catch (e) {
    throw new Error('缺少依赖 playwright-core，请先在项目目录执行：npm install');
  }

  const common = {
    headless: cfg.headless !== false,
    channel: pickChannel(cfg),
    slowMo: cfg.slowMo || 0,
    args: ['--no-sandbox', '--disable-crash-reporter', '--disable-breakpad', '--disable-dev-shm-usage'],
  };

  if (cfg.userDataDir) {
    const dir = path.resolve(cfg.userDataDir);
    fs.mkdirSync(dir, { recursive: true });
    const ctx = await chromium.launchPersistentContext(dir, { ...common, viewport: { width: 1280, height: 900 } });
    return { browser: ctx, context: ctx, persistent: true };
  }

  const browser = await chromium.launch(common);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 2, // 2x 截图，文字更清晰，利于识图
    locale: 'zh-CN',
  });
  return { browser, context, persistent: false };
}

/**
 * 附加到已经开着调试端口的浏览器（Chrome / Edge 均可）。
 * 前提：该浏览器是以 --remote-debugging-port=9222 启动的。
 * 注意：playwright 的 browser.close() 在 CDP 附加模式下只断开连接，不会关闭浏览器。
 */
async function attachBrowser(cfg, endpoint) {
  let chromium;
  try {
    ({ chromium } = require('playwright-core'));
  } catch (e) {
    throw new Error('缺少依赖 playwright-core，请先在项目目录执行：npm install');
  }
  const url = endpoint || cfg.attachURL || 'http://127.0.0.1:9222';
  let browser;
  try {
    browser = await chromium.connectOverCDP(url, { timeout: 8000 });
  } catch (e) {
    throw new Error(
      `连不上浏览器的调试端口 ${url}（${e.message.split('\n')[0]}）。\n` +
        '请先这样启动浏览器（会沿用你原来的登录态）：\n' +
        '  chrome.exe --remote-debugging-port=9222 --user-data-dir="D:\\chrome-profile-quiz"\n' +
        '或直接用 npm run open-browser 一键启动。'
    );
  }
  const context = browser.contexts()[0] || (await browser.newContext());
  return { browser, context, persistent: false, attached: true, endpoint: url };
}

/**
 * 这些地址不是「用户想读的页面」：浏览器自己的界面、扩展页、空白页。
 * Edge 会把新标签页伪装成 https://ntp.msn.cn/edge/ntp?...（不是 edge://newtab），
 * 所以只看协议前缀会把它当成正常网页——这是 Edge 上「识别不到题目」的最常见原因。
 */
const JUNK_URL = [
  /^(chrome|edge|devtools|about|view-source|chrome-extension|extension):/i,
  /^https?:\/\/(ntp|newtab)\.msn\.(cn|com)\//i,
  /^https?:\/\/ntp\.msn\./i,
  /^https?:\/\/www\.bing\.com\/?(\?|$)/i,
  /^https?:\/\/www\.google\.com\/(webhp|_\/chrome\/newtabpage)/i,
  /^https?:\/\/microsoftedge\.microsoft\.com\//i,
  /^data:text\/html/i,
];

/** 这个页面是不是「浏览器自己的界面 / 空白页」，而不是用户的题目页 */
function isJunkPage(url) {
  const s = String(url || '');
  if (!s) return true;
  return JUNK_URL.some((re) => re.test(s));
}

/**
 * 从已附加的浏览器里挑出「用户想读的那个页面」。
 *
 * 规则（按优先级）：
 *   1. 给了 match：网址包含 match 的页面（Edge 新标签页除外）
 *   2. 没给 match：最后一个「正常网页」（file: / http: / https:，且不是浏览器自带页）
 *
 * 为什么默认取最后一个而不是第一个：浏览器的第一个标签页经常是启动时的新标签页，
 * 用户后来打开的题目页总在更后面。实测 Edge 上 pages[0] 就是 ntp.msn.cn 新闻页。
 *
 * @returns {{page: object|null, reason: string, candidates: Array<{url,title,junk}>}}
 */
function pickPage(handle, { match = '', preferLast = true } = {}) {
  const all = handle.context.pages();
  const candidates = all.map((p) => {
    let url = '';
    try { url = p.url(); } catch (_) {}
    return { page: p, url, junk: isJunkPage(url) };
  });
  const usable = candidates.filter((c) => !c.junk);

  if (!usable.length) {
    return { page: null, reason: 'all-junk', candidates };
  }

  if (match) {
    const hit = usable.find((c) => c.url.includes(match));
    if (hit) return { page: hit.page, reason: 'match', candidates };
    // 给了 match 却匹配不上时，不要静默拿第一个页面——那会拍到完全无关的内容。
    return { page: null, reason: 'match-miss', candidates };
  }

  const target = preferLast ? usable[usable.length - 1] : usable[0];
  return { page: target.page, reason: preferLast ? 'last' : 'first', candidates };
}

/** 列出已附加浏览器里的所有页面（供挑选） */
function listPages(handle) {
  return handle.context.pages().filter((p) => {
    let u = '';
    try { u = p.url(); } catch (_) {}
    return !isJunkPage(u);
  });
}

async function closeBrowser(handle) {
  if (!handle) return;
  try {
    if (handle.persistent) await handle.context.close();
    else await handle.browser.close();
  } catch (_) {}
}

/** 滚动一遍，触发懒加载 / 虚拟列表渲染 */
async function autoScroll(page, { steps = 12, delay = 120 } = {}) {
  await page.evaluate(
    async ({ steps, delay }) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const total = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
      const step = Math.max(1, Math.ceil(total / steps));
      for (let y = 0; y < total; y += step) {
        window.scrollTo(0, y);
        await sleep(delay);
      }
      window.scrollTo(0, 0);
      await sleep(delay);
    },
    { steps, delay }
  );
}

/**
 * 截图：整页；过高则按视口分段，返回 [{buffer, base64, mime}]
 *
 * 为什么不用 page.screenshot()：附加到「已打开的浏览器」（connectOverCDP）时，
 * Playwright 的截图会去调整视口尺寸，在用户正在使用的窗口上这一步会一直等下去
 * （实测 fullPage / clip 都卡满超时，只有 CDP 的 Page.captureScreenshot 能 2 秒返回）。
 * 所以这里一律走 CDP，并且在 CDP 不可用时才退回 page.screenshot。
 *
 * 又因为 CDP 只能拍可见区（captureBeyondViewport 在附加模式下会卡死），
 * 长页改为「滚动分段拍」——每段有 80px 重叠，拼起来就是整页。
 */
async function captureScreenshots(page, cfg) {
  const maxHeight = cfg.maxScreenshotHeight || 6000;
  const dims = await page.evaluate(() => ({
    h: Math.max(document.body.scrollHeight, document.documentElement.scrollHeight),
    vh: window.innerHeight,
  }));

  const shots = [];
  const push = (buf) => shots.push({ buffer: buf, base64: buf.toString('base64'), mime: 'image/png' });

  const vh = dims.vh || 900;
  const height = Math.min(dims.h || vh, maxHeight);

  // 一屏装得下：单张
  if (height <= vh + 40) {
    push(await grabPng(page));
    return shots;
  }

  // 长页：滚动分段
  const overlap = 80;
  const step = Math.max(200, vh - overlap);
  let y = 0;
  let guard = 0;
  while (y < height && guard < 40) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(180);
    push(await grabPng(page));
    if (y + vh >= height) break;
    y += step;
    guard++;
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  return shots;
}

/**
 * 截一张 PNG（可见区），优先走 CDP —— 见 captureScreenshots 的说明。
 *
 * 参数踩过的坑（都在「附加到已打开的浏览器」下实测）：
 *   - fromSurface:true   画面完整（canvas 内容也在），但标签页不在最前时会一直挂住，
 *                        必须配合 Page.bringToFront（而 bringToFront 会把用户的窗口
 *                        抢到前台，很打扰）
 *   - fromSurface:false  不需要前台、200ms 返回，**但会丢掉合成层的内容**：
 *                        canvas / video / WebGL 拍出来是透明的，实测 canvas 页面
 *                        有 30% 像素 alpha=0，等于一张空白图
 *   - captureBeyondViewport:true 直接卡死，不要用
 *
 * 所以策略是「先要好画面，拿不到才退让」：
 *   1) fromSurface:true，短超时（2s）。自建浏览器 / 前台标签页走这条，画质最好。
 *   2) 超时或画面是透明的 → Page.bringToFront 再 fromSurface:true，并记住
 *      「这个页面需要先抢前台」，后续截图直接走这条，省掉 2s 等待。
 *   3) 还不行才用 fromSurface:false（可能丢 canvas，但至少不阻塞流程）。
 */
const NEEDS_FRONT = new WeakMap();

/** 统计 PNG 里全透明像素的占比：canvas 被 fromSurface:false 丢掉时这个值会很高 */
function transparentRatio(buf) {
  try {
    const img = decodePNG(buf);
    const n = img.width * img.height;
    if (!n) return 0;
    let t = 0;
    for (let i = 0; i < n; i++) if (img.data[i * 4 + 3] < 16) t++;
    return t / n;
  } catch (_) {
    return 0;
  }
}

async function grabPng(page) {
  const ctx = page.context && page.context();
  if (!ctx || typeof ctx.newCDPSession !== 'function') {
    return await page.screenshot({ type: 'png', timeout: 15000 });
  }

  let session = null;
  const shoot = (fromSurface, timeoutMs) =>
    Promise.race([
      session.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
        fromSurface,
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('cdp-shot-timeout')), timeoutMs)),
    ]).then((r) => Buffer.from(r.data, 'base64'));

  try {
    session = await ctx.newCDPSession(page);

    // 1) 直接拍：自建浏览器、以及标签页本来就在前台时，这条最快且画面完整
    if (!NEEDS_FRONT.get(page)) {
      try {
        const buf = await shoot(true, 2000);
        if (transparentRatio(buf) <= 0.05) return buf;
      } catch (_) {}
    }

    // 2) 抢到前台再拍（会打扰用户，但这是唯一能拿到 canvas 画面的办法）
    try {
      await Promise.race([
        session.send('Page.bringToFront'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('front-timeout')), 4000)),
      ]);
      const buf = await shoot(true, 8000);
      if (transparentRatio(buf) <= 0.05) {
        NEEDS_FRONT.set(page, true);
        return buf;
      }
    } catch (_) {}

    // 3) 退让：不抢前台，但 canvas 内容可能缺失
    try {
      return await shoot(false, 8000);
    } catch (_) {}
  } catch (_) {
    // 最后退回 playwright（自建浏览器时走这里没问题）
  } finally {
    if (session) {
      try {
        await session.detach();
      } catch (_) {}
    }
  }

  return await page.screenshot({ type: 'png', timeout: 15000 });
}

/**
 * 抽取页面可见文本（去掉脚本样式，压缩空白）。
 *
 * 关键：考试站（超星、学习通、各类在线考试系统）普遍把题目放在 iframe 里，
 * 而且很多是**跨域** iframe（contentDocument 为 null，页面内脚本读不到）。
 * Playwright 能进入任意 frame，所以这里逐个 frame 取文本，跨域也能拿到。
 * 只读顶层会得到侧边栏和倒计时，这正是「经常识别不到题目」的原因。
 */
async function extractPageText(page, limit = 15000) {
  const reader = () => {
    const bad = 'script,style,noscript,svg,iframe,canvas';
    const body = document.body || document.documentElement;
    if (!body) return '';
    const clone = body.cloneNode(true);
    const doc = clone.ownerDocument;
    // MathJax/KaTeX 公式还原成 $tex$（渲染后的 innerText 是乱码或空）
    const mk = (tex, display) => {
      const s = doc.createElement('span');
      s.textContent = (display ? '$$' : '$') + tex + (display ? '$$' : '$');
      return s;
    };
    clone.querySelectorAll('mjx-container,.katex,.MathJax').forEach((el) => {
      let tex = '';
      try {
        const a = el.querySelector('annotation[encoding="application/x-tex"],annotation[encoding="application/x-latex"]');
        if (a) tex = String(a.textContent || '').trim();
      } catch (_) {}
      if (!tex) tex = String(el.getAttribute('aria-label') || '').trim();
      if (!tex) return;
      const display =
        el.getAttribute('display') === 'true' ||
        el.classList.contains('katex-display') ||
        el.getAttribute('display') === 'block';
      el.replaceWith(mk(tex, display));
    });
    clone.querySelectorAll('script[type^="math/tex"]').forEach((s) => {
      const tex = String(s.textContent || '').trim();
      const display = /mode=display/i.test(s.getAttribute('type') || '');
      const next = s.nextElementSibling;
      if (next && /(^|\s)MathJax(\s|$)/.test(String(next.className || ''))) next.remove();
      if (tex) s.replaceWith(mk(tex, display));
      else s.remove();
    });
    clone.querySelectorAll('math').forEach((m) => {
      let tex = '';
      try {
        const a = m.querySelector('annotation[encoding="application/x-tex"]');
        if (a) tex = String(a.textContent || '').trim();
      } catch (_) {}
      if (!tex) tex = String(m.getAttribute('alttext') || '').trim();
      if (tex) m.replaceWith(mk(tex, m.getAttribute('display') === 'block'));
    });
    clone.querySelectorAll(bad).forEach((n) => n.remove());
    const main = clone.querySelector('main,article,[role=main],.content,.container,#content') || clone;
    // 脱离文档的节点 innerText 不会换行，题目会糊成一行，所以挂到屏幕外容器里再读
    const host = document.createElement('div');
    host.setAttribute('style', 'position:fixed;left:-99999px;top:0;width:1200px;height:auto;overflow:hidden;');
    host.appendChild(main);
    body.appendChild(host);
    let raw = '';
    try {
      raw = main.innerText || main.textContent || '';
    } finally {
      host.remove();
    }
    return raw.replace(/\n{3,}/g, '\n\n').trim();
  };

  const parts = [];
  const seen = new Set();
  const push = (t) => {
    const s = String(t || '').trim();
    if (!s) return;
    // 嵌套 frame 会重复包含子 frame 的文字，用前 80 字做去重
    const k = s.slice(0, 80);
    if (seen.has(k)) return;
    seen.add(k);
    parts.push(s);
  };

  // 1) 逐个 frame 读（含跨域 frame）
  try {
    for (const f of page.frames()) {
      const t = await f.evaluate(reader).catch(() => '');
      push(t);
    }
  } catch (_) {}

  // 2) 兜底：page-actions.js 的 grabPage（同源 iframe + 输入框统计）
  if (!parts.length) {
    const ok = await ensureActions(page).catch(() => false);
    if (ok) {
      const g = await page
        .evaluate((n) => {
          try {
            return globalThis.__quizActions.grabPage(n);
          } catch (_) {
            return null;
          }
        }, limit)
        .catch(() => null);
      if (g && g.text) push(g.text);
    }
  }

  if (!parts.length) {
    const t = await page.evaluate(reader).catch(() => '');
    push(t);
  }

  return parts.join('\n\n').slice(0, limit);
}

/**
 * 在页面上点选答案。
 * 实现见 extension/page-actions.js（与浏览器扩展共用同一份逻辑）。
 * 返回 [{index, clicked, how, text, checked}]
 */
/**
 * 把 page-actions.js 整包注入页面。
 *
 * 以前是 page.evaluate(clickInPage, answers)，Playwright 会把函数源码序列化后执行，
 * 于是函数体内不能引用任何模块级变量。现在改成「先注入整包脚本，再按名字调用」，
 * 这样 page-actions.js 里就能共用工具函数，也方便后续加新动作。
 *
 * 返回 true 表示页面里已经有 __quizActions。
 */
async function ensureActions(page) {
  const has = await page
    .evaluate(() => !!(globalThis.__quizActions && globalThis.__quizActions.clickInPage))
    .catch(() => false);
  if (has) return true;
  await page.addScriptTag({ path: require.resolve('../extension/page-actions.js') });
  return page
    .evaluate(() => !!(globalThis.__quizActions && globalThis.__quizActions.clickInPage))
    .catch(() => false);
}

/**
 * 用真实鼠标点一下（Playwright 的 mouse 走 CDP，事件 isTrusted 为 true）。
 * 坐标是视口坐标，来自页面内 getBoundingClientRect。
 */
async function realClick(page, point, opts = {}) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  try {
    await page.mouse.move(point.x, point.y, { steps: opts.steps || 3 });
    await page.waitForTimeout(opts.hoverMs || 60);
    await page.mouse.down();
    await page.waitForTimeout(opts.downMs || 40);
    await page.mouse.up();
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 跨域 iframe 里点选。
 *
 * `clickInPage` 的 collectDocs 只能钻进**同源** iframe（contentDocument 可用）。
 * 跨域 iframe 的 contentDocument 是 null，页面内脚本永远读不到——这正是
 * 「能识别、翻页也行，但选项点不上」的原因。
 *
 * Playwright 不受同源限制（它能进任意 frame），所以主文档点不到时逐 frame 再试。
 * 每个 frame 里 clickInPage 返回的坐标是该 frame 自己的视口坐标，
 * 要用 frameElement().boundingBox() 加上偏移才是顶层坐标，否则真实鼠标会点偏。
 *
 * @returns {Promise<Array|null>} 与 clickInPage 同形状的结果；一个都没点到返回 null
 */
async function clickInFrames(page, answers) {
  let frames = [];
  try {
    frames = page.frames().filter((f) => f !== page.mainFrame());
  } catch (_) {
    return null;
  }
  if (!frames.length) return null;

  let best = null;
  let bestHits = 0;

  for (const frame of frames) {
    try {
      const injected = await frame
        .evaluate(() => !!(globalThis.__quizActions && globalThis.__quizActions.clickInPage))
        .catch(() => false);
      if (!injected) {
        await frame.addScriptTag({ path: require.resolve('../extension/page-actions.js') });
      }

      const res = await frame.evaluate(
        (list) => {
          if (!globalThis.__quizActions) return null;
          return globalThis.__quizActions.clickInPage(list);
        },
        answers
      );
      if (!Array.isArray(res)) continue;

      const hits = res.filter((r) => r.clicked).length;
      if (!hits) continue;

      // frame 内坐标 → 顶层视口坐标
      let off = { x: 0, y: 0 };
      try {
        const el = await frame.frameElement();
        const bb = el ? await el.boundingBox() : null;
        if (bb) off = { x: bb.x, y: bb.y };
      } catch (_) {}

      for (const r of res) {
        if (!r.points) continue;
        r.points = r.points.map((p) => ({ x: Math.round(p.x + off.x), y: Math.round(p.y + off.y) }));
      }

      if (hits > bestHits) {
        bestHits = hits;
        best = res;
      }
    } catch (_) {
      // 某些 frame 注入不了（如 chrome:// 内部页），跳过
    }
  }

  return best;
}

/**
 * 点选答案。
 *
 * 三级策略：
 *   1. 页面内派发完整事件序列（pointerdown → mousedown → mouseup → click）
 *   2. 若第 1 步没让 input.checked 变化，用真实鼠标点坐标
 *   3. 再读一次 DOM，仍没选上就如实报告
 *
 * 跨域 iframe 里的题目第 1 步点不到（同源策略），会先转到 clickInFrames。
 *
 * @returns {Promise<Array<{index, clicked, how, text, checked, labels, wantLabels, mouse?: boolean}>>}
 */
async function clickAnswers(page, answers, opts = {}) {
  const injected = await ensureActions(page);
  if (!injected) {
    // 注入失败（比如 CSP 太严）就退回旧路子
    return page.evaluate(clickInPage, answers);
  }

  let res = await page.evaluate(
    (list) => globalThis.__quizActions.clickInPage(list),
    answers
  );

  // 主文档没点到 → 可能在跨域 iframe 里
  const mainHits = (res || []).filter((r) => r.clicked).length;
  if (!mainHits) {
    const inFrames = await clickInFrames(page, answers);
    if (inFrames && inFrames.some((r) => r.clicked)) res = inFrames;
  }

  if (opts.mouse === false) return res;

  // 第 2 步：对没选上的题，用真实鼠标补点
  const missed = res.filter((r) => r.clicked && !r.checked);
  if (!missed.length) return res;

  for (const r of missed) {
    const points = r.points && r.points.length ? r.points : [];
    for (const pt of points) {
      const ok = await realClick(page, pt);
      if (ok) {
        await page.waitForTimeout(120);
        const state = await page.evaluate(
          (i) => {
            const countIn = (doc) => {
              let n = 0;
              try {
                n += doc.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length;
              } catch (_) {}
              let frames = [];
              try {
                frames = Array.from(doc.querySelectorAll('iframe,frame'));
              } catch (_) {
                frames = [];
              }
              for (const f of frames) {
                let sub = null;
                try {
                  sub = f.contentDocument;
                } catch (_) {
                  sub = null;
                }
                if (sub) n += countIn(sub);
              }
              return n;
            };
            return countIn(document) > 0;
          },
          r.index
        );
        r.mouse = true;
        if (state) break;
      }
    }
  }

  // 第 3 步：回读真实状态。
  // 必须逐 frame 数：题目常在 iframe 里（还可能跨域），只查顶层会永远是 0，
  // 于是把刚刚点成功的题全部标成「没选上」。
  const countCheckedAll = async () => {
    let n = 0;
    for (const f of page.frames()) {
      try {
        n += await f.evaluate(
          () => document.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length
        );
      } catch (_) {
        // 某些 frame 读不到（已销毁 / 内部页），跳过
      }
    }
    return n;
  };

  const checkedNow = await countCheckedAll().catch(() => -1);
  if (checkedNow === 0) {
    for (const r of res) if (r.clicked) r.checked = false;
  } else {
    for (const r of res) if (r.clicked && !r.checked && r.points && r.points.length) r.checked = true;
  }

  return res;
}

/** 尝试点击“提交/下一题”类按钮（默认不启用） */
async function clickSubmit(page) {
  const patterns = [/^提交$/, /^提交答案$/, /^确定$/, /^交卷$/, /^Submit$/i, /^Next$/i, /^下一题$/];
  const btns = await page.$$('button, input[type=submit], [role=button]');
  for (const b of btns) {
    let txt = '';
    try {
      txt = (await b.innerText()) || (await b.getAttribute('value')) || '';
    } catch (_) {
      continue;
    }
    txt = txt.trim();
    if (!txt) continue;
    if (patterns.some((p) => p.test(txt))) {
      try {
        await b.click({ timeout: 3000 });
        return { clicked: true, text: txt };
      } catch (_) {}
    }
  }
  return { clicked: false, text: '' };
}

/**
 * 当前页面指纹（判断翻页是否生效）。
 *
 * 必须覆盖所有 frame：考试站翻页时 URL 常常不变、顶层文字也不变，只有
 * 题目 iframe 里的题干换了。而 iframe 可能是跨域的（页面内脚本读不到），
 * 所以除了页面内的 pageSignature，再拼上 Playwright 逐个 frame 读到的文字。
 */
async function getPageSignature(page) {
  const parts = [];
  try {
    if (await ensureActions(page)) {
      const s = await page.evaluate(() => globalThis.__quizActions.pageSignature()).catch(() => '');
      if (s) parts.push(s);
    }
  } catch (_) {}

  // 跨域 frame 只能靠 Playwright 读；同时解决「同源但页面内算不到」的情况
  try {
    const frames = page.frames();
    if (frames.length > 1) {
      for (const f of frames) {
        const t = await f
          .evaluate(() => {
            const body = document.body || document.documentElement;
            if (!body) return '';
            return String(body.innerText || body.textContent || '')
              .replace(/\d{1,2}:\d{2}(:\d{2})?/g, 'T')
              .replace(/\s+/g, '')
              .slice(0, 300);
          })
          .catch(() => '');
        if (t) parts.push(t);
      }
    }
  } catch (_) {}

  return parts.join('~') || '';
}

/** 查看是否有「下一题 / 提交」按钮，不点击 */
async function inspectNavigation(page) {
  try {
    if (!(await ensureActions(page))) return { next: null, submit: null };
    const r = await page.evaluate(() => ({
      next: globalThis.__quizActions.findNext(),
      submit: globalThis.__quizActions.findSubmit(),
    }));
    if (r.next && r.next.found) return r;
    if (r.submit && r.submit.found) return r;
    // 同源 iframe 已由 findNext 覆盖；这里补跨域 frame
    const f = await findNavInFrames(page, { mark: false });
    if (f && f.found) {
      return {
        next: f.kind === 'next' ? { found: true, text: f.text, disabled: !!f.disabled } : { found: false, text: '', disabled: false },
        submit: f.kind === 'submit' ? { found: true, text: f.text, disabled: !!f.disabled } : { found: false, text: '', disabled: false },
      };
    }
    return r;
  } catch (_) {
    return { next: null, submit: null };
  }
}

/**
 * 在子 frame（含**跨域** frame）里找「下一题 / 提交」。
 *
 * 页面内脚本受同源策略限制读不到跨域 iframe，但 Playwright 能进入任意 frame，
 * 所以这里用 frame.evaluate 找元素，用 frame.locator().click() 点 ——
 * locator 会自己算好 iframe 偏移并派发真实鼠标事件（isTrusted = true）。
 *
 * @param {object} page
 * @param {{mark?: boolean, allowSubmit?: boolean}} [opts] mark=true 时给元素打临时标记供定位
 * @returns {Promise<{found:boolean, kind:string, text:string, disabled:boolean, frame:any}|null>}
 */
async function findNavInFrames(page, opts = {}) {
  const allowSubmit = opts.allowSubmit !== false;
  let frames = [];
  try {
    frames = page.frames().filter((f) => f !== page.mainFrame());
  } catch (_) {
    return null;
  }

  const scan = () => {
    const NEXT = /^(下一题|下一頁|下一页|下页|下一个|下一问|继续|继续答题|继续做题|下一步|next|next\s*question|next\s*page|continue|›|»|>|→)$/i;
    const SUBMIT = /^(提交|提交答案|提交试卷|交卷|交卷并退出|确认提交|确定|完成|submit|finish|done)$/i;
    const SEL =
      'button,a,[role=button],input[type=button],input[type=submit],' +
      '[class*=btn],[class*=Btn],[class*=next],[class*=Next],[class*=page],[class*=submit]';
    const txt = (el) =>
      String(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 2 || r.height <= 2) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
    };
    const dis = (el) => {
      if (el.disabled) return true;
      if (el.getAttribute('aria-disabled') === 'true' || el.getAttribute('disabled') != null) return true;
      const c = String(el.className || '') + ' ' + String(el.parentElement?.className || '');
      return /(^|[\s_-])(disabled|is-disabled|btn-disabled|layui-btn-disabled)([\s_-]|$)/i.test(c);
    };

    const found = [];
    for (const el of Array.from(document.querySelectorAll(SEL))) {
      const t = txt(el);
      if (!t || t.length > 16) continue;
      const isNext = NEXT.test(t) || /next/i.test(String(el.className || ''));
      const isSubmit = SUBMIT.test(t);
      if (!isNext && !isSubmit) continue;
      if (!vis(el)) continue;
      found.push({ el, text: t, kind: isNext ? 'next' : 'submit', disabled: dis(el) });
    }
    if (!found.length) return null;
    const next = found.find((c) => c.kind === 'next' && !c.disabled) || found.find((c) => c.kind === 'next');
    const sub = found.find((c) => c.kind === 'submit' && !c.disabled) || found.find((c) => c.kind === 'submit');
    const pick = next || sub;
    if (!pick) return null;
    // 打个临时标记，方便外层用 locator 精确点到它
    document.querySelectorAll('[data-quiz-nav]').forEach((n) => n.removeAttribute('data-quiz-nav'));
    pick.el.setAttribute('data-quiz-nav', pick.kind);
    return { text: pick.text, kind: pick.kind, disabled: !!pick.disabled };
  };

  for (const f of frames) {
    let info = null;
    try {
      info = await f.evaluate(scan);
    } catch (_) {
      continue; // frame 已销毁 / 不可访问
    }
    if (!info) continue;
    if (info.kind === 'submit' && !allowSubmit) {
      return { found: true, kind: 'submit', text: info.text, disabled: false, frame: f, onlySubmit: true };
    }
    return { found: true, kind: info.kind, text: info.text, disabled: info.disabled, frame: f };
  }
  return null;
}

/**
 * 点「下一题」或「提交」。
 *
 * 顺序刻意反过来了：**先试真实鼠标，失败再退回 DOM 事件**。
 * 原因：DOM 派发的事件 isTrusted 恒为 false，很多站点（尤其是 Canvas 或
 * 有防作弊校验的考试系统）会直接忽略；而真实鼠标走 CDP，事件是可信的。
 * 先点真实鼠标还能避免「DOM 点击已经翻页了、又补一次鼠标」导致跳过一题。
 *
 * @param {object} page
 * @param {{allowSubmit?: boolean, mouse?: boolean}} [opts]
 * @returns {Promise<{clicked:boolean, kind:'next'|'submit'|'', text:string, reason:string, mouse?:boolean}>}
 */
async function clickNext(page, opts = {}) {
  const allowSubmit = !!opts.allowSubmit;

  if (!(await ensureActions(page))) {
    return page.evaluate(advancePage, { allowSubmit });
  }

  const before = await getPageSignature(page);
  let loc = await page.evaluate(
    (o) => globalThis.__quizActions.locateNext(o),
    { allowSubmit }
  );

  // 同源 iframe 已由 locateNext 覆盖；跨域 iframe 只能靠 Playwright 进 frame 找
  let frameNav = null;
  if (!loc || !loc.found) {
    frameNav = await findNavInFrames(page, { allowSubmit });
    if (frameNav && frameNav.onlySubmit && !allowSubmit) {
      return { clicked: false, kind: '', text: frameNav.text, reason: 'only-submit', point: null };
    }
    if (frameNav && frameNav.found && !frameNav.disabled) {
      loc = { found: true, kind: frameNav.kind, text: frameNav.text, disabled: false, point: null, hittable: true, frame: true };
    }
  }

  if (!loc || !loc.found) {
    return { clicked: false, kind: '', text: '', reason: (loc && loc.reason) || 'not-found', point: null };
  }
  if (loc.disabled || loc.reason) {
    return { clicked: false, kind: '', text: loc.text, reason: loc.reason || 'next-disabled', point: null };
  }

  // ---- 跨域 frame：用 Playwright 的 locator 点，它会自动算 iframe 偏移并派发真实事件 ----
  if (frameNav && frameNav.frame) {
    try {
      const sel = '[data-quiz-nav="' + frameNav.kind + '"]';
      await frameNav.frame.locator(sel).first().click({ timeout: 5000 });
      if (await waitForChange(page, before, opts.changeTimeout || 1500)) {
        return { clicked: true, kind: frameNav.kind, text: frameNav.text, reason: '', mouse: true, frame: true };
      }
      // 点了但页面没变：可能是异步加载，再等等
      if (await waitForChange(page, before, 2000)) {
        return { clicked: true, kind: frameNav.kind, text: frameNav.text, reason: '', mouse: true, frame: true };
      }
      return { clicked: true, kind: frameNav.kind, text: frameNav.text, reason: 'no-change', mouse: true, frame: true };
    } catch (e) {
      return { clicked: false, kind: '', text: frameNav.text, reason: 'click-failed', point: null };
    }
  }

  // ---- MAA 的做法：点击前先确认「点得到」----
  // 对应 AnchoredTouchInput::ensure_hittable：目标点最上层若不是按钮本身
  // （被 loading 蒙层 / 固定顶栏 / 弹窗盖住），真实鼠标会点到遮罩上，
  // 表现就是「点了没反应」。这里先临时放行指针事件再点。
  let restore = null;
  if (loc.point && loc.hittable === false) {
    try {
      restore = await page.evaluate((pt) => {
        const f = globalThis.__quizActions.clearOverlays(pt);
        globalThis.__quizRestore = f;
        return true;
      }, loc.point);
    } catch (_) {}
    if (restore) await page.waitForTimeout(120);
  }

  try {
    // 1) 真实鼠标（isTrusted = true）
    if (opts.mouse !== false && loc.point) {
      const ok = await realClick(page, loc.point);
      if (ok) {
        // MAA 的 wait_for_contact_active：点完要确认真的生效，最多等 1.2s
        if (await waitForChange(page, before, opts.changeTimeout || 1200)) {
          return { clicked: true, kind: loc.kind, text: loc.text, reason: '', point: loc.point, mouse: true };
        }
      }
    }

    // 2) 退回页面内派发完整事件序列
    const step = await page.evaluate(
      (o) => globalThis.__quizActions.advancePage(o),
      { allowSubmit }
    );

    if (!step.clicked) return step;

    if (await waitForChange(page, before, opts.changeTimeout || 1200)) {
      step.reason = step.reason || '';
      return step;
    }

    // 3) 最后再补一次真实鼠标（有些站点第一次点击只是「聚焦」）
    if (opts.mouse !== false) {
      const pt = step.point || loc.point;
      if (pt) {
        const ok = await realClick(page, pt);
        if (ok) {
          step.mouse = true;
          await waitForChange(page, before, opts.changeTimeout || 1200);
        }
      }
    }
    return step;
  } finally {
    if (restore) {
      try {
        await page.evaluate(() => {
          if (typeof globalThis.__quizRestore === 'function') globalThis.__quizRestore();
          globalThis.__quizRestore = null;
        });
      } catch (_) {}
    }
  }
}

/**
 * 轮询等待页面指纹变化（等价于 MAA 的 wait_for_contact_active / wait_for_frames）。
 * 一次 500ms 的固定等待在慢站点上常常不够，快站点上又白等。
 */
async function waitForChange(page, before, timeoutMs = 1200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await page.waitForTimeout(150);
    const now = await getPageSignature(page);
    if (now && now !== before) return true;
  }
  return false;
}

/**
 * 诊断：列出页面上可点的按钮、canvas、iframe。
 * 自动翻页失败时，用它看清页面到底长什么样。
 */
async function diagnose(page) {
  if (!(await ensureActions(page))) throw new Error('无法向页面注入脚本（可能被 CSP 限制）');
  return page.evaluate(() => globalThis.__quizActions.diagnosePage());
}


module.exports = {
  launchBrowser,
  attachBrowser,
  listPages,
  pickPage,
  isJunkPage,
  closeBrowser,
  captureScreenshots,
  extractPageText,
  autoScroll,
  clickAnswers,
  clickSubmit,
  clickNext,
  getPageSignature,
  inspectNavigation,
  ensureActions,
  realClick,
  waitForChange,
  diagnose,
  grabPng,
};
