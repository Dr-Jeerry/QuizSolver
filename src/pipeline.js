'use strict';
/**
 * 流水线：网址 / 图片 / 已打开的页面 → 识别题目 → 推理答案 →（可选）自动点选。
 */
const path = require('path');
const crypto = require('crypto');
const {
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
  grabPng,
} = require('./browser');
const { visualSolvePage, visualNext, visualSignature } = require('./visual');

const OUT_DIR = path.join(__dirname, '..', 'out');

const { ensureOutDir, saveShot } = require('./shots');

/** 合并多张图/多段文本识别出的题目，去掉重复（重叠截图） */
/**
 * 合并多个来源识别出的题目（截图 / 网页文本）。
 *
 * 去重按题干指纹，但**不能简单丢弃重复项**：截图识别常常只给出字母和空选项
 * （实测 Edge 上第 4 题四个选项 text 全是空串，模型只能瞎猜 A，而正确答案是 C），
 * 而网页文本里选项是完整的。所以同题干时要做「补全」而不是「跳过」。
 */
function usageOf(llm) {
  // 桩模型（测试用）可能没有 _delta；用量只是附加信息，不能因为取不到就中断识别。
  try { return typeof llm?._delta === 'function' ? llm._delta() : null; } catch (_) { return null; }
}

function mergeQuestions(lists) {
  const out = [];
  const at = new Map(); // 题干指纹 → 在 out 里的下标
  for (const list of lists) {
    for (const q of list || []) {
      const key = questionKey(q.stem);
      if (!key) continue;

      const prev = at.has(key) ? out[at.get(key)] : null;
      if (!prev) {
        at.set(key, out.length);
        out.push({ ...q, options: (q.options || []).map((o) => ({ ...o })) });
        continue;
      }

      // 同题干：用信息更全的那份补进来
      if (String(q.stem || '').length > String(prev.stem || '').length) prev.stem = q.stem;
      if (q.multi && !prev.multi) prev.multi = true;

      const prevOpts = prev.options || [];
      const nextOpts = q.options || [];
      // 选项数更多，或同数量但现有文本是空的 → 用新的覆盖
      const prevBlank = prevOpts.filter((o) => !String(o.text || '').trim()).length;
      const nextBlank = nextOpts.filter((o) => !String(o.text || '').trim()).length;
      if (nextOpts.length > prevOpts.length || (nextOpts.length === prevOpts.length && nextBlank < prevBlank)) {
        prev.options = nextOpts.map((o) => ({ ...o }));
      } else if (nextOpts.length === prevOpts.length) {
        // 逐个补：只填空着的，不覆盖已有文本
        prev.options = prevOpts.map((o, i) => {
          const cand = nextOpts[i];
          if (cand && !String(o.text || '').trim() && String(cand.text || '').trim()) {
            return { ...o, text: cand.text };
          }
          return o;
        });
      }
    }
  }
  return out.map((q, i) => {
    // 填空题（type=blank）若后来从截图补到了选项，改回选择题
    if (q.type === 'blank' && (q.options || []).length >= 2) q.type = 'choice';
    return { ...q, index: i + 1 };
  });
}

/**
 * 题干去重用的指纹。
 * 同一个题干在不同来源（截图 / 网页文本）里常有的差异：全角冒号 vs 半角、
 * 「（多选）」里的全角括号 vs 半角、行内多余空格、LaTeX 的 \( \) 与 $ $。
 * 这些都必须归一化，否则同一道题会被当成两道（曾经出现 4 题变 5 题、
 * 多出来的那道没有输入框，于是报「1 道题未能自动点选」）。
 */
