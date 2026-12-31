/**
 * 纯视觉作答（参考 MAA 的「截图 → 定位 → 固定坐标点击」）。
 *
 * 与原有 DOM 路线的区别：
 *   DOM 路线：读 DOM 结构 → 找 input → 点它
 *   视觉路线：截屏 → 让模型在图上标出每个选项的框 → 按框的中心点坐标点下去
 *
 * 为什么要两条路线：很多考试系统把题目画在 <canvas> 里、或者用 CSS 把
 * 真实 input 藏起来、或者题目在 iframe / shadow DOM 中。这时 DOM 里
 * 什么都没有，只能看像素。MAA 处理 Unity 游戏也是这个原因。
 *
 * 坐标约定（关键）：
 *   1. 只截**视口**（fullPage: false），保证「截图坐标 = 视口坐标」；
 *   2. 缩放比例 = 图片像素 ÷ CSS 视口尺寸（**不是** devicePixelRatio）。
 *      高 DPI 屏上 dpr=2，但 CDP 的 Page.captureScreenshot 返回的图仍是
 *      CSS 像素尺寸（1280x900），若按 dpr 去除，坐标会缩到一半——
 *      实测第一个选项算出来 x=76，真实 152。所以统一用 shot.scaleX / scaleY。
 *   3. 模型返回 0~1000 的归一化坐标，避免它数不准像素。
 *   映射：css = norm / 1000 * (imgSize / scale)
 */

const crypto = require('crypto');
const { saveShot } = require('./shots');
const { grabPng } = require('./browser');
const { decodePNG, toGray, blur3, findCircles, groupCircles } = require('./image');

const VISUAL_PROMPT = [
  '你是网页视觉定位器。请在这张网页截图中找出所有选择题，并给出每个选项的点击框。',
  '',
  '输出要求：',
  '1. 坐标使用 **0~1000 的归一化值**，[x1,y1,x2,y2] 表示框的左上角与右下角；',
  '   原点在图片左上角，x 向右增大，y 向下增大；',
  '2. 每个选项给出它**可点击区域**的框（包含前面的单选框/复选框圆圈和文字）；',
  '3. 题干完整转录，公式用 LaTeX 行内写法（$...$）；',
  '4. 多选题在 stem 中保留「（多选）」等原字样，并输出 "multi": true；',
  '5. 若图中有「下一题 / 下一页 / 继续」按钮，放进 "next"；有「提交」放进 "submit"；',
  '   没有就输出 null；',
  '6. 只输出 JSON，不要任何解释：',
  '{"questions":[{"stem":"...","multi":false,',
  '  "options":[{"label":"A","text":"...","box":[x1,y1,x2,y2]}]}],',
  ' "next":{"text":"下一题","box":[x1,y1,x2,y2]},"submit":null}',
].join('\n');

/** 截当前视口，返回 base64 与尺寸信息 */
async function viewportShot(page) {
  // 走 CDP：附加到「已打开的浏览器」时 page.screenshot 会卡在视口调整上（见 browser.js 注释）
  const buf = await grabPng(page);
  const base64 = Buffer.from(buf).toString('base64');

  const vp = page.viewportSize() || { width: 1280, height: 800 };
  // PNG 头里读真实像素尺寸，比推算可靠
  const png = readPngSize(buf);
  const imgWidth = png.width || vp.width;
  const imgHeight = png.height || vp.height;

  // 关键：比例必须由「图片像素 ÷ CSS 尺寸」算，不能直接用 devicePixelRatio。
  // 高 DPI 屏上 dpr=2，但 CDP 的 Page.captureScreenshot 默认返回的是 CSS 像素尺寸
  // 的图（1280x900 而不是 2560x1800），若仍除以 dpr，所有坐标都会缩到一半
  // ——实测第一个选项圆圈算出来 x=76，真实是 152，正好差 2 倍。
  const scaleX = vp.width ? imgWidth / vp.width : 1;
  const scaleY = vp.height ? imgHeight / vp.height : 1;

  return {
    base64,
    mime: 'image/png',
    dpr: scaleX || 1,
    scaleX: scaleX || 1,
    scaleY: scaleY || 1,
    imgWidth,
    imgHeight,
    cssWidth: vp.width,
    cssHeight: vp.height,
  };
}

/** 从 PNG 的 IHDR 读宽高 */
function readPngSize(buf) {
  try {
    if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
  } catch (_) {}
  return { width: 0, height: 0 };
}