function questionKey(stem) {
  let s = String(stem || '');
  // 先去掉题干前的「题型 + 分值」标签：截图转录常带「11 单选 (3分)」，网页文本没有。
  // 不剥的话同一道题会被当成两道（多出来的那道没有输入框，答案也会错位）。
  // 可能是「11 单选 (3分)」连在一起，也可能只有「单选 (3分)」，循环剥到不变为止。
  const TYPE_SCORE =
    /^\s*(?:\d{1,3}\s+)?(?:单选|多选|判断|填空|简答|名词解释|计算|论述|单项选择|多项选择|不定项选择|单选题|多选题|选择题)\s*[题]?\s*[(（]?\s*\d+(?:\.\d+)?\s*分\s*[)）]?\s*/;
  for (let i = 0; i < 3; i++) {
    const next = s.replace(TYPE_SCORE, '');
    if (next === s) break;
    s = next;
  }
  // 截断长度要留足：两道矩阵题前 40 个字符完全一样（只差后面的列数/向量），
  // 截太短会被误判成同一题。题干前 160 字已经足够区分，正常题目也不会那么长。
  return s
    .replace(/^\s*第\s*\d{1,3}\s*[题小]\s*[.、．:：)）]?\s*/, '') // 去掉开头的「第4题」「第 4 小题」
    .replace(/^\s*(?:第\s*)?\d{1,3}\s*[.、．)）]\s*/, '') // 去掉开头的题号「1. 」「第2、」
    .replace(/^\s*[(（]\s*\d{1,3}\s*[)）]\s*/, '')        // 去掉开头的「(1)」
    .replace(/\\[()]/g, '')          // LaTeX 的 \( \) 去掉
    .replace(/\$+/g, '')             // LaTeX 的 $ $ 也去掉
    .replace(/[\s\u00a0]+/g, '')     // 所有空白
    .replace(/[：:]/g, ':')          // 全角冒号
    .replace(/[（(]/g, '(')          // 全角括号
    .replace(/[）)]/g, ')')
    .replace(/[，,]/g, ',')
    .replace(/[？?]/g, '?')
    .replace(/[！!]/g, '!')
    .replace(/[。．.]/g, '.')
    .slice(0, 160);
}

/** 粗略统计网页文本里的题号数量，用于判断识图是否漏题 */
function countQuestionMarkers(text) {
  const lines = String(text || '').split('\n');
  let n = 0;
  for (const line of lines) {
    if (/^\s*(?:第\s*)?\d{1,3}\s*[.、．)）]/.test(line)) n++;
  }
  return n;
}

/**
 * 识别多张截图。
 *
 * 长页会被切成很多屏，串行一张张识别太慢（每张 3~8 秒），所以：
 *   - 最多 3 张并发（有上限，避免把模型服务打满触发 429）；
 *   - 结果按原顺序合并，报错顺序也与原来一致；
 *   - 传入 cache（服务端 /api/watch 会传）时，按「图片内容 + 视觉模型」复用单屏的
 *     转录结果：长页里只有变动的那一屏才会重新调模型，其余直接命中缓存。
 */
async function recognizeFromScreenshots(llm, shots, onEvent, cache) {
  const n = shots.length;
  const lists = new Array(n).fill(null);
  const errs = new Array(n).fill('');
  let modelKey = '';
  if (cache) {
    try { modelKey = String(llm.visionProvider?.().model || ''); } catch (_) {}
  }
  const keyOf = (s) =>
    crypto.createHash('sha1').update(modelKey + '|' + (s.mime || 'image/png') + '|' + s.base64).digest('hex');

  // 先查缓存，命中就不占并发名额
  const pending = [];
  let hits = 0;
  for (let i = 0; i < n; i++) {
    if (cache) {
      const hit = cache.get(keyOf(shots[i]));
      if (hit) { lists[i] = hit; hits++; continue; }
    }
    pending.push(i);
  }
  if (hits) {
    onEvent?.({ stage: 'recognize', message: `复用 ${hits} 张截图的上次识别结果`, progress: 0.15 });
  }

  // v1.6.3：同一次调用里内容完全相同的截图（长页滚动失效时会拍出 9 张一模一样的图）
  // 只调一次模型，其余等结果出来直接复用 —— 以前 9 张同图会送 9 次，73 秒还只识别出 4 题。
  const groups = new Map(); // key → { key, s, idx: [截图下标…] }
  for (const i of pending) {
    const s = shots[i];
    const k = keyOf(s);
    let g = groups.get(k);
    if (!g) { g = { key: k, s, idx: [] }; groups.set(k, g); }
    g.idx.push(i);
  }
  const tasks = Array.from(groups.values());
  const dup = pending.length - tasks.length;
  if (dup > 0) {
    onEvent?.({ stage: 'recognize', message: `本次有 ${dup} 张截图内容重复，已合并只识别一次`, progress: 0.16 });
  }

  let next = 0;
  const worker = async () => {
    while (true) {
      const k = next++;
      if (k >= tasks.length) return;
      const g = tasks[k];
      const i = g.idx[0];
      const s = g.s;
      onEvent?.({ stage: 'recognize', message: `识别截图 ${i + 1}/${n}`, progress: 0.15 + (0.35 * i) / n });
      try {
        const qs = await llm.extractQuestionsFromImage(s.base64, s.mime);
        for (const j of g.idx) lists[j] = qs;
        if (cache) cache.set(g.key, qs);
      } catch (e) {
        for (const j of g.idx) errs[j] = e.message;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, tasks.length || 1) }, () => worker()));

  for (let i = 0; i < n; i++) {
    if (errs[i]) onEvent?.({ stage: 'warn', message: `截图 ${i + 1} 识别失败：${errs[i]}` });
  }
  return mergeQuestions(lists.map((l) => l || []));
}

/** 常见拦截页检测 */
async function detectBlockingPage(page) {
  const info = await page.evaluate(() => {
    const t = (document.title || '') + ' ' + (document.body?.innerText || '').slice(0, 3000);
    return { title: document.title || '', text: t, url: location.href };
  }).catch(() => null);
  if (!info) return '';
  if (/登录|登陆|sign in|log in|扫码/.test(info.text) && info.text.length < 1200) {
    return '页面疑似登录/验证页：如需登录，请在 config.json 设置 userDataDir 为已登录的 Chrome 配置目录，并把 headless 设为 false';
  }
  if (/验证码|captcha|人机验证|安全验证/.test(info.text)) {
    return '页面出现验证码/人机验证，自动流程可能无法继续，建议把 headless 设为 false 并手动过验证';
  }
  return '';
}

/**
 * 识别 + 推理（不含浏览器操作）。截图与文本二选一或都用。
 * 视觉识别漏题时用页面文本补全，这是识别准确率的关键。
 */
async function recognizeAndSolve({ shots = [], text = '', cfg, llm, onEvent, warn, shotCache = null }) {
  let questions = [];

  // 识别方式：'image' = 只认截图（等同图片模式），不再用网页文本交叉校验/补全。
  // 适用于 Canvas、iframe、DOM 读不到题目的站点。
  let imageOnly = String(cfg?.recognizeMode || 'auto').toLowerCase() === 'image';
  const expect = countQuestionMarkers(text);

  // v1.6.7：文本优先。网页文本识别又快、选项又完整（截图转录选项常是空的），
  // 所以只要不是纯图片模式且有文本，就先解析文本；视觉只在文本没抽够时兜底。
  // 这样纯文本页面不再白付每张 3~8 秒的视觉开销（响应慢的根因之一），
  // 多题页面也能一次抽全（以前先认图、文本只做交叉校验，容易漏题）。
  if (!imageOnly && text) {
    onEvent?.({ stage: 'recognize', message: '解析页面文本…', progress: 0.25 });
    try {
      const fromText = await llm.extractQuestionsFromText(text);
      questions = mergeQuestions([questions, fromText]);
    } catch (e) {
      warn('文本解析失败：' + e.message);
    }
  }

  // 什么时候还需要跑视觉识别：
  //   1) 纯图片模式且拿到了截图
  //   2) 文本一道题都没认出来
  //   3) 题数比页面上的题号少（文本漏题）
  //   4) 选项文本是空的（视觉转录能补文字，虽然它自己也可能空，取信息更全的合并）
  const blankOpts = questions.reduce(
    (n, q) => n + (q.options || []).filter((o) => !String(o.text || '').trim()).length,
    0
  );
  const needVision =
    shots.length &&
    (imageOnly || !questions.length || (expect > 0 && questions.length < expect) || blankOpts > 0);

  if (needVision) {
    if (!imageOnly) {
      if (!questions.length) warn('文本未识别出题目，改用截图识别');
      else if (expect > 0 && questions.length < expect) {
        warn(`文本识别到 ${questions.length} 题，页面文本显示约 ${expect} 题，已用截图补全`);
      } else if (blankOpts > 0) {
        warn(`文本识别出的选项有 ${blankOpts} 个是空的，已用截图补全`);
      }
    }
    const fromShots = await recognizeFromScreenshots(llm, shots, onEvent, shotCache);
    questions = mergeQuestions([questions, fromShots]);
  } else if (imageOnly && !shots.length) {
    // 只认截图却没截图：退回文本，总比什么都不做好
    warn('识别方式设为「只认截图」，但这次没拿到截图；已临时改用网页文本解析');
    if (text) {
      try {
        const fromText = await llm.extractQuestionsFromText(text);
        questions = mergeQuestions([questions, fromText]);
      } catch (e) {
        warn('文本解析失败：' + e.message);
      }
    }
  }

  if (!questions.length) return [];

  onEvent?.({ stage: 'solve', message: `推理 ${questions.length} 道题…`, progress: 0.55 });
  return llm.solveQuestions(questions, { onEvent });
}

/**
 * 选页失败时给人看的解释。
 *
 * 特别针对 Edge：它的新标签页地址是 https://ntp.msn.cn/edge/ntp?...，
 * 看着像个正常网站，所以用户往往以为「浏览器里明明开着题目页」，
 * 实际上那个标签页已经被关掉、只剩新标签页了。
 */