/**
 * 视觉指纹：直接对截图算哈希。
 *
 * DOM 指纹（URL + 输入框数 + 正文前 500 字）对 canvas 页面完全失效——
 * 画布上的内容在 DOM 里一个字都没有，翻页前后指纹一模一样。
 * MAA 判断画面有没有变，靠的也是比对截图。
 */
async function visualSignature(page) {
  try {
    const buf = await grabPng(page);
    return crypto.createHash('md5').update(buf).digest('hex');
  } catch (_) {
    return '';
  }
}

/** 归一化坐标 → CSS 视口坐标 */
function normToCss(box, shot) {
  if (!Array.isArray(box) || box.length < 4) return null;
  const nums = box.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const [x1, y1, x2, y2] = nums;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const sx = shot.scaleX || shot.dpr || 1;
  const sy = shot.scaleY || shot.dpr || 1;
  return {
    x: Math.round((cx / 1000) * (shot.imgWidth / sx) * 100) / 100,
    y: Math.round((cy / 1000) * (shot.imgHeight / sy) * 100) / 100,
    w: Math.round((Math.abs(x2 - x1) / 1000) * (shot.imgWidth / sx) * 100) / 100,
    h: Math.round((Math.abs(y2 - y1) / 1000) * (shot.imgHeight / sy) * 100) / 100,
  };
}

/**
 * 视觉读页：截图 → 模型看懂文字 → **像素算法定位坐标**。
 *
 * 关键教训：模型给的坐标不可信。实测同一张图上，真实按钮在归一化
 * (234,777)~(352,835)，模型却给出 (415,645)~(520,685)，偏了 200px 以上，
 * 直接点必然点空。所以坐标一律由图像算法算，模型只负责「看懂内容」。
 */
async function visualReadPage(page, llm, opts = {}) {
  const shot = await viewportShot(page);
  const file = saveShot(shot.base64, opts.tag || 'visual');
  shot.file = file;
  const r = await readFromShot(shot, llm, opts);
  return { ...r, shot };
}

/**
 * 从一张已有的截图做视觉读页（不碰浏览器）。
 *
 * 扩展端走这条：截图由 chrome.tabs.captureVisibleTab 给出，
 * 服务端只需要 base64 就能算出坐标。
 *
 * @param {{base64, mime, dpr, imgWidth, imgHeight, cssWidth, cssHeight}} shot
 */