function explainPickFailure(picked, match) {
  const list = (picked.candidates || []).map((c) => `  · ${c.url.slice(0, 100)}${c.junk ? '（浏览器自带页，跳过）' : ''}`).join('\n');
  if (picked.reason === 'match-miss') {
    return (
      `没有找到网址包含「${match}」的标签页。\n` +
      `当前浏览器里的标签页：\n${list || '  （没有）'}\n` +
      '请确认那个题目页还开着，或换一个更短的关键词（例如域名片段）。'
    );
  }
  return (
    '调试端口里没有可用的题目页面（只剩浏览器自带的新标签页 / 空白页）。\n' +
    `当前标签页：\n${list || '  （没有）'}\n` +
    '请先在这个浏览器里打开题目页面，再回来点「刷新标签页」。'
  );
}

/**
 * 对已附加的浏览器里某一个页面走完整流程。
 */
async function runOnPage({ page, handle, settings, llm, result, warn, onEvent }) {
  await page.waitForTimeout(settings.waitAfterLoadMs || 800);
  await autoScroll(page).catch(() => {});
  await page.waitForTimeout(400);

  const blocked = await detectBlockingPage(page);
  if (blocked) warn(blocked);

  const visual = String(settings.clickMode || 'dom').toLowerCase() === 'visual';

  if (visual) {
    const vw = Math.max(320, Number(settings.viewportWidth) || 1280);
    const vh = Math.max(320, Number(settings.viewportHeight) || 900);
    try {
      await page.setViewportSize({ width: vw, height: vh });
      await page.waitForTimeout(300);
    } catch (_) {}

    const vr = await visualSolvePage(page, {
      llm,
      onEvent,
      warn,
      autoClick: settings.autoClick,
      tag: 'page-visual',
    });
    result.questions = vr.questions;
    result.clicked = vr.clicked;
    result.screenshots = [vr.shot.file];
    result.mode = result.mode || 'visual';

    if (!vr.questions.length) {
      result.ok = false;
      result.error = '视觉模式没有在截图里识别到题目。可能是页面还没渲染完，或题目不在当前视口内。';
      return result;
    }
    if (settings.autoSubmit) {
      const sub = await visualNext(page, vr.nav, { allowSubmit: true });
      if (sub.kind === 'submit' && sub.clicked) result.submit = { clicked: true, text: sub.text, visual: true };
    }
    if (!settings.headless) await page.waitForTimeout(2500);
    return result;
  }

  const shots = await captureScreenshots(page, settings);
  for (const s of shots) s.file = saveShot(s.base64, 'page');
  result.screenshots = shots.map((s) => s.file);
  onEvent?.({ stage: 'browser', message: `已截图 ${shots.length} 张`, progress: 0.14 });

  const text = await extractPageText(page).catch(() => '');
  const solved = await recognizeAndSolve({ shots, text, cfg: settings, llm, onEvent, warn });
  result.questions = solved;

  if (!solved.length) {
    result.ok = false;
    result.error = '没有在页面中识别到题目。可能是页面需要登录/验证码，或题目在 iframe/Canvas 中。';
    return result;
  }

  if (settings.autoClick) {
    onEvent?.({ stage: 'click', message: '自动点选答案…', progress: 0.85 });
    result.clicked = await clickAnswers(page, solved);
    const bad = result.clicked.filter((c) => !c.clicked);
    if (bad.length) warn(`${bad.length} 道题未能自动点选（页面结构未匹配），请手动选择`);
    if (settings.autoSubmit) result.submit = await clickSubmit(page);
    if (!settings.headless) await page.waitForTimeout(2500);
  }
  return result;
}

/**
 * 逐题推进：做完当前页 → 点「下一题」→ 重复，直到没有下一题 / 达到上限 / 页面不再变化。
 *
 * 与 runOnPage 的区别：这里是「一页一题」的翻页式试卷（常见于在线考试），
 * 每一页识别、作答、点选，然后翻页。结果里 pages[] 记录每一页的题目与点选情况。
 */