async function readFromShot(shot, llm, opts = {}) {
  // 第一步：模型看懂题目（文字、选项、多选标记）
  const raw = await llm.visionJSON(shot.base64, VISUAL_PROMPT, { mime: shot.mime || 'image/png' });
  const questions = normalizeVisualQuestions(raw && raw.questions);

  // 第二步：像素定位
  const px = opts.pixels === false ? null : locateByPixels(shot);

  for (let qi = 0; qi < questions.length; qi++) {
    const q = questions[qi];
    const group = px && px.groups[qi];

    if (group && group.length >= Math.min(q.options.length, 2)) {
      for (let oi = 0; oi < q.options.length; oi++) {
        const c = group[oi] || group[group.length - 1];
        q.options[oi].point = {
          x: round2(c.x / (shot.scaleX || shot.dpr || 1)),
          y: round2(c.y / (shot.scaleY || shot.dpr || 1)),
          r: round2(c.r / (shot.scaleX || shot.dpr || 1)),
          src: 'pixel',
        };
      }
    } else {
      for (const o of q.options) {
        o.point = o.box ? { ...normToCss(o.box, shot), src: 'model' } : null;
      }
    }
  }

  const nav = {
    next: raw && raw.next ? { text: String(raw.next.text || '下一题'), point: normToCss(raw.next.box, shot), src: 'model' } : null,
    submit: raw && raw.submit ? { text: String(raw.submit.text || '提交'), point: normToCss(raw.submit.box, shot), src: 'model' } : null,
  };

  // 按钮坐标同样改用色块定位
  if (px && px.buttons.length) assignButtons(nav, px.buttons, shot);

  return { questions, nav, pixels: px };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/** 像素定位：解 PNG → 找圆圈 → 分组 → 找按钮色块 */
function locateByPixels(shot) {
  try {
    const img = decodePNG(Buffer.from(shot.base64, 'base64'));
    const gray = blur3(toGray(img));
    const circles = findCircles(gray, { edgeThreshold: 90, minR: 8, maxR: 26 });
    // 成员多的组更可能是真的选项列（文字笔画误检的组通常只有 2 个）
    const groups = groupCircles(circles).sort((a, b) => b.length - a.length);
    const buttons = findButtons(img);
    return { circles, groups, buttons, width: img.width, height: img.height };
  } catch (e) {
    return null;
  }
}

/**
 * 找纯色矩形按钮（「下一题」「提交」这类）。
 * 按钮的特征：横长条、纯色填充、饱和度明显高于灰白背景。
 */
function findButtons(img) {
  const { width, height, data } = img;
  const out = [];
  const seen = new Uint8Array(width * height);

  const colored = (p) => {
    const r = data[p]; const g = data[p + 1]; const b = data[p + 2];
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    if (mx < 90) return false;
    return (mx - mn) / mx > 0.25;
  };

  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const idx = y * width + x;
      if (seen[idx] || !colored(idx * 4)) continue;

      const p0 = idx * 4;
      const r0 = data[p0]; const g0 = data[p0 + 1]; const b0 = data[p0 + 2];
      const stack = [idx];
      seen[idx] = 1;
      let minX = x; let maxX = x; let minY = y; let maxY = y; let count = 0;

      while (stack.length) {
        const q = stack.pop();
        const qx = q % width;
        const qy = (q / width) | 0;
        count++;
        if (qx < minX) minX = qx;
        if (qx > maxX) maxX = qx;
        if (qy < minY) minY = qy;
        if (qy > maxY) maxY = qy;

        for (const n of [q - 1, q + 1, q - width, q + width]) {
          if (n < 0 || n >= width * height || seen[n]) continue;
          if (Math.abs((n % width) - qx) > 1) continue;
          const np = n * 4;
          if (Math.abs(data[np] - r0) > 26 || Math.abs(data[np + 1] - g0) > 26 || Math.abs(data[np + 2] - b0) > 26) continue;
          seen[n] = 1;
          stack.push(n);
        }
      }

      const w = maxX - minX + 1;
      const h = maxY - minY + 1;
      if (w < 60 || h < 24 || w > 700 || h > 160) continue;
      if (count / (w * h) < 0.55) continue;
      if (w / h < 1.4) continue;
      out.push({ x: minX, y: minY, w, h, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 });
    }
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x);
}

/**
 * 把检测到的色块分配给 next / submit。
 * 依据：与模型估计位置的距离 + 左右偏好（中文考试系统「下一题」在「提交」右边）。
 */
function assignButtons(nav, buttons, shot) {
  const sx = shot.scaleX || shot.dpr || 1;
  const sy = shot.scaleY || shot.dpr || 1;
  const css = buttons.map((b) => ({
    ...b,
    cx: round2(b.cx / sx),
    cy: round2(b.cy / sy),
  }));

  const pick = (modelPt, preferRight) => {
    if (!modelPt) return null;
    const scored = css
      .map((b) => {
        const d = Math.hypot(b.cx - modelPt.x, b.cy - modelPt.y);
        const side = preferRight ? -b.cx * 0.01 : b.cx * 0.01;
        return { b, s: d + side };
      })
      .sort((a, b) => a.s - b.s);
    return scored[0] ? scored[0].b : null;
  };

  if (nav.next) {
    const b = pick(nav.next.point, true);
    if (b) nav.next.point = { x: b.cx, y: b.cy, w: b.w, h: b.h, src: 'pixel' };
  }
  if (nav.submit) {
    const b = pick(nav.submit.point, false);
    if (b) nav.submit.point = { x: b.cx, y: b.cy, w: b.w, h: b.h, src: 'pixel' };
  }
}

/** 归一化视觉识别结果 */
function normalizeVisualQuestions(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const q of list) {
    if (!q) continue;
    const stem = String(q.stem || '').trim();
    if (!stem) continue;
    const options = (Array.isArray(q.options) ? q.options : [])
      .filter((o) => o && String(o.text || '').trim() !== '')
      .map((o, i) => ({
        label: String(o.label || String.fromCharCode(65 + i)).trim().toUpperCase().slice(0, 1),
        text: String(o.text || '').trim(),
        box: Array.isArray(o.box) ? o.box : null,
        point: null,
      }));
    if (options.length < 2) continue;
    out.push({
      stem,
      multi: q.multi === true || /多选|可多选|不定项|选出所有|至少两项/.test(stem),
      options,
    });
  }
  return out;
}