async function runAdvancing({ page, handle, settings, llm, result, warn, onEvent }) {
  const maxPages = Math.max(1, Number(settings.maxPages) || 60);
  const pageDelay = Math.max(300, Number(settings.pageDelayMs) || 1200);
  const allowSubmit = !!settings.autoSubmit;
  const visual = String(settings.clickMode || 'dom').toLowerCase() === 'visual';
  const seen = new Set();
  const pages = [];

  if (visual) {
    // 视觉模式下固定视口，保证每次截图的坐标空间一致
    const vw = Math.max(320, Number(settings.viewportWidth) || 1280);
    const vh = Math.max(320, Number(settings.viewportHeight) || 900);
    try {
      await page.setViewportSize({ width: vw, height: vh });
    } catch (_) {}
  }

  for (let i = 0; i < maxPages; i++) {
    onEvent?.({
      stage: 'page',
      message: `第 ${i + 1} 页：等待渲染…`,
      progress: Math.min(0.9, 0.1 + i * 0.05),
      page: i + 1,
    });

    await page.waitForTimeout(i === 0 ? settings.waitAfterLoadMs || 800 : pageDelay);
    await autoScroll(page).catch(() => {});
    await page.waitForTimeout(300);

    const sig = visual ? await visualSignature(page) : await getPageSignature(page);
    if (i > 0 && seen.has(sig)) {
      warn(`第 ${i + 1} 页内容与之前完全相同，停止翻页（可能是最后一题或翻页未生效）`);
      break;
    }
    seen.add(sig);

    const text = await extractPageText(page).catch(() => '');
    const shots = await captureScreenshots(page, settings);
    for (const s of shots) s.file = saveShot(s.base64, `page${i + 1}`);
    result.screenshots.push(...shots.map((s) => s.file));

    const pageRec = {
      page: i + 1,
      url: page.url(),
      questions: [],
      clicked: [],
      advanced: null,
    };

    let visNav = null;

    if (visual) {
      // ---- 视觉路线：截图 → 定位 → 坐标点击 ----
      onEvent?.({ stage: 'recognize', message: `第 ${i + 1} 页：视觉定位…`, progress: Math.min(0.9, 0.15 + i * 0.05) });
      try {
        const vr = await visualSolvePage(page, {
          llm,
          onEvent,
          warn,
          autoClick: settings.autoClick,
          tag: `page${i + 1}-visual`,
        });
        pageRec.questions = vr.questions;
        pageRec.clicked = vr.clicked;
        pageRec.shot = vr.shot.file;
        visNav = vr.nav;
        result.screenshots.push(vr.shot.file);
      } catch (e) {
        warn(`第 ${i + 1} 页视觉作答失败：${e.message}`);
      }
    } else {
      onEvent?.({ stage: 'recognize', message: `第 ${i + 1} 页：识别题目…`, progress: Math.min(0.9, 0.15 + i * 0.05) });
      try {
        pageRec.questions = await recognizeAndSolve({ shots, text, cfg: settings, llm, onEvent, warn });
      } catch (e) {
        warn(`第 ${i + 1} 页识别/推理失败：${e.message}`);
      }

      if (pageRec.questions.length && settings.autoClick) {
        onEvent?.({ stage: 'click', message: `第 ${i + 1} 页：点选 ${pageRec.questions.length} 题…`, progress: Math.min(0.9, 0.2 + i * 0.05) });
        pageRec.clicked = await clickAnswers(page, pageRec.questions);
        const bad = pageRec.clicked.filter((c) => !c.clicked);
        if (bad.length) warn(`第 ${i + 1} 页有 ${bad.length} 道题未能自动点选`);
        await page.waitForTimeout(250);
      }
    }

    const solved = pageRec.questions;
    const bad = pageRec.clicked.filter((c) => !c.clicked);
    if (visual && bad.length) warn(`第 ${i + 1} 页有 ${bad.length} 道题未能按坐标点选`);

    result.questions.push(...solved);
    result.clicked.push(...pageRec.clicked);
    pages.push(pageRec);

    // 找下一题 / 提交
    const before = visual ? await visualSignature(page) : await getPageSignature(page);
    let step;
    if (visual) {
      step = await visualNext(page, visNav, { allowSubmit });
      if (!step.clicked && step.reason === 'not-found') {
        // 视觉没定位到按钮，退回 DOM 兜底
        step = await clickNext(page, { allowSubmit });
      }
    } else {
      await inspectNavigation(page).catch(() => null);
      step = await clickNext(page, { allowSubmit });
    }
    pageRec.advanced = step;

    if (!step.clicked) {
      const why =
        step.reason === 'not-found'
          ? '页面上没有找到「下一题」或「提交」按钮，按最后一页处理'
          : step.reason === 'only-submit'
            ? '已到最后一页（只有提交按钮，未开启自动提交）'
            : step.reason === 'next-disabled'
              ? '「下一题」按钮已禁用，按最后一页处理'
              : `翻页未成功（${step.reason}）`;
      onEvent?.({ stage: 'page', message: `第 ${i + 1} 页：${why}`, progress: 0.92 });
      break;
    }

    if (step.kind === 'submit') {
      result.submit = { clicked: true, text: step.text };
      onEvent?.({ stage: 'page', message: `第 ${i + 1} 页：已点击「${step.text}」提交`, progress: 0.95 });
      break;
    }

    onEvent?.({
      stage: 'page',
      message: `第 ${i + 1} 页完成（${solved.length} 题），点「${step.text}」翻页…`,
      progress: Math.min(0.9, 0.2 + i * 0.05),
    });

    // 等页面变化（有些站点是 SPA，需要轮询）
    let changed = false;
    for (let w = 0; w < 20; w++) {
      await page.waitForTimeout(250);
      const now = visual ? await visualSignature(page) : await getPageSignature(page);
      if (now && now !== before) { changed = true; break; }
    }
    if (!changed) {
      warn(`第 ${i + 1} 页点击「${step.text}」后内容没有变化，停止翻页`);
      break;
    }
  }

  result.pages = pages;
  result.ok = result.questions.length > 0;
  if (!result.questions.length) {
    result.error = '逐题模式没有识别到任何题目。可能是页面需要登录/验证码，或题目在 iframe/Canvas 中。';
  }
  return result;
}