/**
 * 按坐标点击，带 MAA 式的「偏移重试」。
 *
 * MAA 在点不中时会做小幅偏移重试（很多游戏/网页的点击热区比看起来小）。
 * 这里依次试：正中心 → 上下左右各偏移一个较小的量。
 */
async function clickPoint(page, point, opts = {}) {
  const tries = [{ dx: 0, dy: 0 }];
  const jitter = opts.jitter ?? 6;
  if (opts.retry !== false) {
    tries.push({ dx: 0, dy: -jitter }, { dx: 0, dy: jitter }, { dx: -jitter, dy: 0 }, { dx: jitter, dy: 0 });
  }

  for (const t of tries) {
    const x = Math.max(1, Math.round(point.x + t.dx));
    const y = Math.max(1, Math.round(point.y + t.dy));
    try {
      await page.mouse.move(x, y, { steps: 2 });
      await page.waitForTimeout(30);
      await page.mouse.down();
      await page.waitForTimeout(40);
      await page.mouse.up();
      await page.waitForTimeout(opts.afterMs ?? 120);
      return { ok: true, x, y };
    } catch (e) {
      if (t === tries[tries.length - 1]) return { ok: false, error: e.message };
    }
  }
  return { ok: false };
}

/**
 * 视觉作答一页：读 → 推理 → 按坐标点选。
 *
 * @returns {{questions, clicked, nav, shot}}
 */
async function visualSolvePage(page, { llm, onEvent, warn, autoClick = true, tag = 'visual' }) {
  onEvent?.({ stage: 'visual', message: '截屏并做视觉定位…', progress: 0.2 });
  const { shot, questions, nav } = await visualReadPage(page, llm, { tag });

  if (!questions.length) {
    warn?.('视觉模式没有在截图里找到选择题');
    return { questions: [], clicked: [], nav, shot };
  }

  onEvent?.({ stage: 'solve', message: `推理 ${questions.length} 道题…`, progress: 0.55 });

  // 推理复用文本模型：题干+选项已经是结构化的，不需要再传图
  const plain = questions.map((q) => ({
    stem: q.stem,
    multi: q.multi,
    options: q.options.map((o) => ({ label: o.label, text: o.text })),
  }));
  const solved = await llm.solveQuestions(plain, { onEvent });

  // 把坐标信息合回推理结果
  for (let i = 0; i < solved.length; i++) {
    const q = questions[i];
    if (!q) continue;
    solved[i].multi = solved[i].multi ?? q.multi;
    solved[i].options = solved[i].options.map((o) => {
      const src = q.options.find((x) => x.label === o.label);
      return { ...o, point: src ? src.point : null };
    });
  }

  const clicked = [];
  if (autoClick) {
    onEvent?.({ stage: 'click', message: '按坐标点选…', progress: 0.85 });
    for (const q of solved) {
      const labels = String(q.answer || '').toUpperCase().split('');
      const hits = q.options.filter((o) => labels.includes(o.label) && o.point);
      if (!hits.length) {
        clicked.push({ index: q.index, clicked: false, how: 'no-point', labels: [], wantLabels: labels.join('') });
        continue;
      }
      const points = [];
      for (const h of hits) {
        const r = await clickPoint(page, h.point);
        if (r.ok) points.push({ x: r.x, y: r.y });
      }
      clicked.push({
        index: q.index,
        clicked: points.length > 0,
        how: 'visual-point',
        labels: hits.map((h) => h.label),
        wantLabels: labels.join(''),
        points,
      });
    }
  }

  return { questions: solved, clicked, nav, shot };
}

/**
 * 视觉翻页：用截图里定位到的「下一题」坐标点击。
 */
async function visualNext(page, nav, opts = {}) {
  const allowSubmit = !!opts.allowSubmit;
  const target = nav?.next || (allowSubmit ? nav?.submit : null);

  if (!target || !target.point) {
    return { clicked: false, kind: '', text: '', reason: nav?.submit && !allowSubmit ? 'only-submit' : 'not-found', point: null };
  }

  const r = await clickPoint(page, target.point, { afterMs: 200 });
  return {
    clicked: r.ok,
    kind: nav.next ? 'next' : 'submit',
    text: target.text,
    reason: r.ok ? '' : 'click-failed',
    point: target.point,
    visual: true,
  };
}

module.exports = {
  VISUAL_PROMPT,
  visualSignature,
  viewportShot,
  readPngSize,
  normToCss,
  normalizeVisualQuestions,
  visualReadPage,
  readFromShot,
  visualSolvePage,
  visualNext,
  clickPoint,
};