/**
 * @param {object} opts
 * @param {string} [opts.url]         网址模式
 * @param {Array}  [opts.images]      图片模式：[{base64, mime, name}]
 * @param {string} [opts.attach]      附加到已开调试端口的浏览器，如 http://127.0.0.1:9222
 * @param {string} [opts.pageMatch]   附加模式下挑选页面的网址片段（默认选第一个 http 页）
 * @param {object} opts.cfg           配置
 * @param {object} opts.llm           LLM 实例
 * @param {function} [opts.onEvent]   进度回调
 * @param {object} [opts.overrides]   单次覆盖 {autoClick, autoSubmit, headless}
 */
async function run(opts) {
  const { cfg, llm, onEvent } = opts;
  const ov = opts.overrides || {};
  const settings = { ...cfg, ...ov };
  const started = Date.now();
  const result = {
    ok: true,
    mode: opts.url ? 'url' : opts.attach ? 'attach' : 'image',
    url: opts.url || '',
    questions: [],
    screenshots: [],
    clicked: [],
    submit: null,
    pages: [],
    warnings: [],
    elapsedMs: 0,
  };

  const warn = (m) => { result.warnings.push(m); onEvent?.({ stage: 'warn', message: m }); };

  try {
    if (!llm.enabled) {
      throw new Error('未配置模型密钥。请在 config.json 填写 apiKey（或设置环境变量 QUIZ_API_KEY），任意 OpenAI 兼容服务均可。');
    }

    // 监测模式：只识别推理，绝不点击，循环直到用户停止
    if (opts.watch) {
      if (!opts.attach && !opts.url) throw new Error('监测模式需要一个浏览器页面：请用 --attach 或 --url 指定');
      return await runWatch({ ...opts, settings, llm, result, warn, onEvent });
    }

    if (opts.attach) {
      onEvent?.({ stage: 'browser', message: '连接已打开的浏览器…', progress: 0.05 });
      const handle = await attachBrowser(settings, opts.attach);
      try {
        const picked = pickPage(handle, { match: opts.pageMatch || '' });
        if (!picked.page) {
          throw new Error(explainPickFailure(picked, opts.pageMatch));
        }
        const page = picked.page;
        await page.bringToFront().catch(() => {});
        result.url = page.url();
        onEvent?.({ stage: 'browser', message: `已连接：${page.url().slice(0, 80)}`, progress: 0.08 });
        const worker = settings.autoAdvance ? runAdvancing : runOnPage;
        return await worker({ page, handle, settings, llm, result, warn, onEvent });
      } finally {
        await closeBrowser(handle); // CDP 模式下只断开连接，不会关掉浏览器
      }
    } else if (opts.url) {
      onEvent?.({ stage: 'browser', message: '启动浏览器并打开页面…', progress: 0.05 });
      const handle = await launchBrowser(settings);
      try {
        const page = handle.context.pages()[0] || (await handle.context.newPage());
        try {
          await page.goto(opts.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        } catch (e) {
          throw new Error(`打不开页面：${e.message.split('\n')[0]}（检查网址是否正确、站点是否需要代理）`);
        }
        onEvent?.({ stage: 'browser', message: '等待页面渲染…', progress: 0.1 });
        const worker = settings.autoAdvance ? runAdvancing : runOnPage;
        return await worker({ page, handle, settings, llm, result, warn, onEvent });
      } finally {
        await closeBrowser(handle);
      }
    } else if (opts.images && opts.images.length) {
      onEvent?.({ stage: 'recognize', message: `识别 ${opts.images.length} 张图片…`, progress: 0.2 });
      if (!llm.hasVision) {
        warn('当前未配置视觉模型（vision），图片模式可能失败。建议在 config.json 的 vision 字段配置一个支持图片的模型。');
      }
      const lists = [];
      for (let i = 0; i < opts.images.length; i++) {
        const img = opts.images[i];
        onEvent?.({ stage: 'recognize', message: `识别图片 ${i + 1}/${opts.images.length}`, progress: 0.2 + (0.3 * i) / opts.images.length });
        try {
          lists.push(await llm.extractQuestionsFromImage(img.base64, img.mime || 'image/png'));
        } catch (e) {
          warn(`图片 ${img.name || i + 1} 识别失败：${e.message}`);
        }
      }
      const questions = mergeQuestions(lists);
      result.questions = questions;
      if (!questions.length) {
        result.ok = false;
        result.error = '未能从图片中识别出选择题，请确认图片清晰、包含题干与选项。';
        return result;
      }
      onEvent?.({ stage: 'solve', message: `推理 ${questions.length} 道题…`, progress: 0.6 });
      result.questions = await llm.solveQuestions(questions, { onEvent });
    } else {
      throw new Error('缺少输入：请提供网址、图片或已打开的页面');
    }
  } catch (e) {
    result.ok = false;
    result.error = e.message;
    onEvent?.({ stage: 'error', message: e.message });
  } finally {
    // 附加 / 网址分支会提前 return，计时必须在 finally 里统一收口
    result.elapsedMs = Date.now() - started;
  }

  onEvent?.({ stage: 'done', message: '完成', progress: 1, ok: result.ok });
  return result;
}

/**
 * 监测模式：服务端自己盯着一个页面，题目一变就重新识别推理，**从不点击**。
 *
 * 和自动作答的区别：
 *   - 自动作答：识别 → 点选 → 翻页 → 再识别，全程无人；
 *   - 监测模式：识别 → 推给界面显示 → 用户自己点、自己翻页 → 再识别。
 *
 * 停止条件：用户停止（abort）、页面指纹长时间不变（视为已经到底，但继续等）、
 * 或达到 maxWatchMs 上限。
 */
async function runWatch({ attach, url, pageMatch, settings, llm, result, warn, onEvent, signal }) {
  const intervalMs = Math.max(800, Number(settings.watchIntervalMs) || 2500);
  const maxMs = Math.max(10000, Number(settings.maxWatchMs) || 30 * 60 * 1000);
  const started = Date.now();
  const seen = new Map(); // 指纹 → 已识别结果，避免同一页重复推理

  const open = async () => {
    if (attach) {
      const handle = await attachBrowser(settings, attach);
      const picked = pickPage(handle, { match: pageMatch || '' });
      if (!picked.page) {
        await closeBrowser(handle);
        throw new Error(explainPickFailure(picked, pageMatch));
      }
      return { handle, page: picked.page, own: false };
    }
    const handle = await launchBrowser(settings);
    const page = handle.context.pages()[0] || (await handle.context.newPage());
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (e) {
      await closeBrowser(handle);
      throw new Error(`打不开页面：${e.message.split('\n')[0]}`);
    }
    return { handle, page, own: true };
  };

  const conn = await open();
  result.mode = attach ? 'attach' : 'url';
  onEvent?.({ stage: 'watch', message: `开始监测（每 ${Math.round(intervalMs / 100) / 10}s 检查一次）`, progress: 0.05 });

  let lastSig = '';

  try {
    while (Date.now() - started < maxMs) {
      if (signal?.aborted) break;

      // 用户自己翻页时 URL 会变，附加模式下页面对象也可能被替换
      let page = conn.page;
      try {
        if (!page.isClosed()) {
          // 用户可能又开了新标签页；只有在给了 match 且匹配到别的页面时才切换，
          // 否则会莫名其妙从题目页跳到新标签页（Edge 的新标签页是 ntp.msn.cn，很危险）。
          if (attach && pageMatch) {
            const hit = conn.handle.context.pages().find((p) => {
              try { return !isJunkPage(p.url()) && p.url().includes(pageMatch); } catch (_) { return false; }
            });
            if (hit && hit !== page) {
              page = hit;
              conn.page = hit;
            }
          }
        } else {
          const picked = pickPage(conn.handle, { match: pageMatch || '' });
          if (!picked.page) break;
          page = picked.page;
          conn.page = page;
        }
      } catch (_) {
        break; // 浏览器被关了
      }

      // 「只认截图」模式下 DOM 文本基本不变（题目画在 canvas 上），
      // 光看文本指纹会发现不了翻页，必须靠画面哈希。
      const imageOnly = String(settings.recognizeMode || 'auto').toLowerCase() === 'image';

      let sig = '';
      let viewShot = null;
      if (imageOnly) {
        try {
          const buf = await grabPng(page); // 只截可见区，够便宜；走 CDP 以兼容附加模式
          viewShot = { buffer: buf, base64: buf.toString('base64'), mime: 'image/png' };
          sig = page.url() + '|img|' + crypto.createHash('sha1').update(buf).digest('hex');
        } catch (_) {
          sig = await getPageSignature(page).catch(() => '');
        }
      } else {
        sig = await getPageSignature(page).catch(() => '');
      }

      if (sig && sig === lastSig) {
        // 页面没变：只做一次很轻的指纹比对，固定间隔轮询即可。
        // （早先版本会在空闲时把间隔翻倍，结果用户翻页后要等十几秒才有反应，已去掉。）
        await new Promise((r) => setTimeout(r, intervalMs));
        continue;
      }
      lastSig = sig;

      const cached = sig ? seen.get(sig) : null;
      if (cached) {
        result.questions = cached;
        onEvent?.({ stage: 'watch', message: '页面已识别过（缓存）', progress: 0.9, questions: cached, usage: usageOf(llm) });
        await new Promise((r) => setTimeout(r, intervalMs));
        continue;
      }

      onEvent?.({ stage: 'watch', message: '检测到页面变化，识别中…', progress: 0.2 });
      try {
        result.url = page.url();
        // 只认截图时直接用刚才那张可见区截图，省一次截图
        const shots = viewShot ? [viewShot] : await captureScreenshots(page, settings);
        for (const s of shots) s.file = saveShot(s.base64, 'watch');
        result.screenshots = shots.map((s) => s.file);
        const text = await extractPageText(page).catch(() => '');
        const solved = await recognizeAndSolve({ shots, text, cfg: settings, llm, onEvent, warn });
        result.questions = solved;
        if (sig) seen.set(sig, solved);
        onEvent?.({ stage: 'watch', message: solved.length ? `识别到 ${solved.length} 道题` : '本页没有识别到题目', progress: 0.9, questions: solved, usage: usageOf(llm) });
        // 识别一次就停：这一页识别出题目后结束监测，不再等用户翻页
        if (settings.watchOnce && solved.length) break;
      } catch (e) {
        warn('识别失败：' + e.message);
      }

      await new Promise((r) => setTimeout(r, intervalMs));
    }
  } finally {
    await closeBrowser(conn.handle); // CDP 模式下只断开，不关用户浏览器
    result.elapsedMs = Date.now() - started;
  }

  result.ok = result.questions.length > 0;
  if (!result.ok && !result.error) result.error = '监测结束，期间没有识别到题目';
  result.mode = 'watch';
  return result;
}

/**
 * 浏览器扩展专用：页面内容由扩展提供（当前标签页的文本 + 可见区截图），
 * 服务端只做识别与推理，点选动作由扩展在页面里执行。
 */
async function runPageContent({ url = '', title = '', text = '', images = [], cfg, llm, onEvent, shotCache = null }) {
  const started = Date.now();
  const result = {
    ok: true,
    mode: 'page',
    url,
    title,
    questions: [],
    screenshots: [],
    clicked: [],
    submit: null,
    warnings: [],
    elapsedMs: 0,
  };
  const warn = (m) => { result.warnings.push(m); onEvent?.({ stage: 'warn', message: m }); };

  try {
    if (!llm.enabled) {
      throw new Error('未配置模型密钥。请在 config.json 填写 apiKey，任意 OpenAI 兼容服务均可。');
    }
    const shots = (images || []).filter((i) => i && i.base64).map((i) => ({
      base64: String(i.base64).replace(/^data:[^;]+;base64,/, ''),
      mime: i.mime || 'image/png',
    }));
    for (const s of shots) s.file = saveShot(s.base64, 'tab');
    result.screenshots = shots.map((s) => s.file);

    onEvent?.({ stage: 'recognize', message: '识别页面题目…', progress: 0.2 });
    const solved = await recognizeAndSolve({ shots, text, cfg, llm, onEvent, warn, shotCache });
    result.questions = solved;

    if (!solved.length) {
      result.ok = false;
      const imageOnly = String(cfg?.recognizeMode || '').toLowerCase() === 'image';
      result.error = imageOnly
        ? '没有在当前页面识别到题目。当前是「只认截图」模式：可能是截图不清晰、题目不在当前画面内，或模型这次没识别出来。可稍后重试，或换回「截图 + 网页文本」。'
        : '没有在当前页面识别到题目。若题目在 iframe 或 Canvas 里，请把页面截图改用「图片模式」。';
    }
  } catch (e) {
    result.ok = false;
    result.error = e.message;
    onEvent?.({ stage: 'error', message: e.message });
  }

  result.elapsedMs = Date.now() - started;
  onEvent?.({ stage: 'done', message: '完成', progress: 1, ok: result.ok });
  return result;
}

module.exports = { run, runPageContent, mergeQuestions, countQuestionMarkers, questionKey, OUT_DIR };
