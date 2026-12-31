'use strict';
/**
 * 监测模式（只提示、不动手）。
 *
 * 设计要点：
 *   1. 程序**绝不点击**页面上的任何东西——选答案、翻页都由用户自己操作。
 *   2. 页面一变（DOM 变化 / URL 变化 / 用户滚动）就重新识别，但用
 *      「文本 + 截图哈希」去重，同一页只问一次服务端。
 *   3. 结果浮在页面右下角的小面板里，不挡题目；可拖动、可收起、可关闭。
 *   4. 全程在 content script 里跑，关掉 popup 也继续工作。
 *
 * 这个文件由 popup / background 通过 chrome.scripting.executeScript 注入，
 * 注入后挂在 globalThis.__quizWatcher 上，用 start/stop 控制。
 */

(function () {
  if (globalThis.__quizWatcher) return; // 已经注入过

  const PANEL_ID = '__quiz_watch_panel__';
  const STYLE_ID = '__quiz_watch_style__';

  const state = {
    running: false,
    server: 'http://127.0.0.1:7788',
    intervalMs: 2500,
    withShot: true,
    // 'auto' = 截图 + 网页文本互相补全；'image' = 只认截图（等同图片模式）
    recognizeMode: 'auto',
    // 站点配置：只抽页面里这块（CSS 选择器），空 = 自动
    rootSel: '',
    timer: null,
    busy: false,
    lastKey: '',
    lastAt: 0,
    lastResult: null,
    page: { url: '', title: '' },
    observer: null,
    // 用户手动翻页后立刻重扫：记下最近的指纹
    lastSig: '',
    errorCount: 0,
    // 失败后短暂退避，避免对着同一个坏页面每 2 秒打一次模型
    retryAt: 0,
    // 识别一次就停：成功识别出这一页后不再轮询/观察，浮层保留答案
    once: false,
    // 仅答案模式：浮层只显示题号与答案，隐藏题干/选项/解析
    answerOnly: false,
  };

  /**
   * 把「会自己变的东西」从指纹里抹掉，只留下真正代表题目的文字。
   *
   * 实测考试站的倒计时写法不止一种：26:54 / 26 : 54 / 26分54秒 /
   * 「剩余 26 分钟」/ 数字被拆到多个 span 里（innerText 变成 2 6 : 5 4）。
   * 原来只处理了 \d{1,2}:\d{2}，其它写法每过一秒文本就变一次 →
   * 每轮都被当成「新页面」→ 每 2.5 秒重识别一遍（一次要 8 秒）→
   * 面板就在「识别中…」和「识别失败」之间来回闪。
   */
  function normalizeText(t) {
    return String(t || '')
      // 25:36 / 25 : 36 / 25：36 / 1:02:03 / 2 6 : 5 4
      .replace(/\d(?:\s*\d)*\s*[:：]\s*\d(?:\s*\d)*(?:\s*[:：]\s*\d(?:\s*\d)*)?/g, 'T')
      // 09' 59'' / 09′59″ / 09'59"（超星倒计时：分' 秒''）
      .replace(/\d(?:\s*\d)*\s*['′]\s*\d(?:\s*\d)*\s*['′"″]{1,2}/g, 'T')
      // 26 分 54 秒 / 26分54秒 / 26 分钟
      .replace(/\d+(?:\s*\d)*\s*分\s*\d+(?:\s*\d)*\s*秒/g, 'T')
      .replace(/\d+(?:\s*\d)*\s*分钟?/g, 'T')
      // 剩余 26 秒 / 26秒
      .replace(/\d+(?:\s*\d)*\s*秒/g, 'T');
  }

  /** 两次指纹文本第一处不同的附近片段，写进服务端日志用 */
  function diffHint(a, b) {
    const x = String(a || '');
    const y = String(b || '');
    let i = 0;
    while (i < x.length && i < y.length && x[i] === y[i]) i++;
    const at = Math.max(0, i - 30);
    return ('…' + x.slice(at, i + 50) + '  ⇒  ' + y.slice(at, i + 50) + '…').replace(/\s+/g, ' ');
  }

  /* ---------------- 样式与面板 ---------------- */

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = `
#${PANEL_ID} {
  position: fixed; right: 16px; bottom: 16px; z-index: 2147483646;
  width: 360px; max-height: 62vh; display: flex; flex-direction: column;
  background: rgba(22, 24, 30, .97); color: #e6e8ee;
  border: 1px solid rgba(255,255,255,.14); border-radius: 12px;
  box-shadow: 0 10px 34px rgba(0,0,0,.55);
  font: 13px/1.55 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
  backdrop-filter: blur(8px);
}
#${PANEL_ID} .qw-head {
  display: flex; align-items: center; gap: 8px; padding: 9px 12px;
  border-bottom: 1px solid rgba(255,255,255,.1); cursor: move; user-select: none;
}
#${PANEL_ID} .qw-dot { width: 8px; height: 8px; border-radius: 50%; background: #3fb950; flex: 0 0 auto; }
#${PANEL_ID} .qw-dot.busy { background: #d29922; animation: qw-blink 1s infinite; }
#${PANEL_ID} .qw-dot.err { background: #f85149; }
@keyframes qw-blink { 50% { opacity: .25; } }
#${PANEL_ID} .qw-title { flex: 1; font-weight: 600; font-size: 13px; }
#${PANEL_ID} .qw-btn {
  border: 1px solid rgba(255,255,255,.16); background: rgba(255,255,255,.06);
  color: #cfd3dc; border-radius: 6px; padding: 1px 7px; cursor: pointer;
  font-size: 12px; line-height: 18px;
}
#${PANEL_ID} .qw-btn:hover { background: rgba(255,255,255,.14); color: #fff; }
#${PANEL_ID} .qw-body { overflow-y: auto; padding: 8px 12px 12px; }
#${PANEL_ID} .qw-body::-webkit-scrollbar { width: 8px; }
#${PANEL_ID} .qw-body::-webkit-scrollbar-thumb { background: rgba(255,255,255,.18); border-radius: 4px; }
#${PANEL_ID} .qw-q { padding: 8px 0; border-bottom: 1px dashed rgba(255,255,255,.1); }
#${PANEL_ID} .qw-q:last-child { border-bottom: 0; }
#${PANEL_ID} .qw-stem { color: #d7dbe4; margin-bottom: 5px; word-break: break-word; }
#${PANEL_ID} .qw-ans { color: #3fb950; font-weight: 700; }
#${PANEL_ID} .qw-ans.mid { color: #d29922; }
#${PANEL_ID} .qw-ans.low { color: #f85149; }
#${PANEL_ID} .qw-opt { color: #9aa3b2; padding-left: 4px; }
#${PANEL_ID} .qw-opt.hit { color: #3fb950; font-weight: 600; }
#${PANEL_ID} .qw-reason { color: #8b93a3; font-size: 12px; margin-top: 4px; }
#${PANEL_ID} .qw-meta { color: #6f7787; font-size: 11px; margin-top: 3px; }
#${PANEL_ID} .qw-empty { color: #8b93a3; padding: 10px 0; text-align: center; }
#${PANEL_ID} .qw-badge {
  display: inline-block; font-size: 11px; padding: 0 5px; border-radius: 4px;
  border: 1px solid rgba(122,162,255,.45); color: #7aa2ff; margin-left: 5px;
}
#${PANEL_ID} .qw-review.ok { border-color: rgba(63,185,80,.5); color: #3fb950; }
#${PANEL_ID} .qw-review.warn { border-color: rgba(210,153,34,.5); color: #d29922; }
#${PANEL_ID}.qw-min .qw-body { display: none; }
#${PANEL_ID} .qw-foot {
  padding: 6px 12px; border-top: 1px solid rgba(255,255,255,.1);
  color: #6f7787; font-size: 11px; display: flex; justify-content: space-between; gap: 8px;
}
`;
    (document.head || document.documentElement).appendChild(st);
  }

  function ensurePanel() {
    ensureStyle();
    let el = document.getElementById(PANEL_ID);
    if (el) return el;

    el = document.createElement('div');
    el.id = PANEL_ID;
    el.innerHTML = `
      <div class="qw-head">
        <span class="qw-dot" id="qw-dot"></span>
        <span class="qw-title">选择题监测</span>
        <button class="qw-btn" id="qw-min" title="收起/展开">—</button>
        <button class="qw-btn" id="qw-stop" title="停止监测">停</button>
      </div>
      <div class="qw-body" id="qw-body"><div class="qw-empty">正在识别当前页面…</div></div>
      <div class="qw-foot"><span id="qw-state">监测中</span><span id="qw-time"></span></div>
    `;
    document.documentElement.appendChild(el);

    // 拖动
    const head = el.querySelector('.qw-head');
    let drag = null;
    head.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      const r = el.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      el.style.right = 'auto';
      el.style.bottom = 'auto';
      el.style.left = r.left + 'px';
      el.style.top = r.top + 'px';
      e.preventDefault();
    });
    document.addEventListener(
      'mousemove',
      (e) => {
        if (!drag) return;
        el.style.left = Math.max(0, Math.min(window.innerWidth - 80, e.clientX - drag.dx)) + 'px';
        el.style.top = Math.max(0, Math.min(window.innerHeight - 40, e.clientY - drag.dy)) + 'px';
      },
      true
    );
    document.addEventListener('mouseup', () => { drag = null; }, true);

    el.querySelector('#qw-min').addEventListener('click', () => el.classList.toggle('qw-min'));
    el.querySelector('#qw-stop').addEventListener('click', () => stop());
    return el;
  }

  function removePanel() {
    document.getElementById(PANEL_ID)?.remove();
  }

  function setDot(cls, text) {
    const d = document.getElementById('qw-dot');
    if (d) d.className = 'qw-dot' + (cls ? ' ' + cls : '');
    const s = document.getElementById('qw-state');
    if (s && text) s.textContent = text;
  }

  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /** 复核徽章 + 投票明细（多模型复核过才有）。 */
  function reviewBadge(q) {
    const rv = q && q.review;
    if (!rv) return '';
    const ok = rv.consensus && !rv.viaJudge;
    const label = rv.changed ? '复核改答' : rv.viaJudge ? '复核裁决' : ok ? '复核通过' : '复核存疑';
    const votes = rv.total > 1 ? ` ${rv.agree}/${rv.total}` : '';
    return `<span class="qw-badge qw-review ${ok ? 'ok' : 'warn'}">${label}${votes}</span>`;
  }
  function reviewDetail(q) {
    const rv = q && q.review;
    if (!rv || !rv.votes) return '';
    const items = rv.votes
      .map((v) => `${esc(v.model)}：${esc(v.answer)}${v.primary ? '（主模型）' : ''}`)
      .join(' · ');
    const orig = rv.changed
      ? ` · 原答案 ${esc(rv.originalAnswer)}（${Math.round((rv.originalConfidence || 0) * 100)}%）`
      : '';
    return `<div class="qw-meta">复核投票：${items}${orig}</div>`;
  }

  /** 把文本里的 LaTeX 公式渲染成 HTML（KaTeX），其余部分转义。找不到 KaTeX 时退回纯转义。 */
  function renderTex(text) {
    const s = String(text == null ? '' : text);
    if (typeof katex === 'undefined' || !/[\\$]/.test(s)) return esc(s);
    // $$...$$ 显示公式 / $...$ 行内公式 / \[...\] / \(...\)
    const re = /(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$|\\\[[\s\S]+?\\\]|\\\([^\\\n]+?\\\))/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(s))) {
      out += esc(s.slice(last, m.index));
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
        out += esc(raw);
      }
      last = m.index + raw.length;
    }
    out += esc(s.slice(last));
    return out;
  }

  /* ---------------- 渲染 ---------------- */

  function render(result, meta) {
    const body = document.getElementById('qw-body');
    if (!body) return;
    const t = document.getElementById('qw-time');
    if (t) {
      const seg = meta && meta.segments > 1 ? ` · 整页 ${meta.segments} 屏` : '';
      const cut = meta && meta.truncated ? ` · 已到 ${LONG_MAX_SEGMENTS} 屏上限，后面还有题没拍` : '';
      const u = result && result.usage;
      const tok = u && u.total ? ` · 本次消耗 ${u.total} token（入 ${u.prompt || 0} / 出 ${u.completion || 0}）` : '';
      t.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false }) + seg + cut + tok;
    }

    // 同样的内容不重写 DOM：以前每轮都 innerHTML 全量替换，滚动条位置会跳、
    // 文字会重新排一遍，看着就是闪。
    const html = renderHtml(result, meta);
    if (body._qwHtml === html) return;
    body._qwHtml = html;
    body.innerHTML = html;
  }

  function renderHtml(result, meta) {
    if (!result) {
      return '<div class="qw-empty">识别中…</div>';
    }
    if (!result.ok) {
      return `<div class="qw-empty">${esc(result.error || '没有识别到题目')}</div>`;
    }
    const qs = result.questions || [];
    if (!qs.length) {
      return '<div class="qw-empty">本页没有识别到题目</div>';
    }

    // 仅答案模式：只显示「第 N 题 · 答案 …」，不显示题干/选项/解析
    if (state.answerOnly) {
      return qs
        .map((q, i) => {
          const ans = q.type === 'blank'
            ? renderTex(q.answerText || q.answer || '—')
            : q.type === 'essay'
              ? renderTex(q.answerText || q.answer || '—').replace(/\n/g, '<br>')
              : esc(q.answer || '—') + (q.answerText ? ' · ' + renderTex(q.answerText) : '');
          return `<div class="qw-q"><div class="qw-ans">第 ${i + 1} 题 · 答案 ${ans}</div></div>`;
        })
        .join('');
    }

    return qs
      .map((q, i) => {
        const conf = Math.round((q.confidence || 0) * 100);
        const cls = conf >= 80 ? '' : conf >= 55 ? 'mid' : 'low';
        if (q.type === 'blank') {
          return `<div class="qw-q">
            <div class="qw-stem">${i + 1}. ${renderTex(q.stem)}<span class="qw-badge">填空</span></div>
            <div class="qw-ans ${cls}">答案 ${renderTex(q.answerText || q.answer || '—')}</div>
            ${q.reasoning ? `<div class="qw-reason">${renderTex(q.reasoning)}</div>` : ''}
            <div class="qw-meta">置信度 ${conf}%${meta && meta.cached ? ' · 缓存' : ''}${reviewBadge(q)}</div>
            ${reviewDetail(q)}
          </div>`;
        }
        if (q.type === 'essay') {
          return `<div class="qw-q">
            <div class="qw-stem">${i + 1}. ${renderTex(q.stem)}<span class="qw-badge">大题</span></div>
            <div class="qw-ans ${cls}">${renderTex(q.answerText || q.answer || '—').replace(/\n/g, '<br>')}</div>
            ${q.reasoning ? `<div class="qw-reason">${renderTex(q.reasoning).replace(/\n/g, '<br>')}</div>` : ''}
            <div class="qw-meta">置信度 ${conf}%${meta && meta.cached ? ' · 缓存' : ''}${reviewBadge(q)}</div>
            ${reviewDetail(q)}
          </div>`;
        }
        const picked = String(q.answer || '').toUpperCase().split('');
        const opts = (q.options || [])
          .map((o) => `<div class="qw-opt${picked.includes(o.label) ? ' hit' : ''}">${esc(o.label)}. ${renderTex(o.text)}</div>`)
          .join('');
        return `<div class="qw-q">
          <div class="qw-stem">${i + 1}. ${renderTex(q.stem)}${q.multi ? '<span class="qw-badge">多选</span>' : ''}</div>
          ${opts}
          <div class="qw-ans ${cls}">答案 ${esc(q.answer)}${q.answerText ? ' · ' + renderTex(q.answerText) : ''}</div>
          ${q.reasoning ? `<div class="qw-reason">${renderTex(q.reasoning)}</div>` : ''}
          <div class="qw-meta">置信度 ${conf}%${meta && meta.cached ? ' · 缓存' : ''}${reviewBadge(q)}</div>
          ${reviewDetail(q)}
        </div>`;
      })
      .join('');
  }

  /* ---------------- 取页面内容 ---------------- */

  /**
   * 取页面内容。
   *
   * 优先让 background 用 chrome.scripting.executeScript({allFrames:true}) 读
   * **所有 frame**：考试站（超星、学习通等）普遍把题目放在 iframe 里，而且
   * 常是跨域 iframe —— content script 受同源策略限制读不到（contentDocument
   * 为 null），只有扩展后台能注入进去。这是「经常识别不到题目」的主因。
   *
   * background 不可用时退回页面内的 grabPage（同源 iframe 仍能读到）。
   */
  function askGrab() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'watch-grab', limit: 100000, rootSel: state.rootSel || '' }, (r) => {
          if (chrome.runtime.lastError || !r || !r.ok || !r.page) return resolve(null);
          resolve(r.page);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function grab() {
    const all = await askGrab();
    if (all && all.text && all.text.trim()) return all;

    if (!globalThis.__quizActions) return all || null;
    try {
      return globalThis.__quizActions.grabPage(100000);
    } catch (_) {
      return all || null;
    }
  }

  /**
   * 轻量哈希。
   *
   * 不能用 crypto.subtle：http:// 页面不是安全上下文，content script 里
   * crypto.subtle 是 undefined，会直接抛错。这里用 FNV-1a 双轮拼 64 位，
   * 对「判断两次是不是同一页」足够。
   */
  function hash64(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = (h1 ^ c) >>> 0;
      h1 = (h1 + ((h1 << 1) + (h1 << 4) + (h1 << 7) + (h1 << 8) + (h1 << 24))) >>> 0;
      h2 = (h2 ^ (c + i)) >>> 0;
      h2 = (h2 * 16777619) >>> 0;
    }
    return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).slice(0, 16);
  }

  /**
   * 截图「画面指纹」：把截图缩成 72px 宽的灰度小图，并抹掉浮层所在的矩形。
   *
   * 为什么不用 hash64(整张截图 base64)：
   *   - 真实页面会有 1~8 个像素的渲染噪声（抗锯齿、光标、字体微调），
   *     base64 变一个字节整串哈希就变 → 每轮都当成「新画面」重新识别。
   *   - 这个指纹先缩小再比，噪声被平均掉；只有真正换题/滚动/翻页才会超阈值。
   * 浮层区域（右下角）无论显示还是隐藏都不参与比较：探测截图时浮层是显示着的，
   * 不能再为了截图把它藏起来（藏起来的那两帧就是用户看到的「闪」）。
   */
  const VIS_W = 72;
  const VIS_DIFF_CELLS = 6; // 至少这么多个小格变了才算画面变了

  async function shotVisual(base64) {
    try {
      const img = new Image();
      img.src = 'data:image/png;base64,' + base64;
      await img.decode();
      const W = VIS_W;
      const H = Math.max(1, Math.round((W * img.naturalHeight) / img.naturalWidth));
      const cv = document.createElement('canvas');
      cv.width = W;
      cv.height = H;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, W, H);
      const data = ctx.getImageData(0, 0, W, H).data;
      // 浮层在截图里的像素矩形（截图是设备像素，CSS 是逻辑像素，要按比例换算）。
      // 用「最大可能区域」而不是当前面板的实时大小：面板从「识别中…」变成答案后
      // 会变高，如果每次都按当前矩形屏蔽，指纹就会跟着变（浮层把画面顶动了）。
      // 再并上当前面板的位置（用户可能把面板拖到了别处）。
      const panel = document.getElementById(PANEL_ID);
      let box = null;
      const kx = img.naturalWidth / Math.max(1, window.innerWidth);
      const ky = img.naturalHeight / Math.max(1, window.innerHeight);
      const toGrid = (r) => ({
        x0: Math.floor((r.left * kx * W) / img.naturalWidth) - 1,
        x1: Math.ceil((r.right * kx * W) / img.naturalWidth) + 1,
        y0: Math.floor((r.top * ky * H) / img.naturalHeight) - 1,
        y1: Math.ceil((r.bottom * ky * H) / img.naturalHeight) + 1,
      });
      // 默认位置：右下角，宽 360、高最多 62vh（换算成 CSS 逻辑像素）
      box = toGrid({
        left: window.innerWidth - 16 - 372,
        right: window.innerWidth,
        top: window.innerHeight * 0.38 - 30,
        bottom: window.innerHeight,
      });
      if (panel) {
        const r = panel.getBoundingClientRect();
        const b = toGrid({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
        box.x0 = Math.min(box.x0, b.x0); box.x1 = Math.max(box.x1, b.x1);
        box.y0 = Math.min(box.y0, b.y0); box.y1 = Math.max(box.y1, b.y1);
      }
      const gray = new Uint8Array(W * H);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const p = (y * W + x) * 4;
          let g = Math.round(data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114);
          if (box && x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1) g = 255; // 浮层区：屏蔽
          // 量化到 4 的倍数：±3 以内的渲染噪声不算变化
          gray[y * W + x] = g & ~3;
        }
      }
      return { w: W, h: H, gray };
    } catch (_) {
      return null;
    }
  }

  /** 两个画面指纹差多少格；结构不同（尺寸变了）返回 Infinity */
  function visualDiff(a, b) {
    if (!a || !b || a.w !== b.w || a.h !== b.h) return Infinity;
    let n = 0;
    for (let i = 0; i < a.gray.length; i++) {
      if (Math.abs(a.gray[i] - b.gray[i]) > 24) n++;
    }
    return n;
  }

  /**
   * 截当前视口。
   * content script 自己不能截图，得让 background 帮忙调 captureVisibleTab。
   * 失败不影响主流程（纯文本也能识别）。
   */
  function askShot() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'watch-shot' }, (r) => {
          if (chrome.runtime.lastError || !r || !r.base64) return resolve(null);
          state._lastShotAt = Date.now();
          resolve(r.base64);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  /* ---------------- 长页（同页多题、需要往下滚） ---------------- */

  /**
   * 以前监测只截**当前视口**一张图：当所有题排在同一页、需要向下滚动时，
   * 屏幕外的题永远看不到（用户反馈「只能选到屏幕上的，不能下滑」）。
   *
   * 现在：确定要识别时，把整页逐屏拍下来（相邻屏重叠一段，避免题目正好被切断），
   * 多张图一起送给 /api/watch（服务端 recognizeFromScreenshots 会逐张识别并合并），
   * 拍完滚回用户原来的位置。**只滚动、不点击**。
   */
  const LONG_MAX_SEGMENTS = 30; // 最多拍这么多屏，防止超长页无限识别（v1.6.6 由 12 提到 30）
  const LONG_SAME_RETRIES = 3; // 同一帧重试次数（慕课懒加载/重排时会短暂停在同一帧）
  const LONG_OVERLAP = 160; // 相邻两屏重叠的 CSS 像素
  const SHOT_GAP_MS = 600; // captureVisibleTab 每秒最多 2 次，留点余量

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 等两帧 + 一小段时间让滚动后的布局/懒加载稳定（后台标签页 rAF 会停，所以带超时兜底） */
  async function settle(ms = 140) {
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      try { requestAnimationFrame(() => requestAnimationFrame(fin)); } catch (_) { fin(); }
      setTimeout(fin, 160);
    });
    await sleep(ms);
  }

  async function waitShotQuota() {
    const wait = SHOT_GAP_MS - (Date.now() - (state._lastShotAt || 0));
    if (wait > 0) await sleep(wait);
  }

  async function shotWithRetry() {
    await waitShotQuota();
    let s = await askShot();
    if (!s) {
      // 可能刚好撞上限速，稍等再试一次
      await sleep(450);
      s = await askShot();
    }
    return s;
  }

  /**
   * 找到真正在滚的东西：大多数页面滚的是 window；
   * 有些考试站把题目放在 overflow:auto 的容器里，这时滚 window 没用。
   * 返回 { win, el, top, client, height } 或 null（页面不可滚动）。
   */
  function pickScroller() {
    const de = document.documentElement;
    const vh = window.innerHeight || 0;
    const vw = window.innerWidth || 0;
    const doc = document.scrollingElement || de;
    const winH = Math.max(doc ? doc.scrollHeight || 0 : 0, de ? de.scrollHeight || 0 : 0, document.body ? document.body.scrollHeight || 0 : 0);
    if (winH > vh + 40) return { win: true, el: null, top: window.scrollY || doc.scrollTop || 0, client: vh, height: winH };
    let best = null;
    let nodes = [];
    try { nodes = document.querySelectorAll('div,main,section,article,ul,ol'); } catch (_) { return null; }
    for (const el of nodes) {
      try {
        if (el.closest && el.closest('#' + PANEL_ID)) continue;
        const ch = el.clientHeight;
        const sh = el.scrollHeight;
        // 只认「主要内容区」：太小的滚动盒子（侧栏、答题卡、聊天框）不是题目容器
        if (ch < Math.max(240, vh * 0.45) || sh <= ch + 40) continue;
        if (vw && el.clientWidth < vw * 0.35) continue;
        const oy = getComputedStyle(el).overflowY;
        if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
        if (!best || sh - ch > best.height - best.client) best = { win: false, el, top: el.scrollTop, client: ch, height: sh };
      } catch (_) {}
    }
    return best;
  }

  /** 当前页是不是长页（需要向下滚动才能看全） */
  function isLongPage() {
    try {
      // 用 pickScroller：既认整页滚动（window），也认 overflow:auto 的题目容器
      // （有些考试站滚的是容器不是 window，只查 scrollHeight 会漏掉它们）。
      return !!pickScroller();
    } catch (_) {
      return false;
    }
  }

  function scrollerHeight(sc) {
    if (!sc.win) return sc.el.scrollHeight;
    const doc = document.scrollingElement || document.documentElement;
    return Math.max(doc.scrollHeight || 0, document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight || 0 : 0);
  }

  function setScrollTop(sc, top) {
    if (sc.win) {
      const doc = document.scrollingElement || document.documentElement;
      try { doc.scrollTop = top; } catch (_) {}
      window.scrollTo(0, top);
    } else {
      sc.el.scrollTop = top;
    }
  }

  /** 读回当前真正的滚动位置：有些站点滚动会被应用拦截/重渲染，不能只看设了多少 */
  function readScrollTop(sc) {
    if (sc.win) {
      const doc = document.scrollingElement || document.documentElement;
      return Math.max(window.scrollY || 0, doc ? doc.scrollTop || 0 : 0);
    }
    return sc.el.scrollTop || 0;
  }

  /**
   * 每道题的容器（含 ≥2 个选项输入的最近祖先，再向上爬到「输入数量不再变化」的
   * 最高一层，即题目卡片）。返回视口坐标里的 {top,bottom}，按 top 升序。
   * 没有可识别的题块（比如输入框都塞在同一个大容器里）时返回 []，调用方退回固定步长。
   */
  function questionBoxes(sc) {
    // 顶层文档 + 同源 iframe 里的输入框都算（很多考试站把题目放在 iframe 里）。
    const docs = [];
    const walk = (doc, depth) => {
      if (!doc || depth > 3) return;
      docs.push(doc);
      let frames = [];
      try { frames = Array.from(doc.querySelectorAll('iframe,frame')); } catch (_) { return; }
      for (const f of frames) {
        let sub = null;
        try { sub = f.contentDocument; } catch (_) { sub = null; }
        if (sub) walk(sub, depth + 1);
      }
    };
    walk(document, 0);
    const out = [];
    const boxes = new Set();
    for (const doc of docs) {
      let all = [];
      try { all = Array.from(doc.querySelectorAll('input[type=radio],input[type=checkbox]')); } catch (_) { continue; }
      if (!all.length) continue;
      const countIn = (el) => {
        let n = 0;
        for (const x of all) if (el.contains(x)) n++;
        return n;
      };
      for (const input of all) {
        let el = input.parentElement;
        let groupCount = 0;
        // 向上找到第一个含 ≥2 个输入的祖先（选项组）
        while (el && el !== doc.body) {
          const n = countIn(el);
          if (n >= 2) { groupCount = n; break; }
          el = el.parentElement;
        }
        if (!el || !groupCount || groupCount > 12) continue;
        // 继续向上：只要父节点包含的输入数量没变，就还属于同一道题
        let cur = el;
        while (cur.parentElement && cur.parentElement !== doc.body) {
          const n = countIn(cur.parentElement);
          if (n !== groupCount) break;
          cur = cur.parentElement;
        }
        boxes.add(cur);
      }
    }
    for (const el of boxes) {
      try {
        const r = el.getBoundingClientRect();
        if (r.width <= 2 || r.height <= 2) continue;
        // 在 iframe 里：换算到顶层视口坐标（逐层累加 iframe 的位置）
        let top = r.top;
        let bottom = r.bottom;
        let w = el.ownerDocument.defaultView;
        while (w && w !== window) {
          let fe = null;
          try { fe = w.frameElement; } catch (_) { fe = null; }
          if (!fe) break;
          const fr = fe.getBoundingClientRect();
          top += fr.top;
          bottom += fr.top;
          w = w.parent;
        }
        out.push({ top, bottom, h: bottom - top });
      } catch (_) {}
    }
    out.sort((a, b) => a.top - b.top);
    return out;
  }

  /**
   * 视口顶部被 sticky/fixed 顶栏盖住多少像素。
   * 不扣掉这一块的话，题目会被「对齐」到顶栏底下，等于又被挡掉半道题。
   */
  function topInset(sc) {
    const vh = window.innerHeight || 0;
    const vw = window.innerWidth || 0;
    const viewTop = sc.win ? 0 : Math.max(0, sc.el.getBoundingClientRect().top);
    let inset = 0;
    let els = [];
    try { els = Array.from(document.querySelectorAll('body *')); } catch (_) { return 0; }
    for (const el of els) {
      try {
        if (el.closest && el.closest('#' + PANEL_ID)) continue;
        const st = getComputedStyle(el);
        if (st.position !== 'fixed' && st.position !== 'sticky') continue;
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) < 0.05) continue;
        const r = el.getBoundingClientRect();
        if (r.width < vw * 0.3 || r.height < 4 || r.height > vh * 0.4) continue;
        if (r.top <= viewTop + 2 && r.bottom > viewTop + 2) inset = Math.max(inset, r.bottom - viewTop);
      } catch (_) {}
    }
    return Math.round(inset);
  }

  /**
   * 长页：把整个可滚动区域逐屏拍下来。
   * 单屏页面返回 null（走原来的单图路径）。
   * 拍完一定滚回用户原来的位置（try/finally）。
   *
   * v1.6.2：分屏不再按固定步长切，而是「下一屏从第一道被切断的题的开头开始」。
   * 旧做法（步长 = 视口 − 160px）会在任意位置切断题目：实测 9 屏里每屏上下都在切题，
   * 模型拿到半道题只能瞎猜（选项缺失、答案错、同一题被当成两题）。
   * 现在保证每道题至少在一屏里是完整的（除非它比视口还高，那种只能固定步长往下翻）。
   */
  async function captureLongPage() {
    const sc = pickScroller();
    if (!sc) return null;
    let height = sc.height;
    const step = Math.max(200, sc.client - Math.min(LONG_OVERLAP, Math.round(sc.client * 0.3)));
    const startTop = sc.top;
    const shots = [];
    let aligned = 0;
    let stuck = false;
    let sameShots = 0;
    const allSeen = new Set(); // 已经完整入镜过的题（文档坐标 top:bottom）
    let y = 0;
    let seg = 0; // 循环变量放到外面：跑满 LONG_MAX_SEGMENTS 仍未到页底 → 标记「没拍完」
    try {
      for (; seg < LONG_MAX_SEGMENTS; seg++) {
        const maxTop = Math.max(0, height - sc.client);
        if (y > maxTop) y = maxTop;
        setScrollTop(sc, y);
        await settle();
        let actual = readScrollTop(sc);
        if (Math.abs(actual - y) > 3) {
          // 第一次没滚到位：可能被重渲染/平滑滚动打断，再设一次
          setScrollTop(sc, y);
          await settle();
          actual = readScrollTop(sc);
        }
        if (Math.abs(actual - y) > 3) {
          // 有的站点滚动后会把位置弹回去/被重渲染打断：多等一会儿再设几次
          let ok = false;
          for (let k = 0; k < 3; k++) {
            await settle(200);
            setScrollTop(sc, y);
            await settle();
            actual = readScrollTop(sc);
            if (Math.abs(actual - y) <= 3) { ok = true; break; }
          }
          if (!ok) {
            stuck = true;
            if (shots.length) break; // 滚不动了：别把同一屏重复送 12 遍
          }
        }
        let s = await shotWithRetry();
        // 画面和上一屏完全一样：**不一定是到底了**。
        // 实测慕课长页滚到第 7 屏时，懒加载/MathJax 重排还没画完，这一帧和上一帧
        // 一模一样（8 张图里最后两张哈希相同）→ 旧逻辑直接 break，后面 3 题全漏。
        // 先重试几次（越等越久），并顺手看看页面高度有没有被懒加载撑长。
        let sameTries = 0;
        while (s && shots.length && hash64(s) === hash64(shots[shots.length - 1]) && sameTries < LONG_SAME_RETRIES) {
          sameTries++;
          sameShots++;
          await settle(250 * sameTries);
          const hNow = scrollerHeight(sc);
          if (hNow > height) height = hNow;
          // 有些站点滚动后会把位置弹回：重新设一次目标位置再拍
          if (Math.abs(readScrollTop(sc) - y) > 3) { setScrollTop(sc, y); await settle(120); }
          actual = readScrollTop(sc);
          s = await shotWithRetry();
        }
        if (s) {
          if (shots.length && hash64(s) === hash64(shots[shots.length - 1])) {
            // 重试后还是同一帧：高度没变才是真的滚不动/到底了
            sameShots++;
            const hNow = scrollerHeight(sc);
            if (hNow > height) height = hNow;
            else break;
          } else {
            shots.push(s);
          }
        }
        const h2 = scrollerHeight(sc);
        if (h2 > height) height = h2; // 懒加载：滚下去后页面变长了
        if (actual + sc.client >= height - 2) {
          // 到底了也可能只是「暂时到底」：懒加载常常要过一会儿才把后面的题插进来
          let grew = false;
          for (let k = 0; k < 4; k++) {
            await settle(200);
            const h3 = scrollerHeight(sc);
            if (h3 > height) { height = h3; grew = true; break; }
          }
          if (!grew) break;
        }

        // 下一屏：让第一道「没完整露出」的题正好从顶栏下方开始
        const boxes = questionBoxes(sc);
        const inset = topInset(sc);
        const viewTop = sc.win ? 0 : sc.el.getBoundingClientRect().top;
        const visBottom = viewTop + sc.client;
        const safeTop = viewTop + inset + 4;
        // 记下这一屏里「完整露出」的题（用文档坐标），全部题都至少完整入镜一次后
        // 就不必再往下滚（页面底部常常只有留白，多拍一屏就多花一次视觉模型的钱）。
        for (const b of boxes) {
          const absTop = actual + (b.top - viewTop);
          const absBottom = actual + (b.bottom - viewTop);
          if (absTop >= actual + (safeTop - viewTop) - 2 && absBottom <= actual + sc.client + 2) allSeen.add(absTop + ':' + absBottom);
        }
        if (boxes.length && boxes.every((b) => {
          const absTop = actual + (b.top - viewTop);
          const absBottom = actual + (b.bottom - viewTop);
          return allSeen.has(absTop + ':' + absBottom);
        })) break; // 所有题都已完整入镜

        // 优先「对齐到题边界」：从本屏底部之前第一道没完整露出的题开始。
        // 如果这么切走的距离太小（会原地踏步），再退而求其次：找**屏内任何**一道
        // 没完整露出的题（顶部被顶栏切掉的那道也行），让它当下一屏的第一道题。
        const minAdv = Math.max(80, Math.round(sc.client * 0.25));
        let delta = 0;
        for (const b of boxes) {
          if (b.bottom <= safeTop + 2) continue;
          if (b.top >= safeTop - 2 && b.bottom <= visBottom + 2) continue;
          if (b.top > safeTop + 2) delta = b.top - safeTop;
          else delta = 0;
          break;
        }
        if (!(delta > minAdv)) {
          // 兜底：挑一道「开始位置在本屏内、但没完整露出」的题（通常是底部被切的那道）
          for (const b of boxes) {
            if (b.top <= safeTop + 2) continue;
            if (b.bottom <= visBottom + 2) continue; // 完整露出的不要
            if (b.top >= visBottom) continue; // 在屏外，先别管
            if (b.top - safeTop > minAdv) { delta = b.top - safeTop; break; }
          }
        }
        let nextY;
        if (delta > minAdv) { nextY = actual + delta; aligned++; }
        else nextY = actual + step;
        nextY = Math.min(nextY, Math.max(0, height - sc.client));
        if (nextY <= actual + 2) break;
        y = nextY;
      }
    } finally {
      setScrollTop(sc, startTop);
      await settle(60);
    }
    state._long = { segments: shots.length, height, client: sc.client, startTop, aligned, stuck, sameShots, truncated: seg >= LONG_MAX_SEGMENTS };
    return shots.length ? shots : null;
  }

  /**
   * 截「不含我们浮层」的可见区截图。
   *
   * 为什么要藏：captureVisibleTab 拍的是整个可见区，我们自己的答案面板也在
   * 里面。面板上有时间、状态文字（「识别中…」），每轮都变 → 截图哈希每轮都变
   * → 缓存永远不命中 → 每 2.5 秒重识别一遍（一次 10~30 秒）。而且面板上的
   * 答案文字还会被当成题目内容喂给模型。慕课实测就是这个现象。
   *
   * 注意：这个函数会真的把浮层藏起来两帧，**只在真要送模型识别时用一次**。
   * 平时每 2.5 秒的「画面有没有变」探测不能调它 —— 那就是用户看到的「闪」。
   */
  async function askShotHidden() {
    const panel = document.getElementById(PANEL_ID);
    state._hiddenShots = (state._hiddenShots || 0) + 1;
    if (panel) panel.style.visibility = 'hidden';
    try {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      // 给测试留的可观测标记：截图那一刻浮层确实是隐藏的
      state._hiddenSeen = !!panel && getComputedStyle(panel).visibility === 'hidden';
      return await askShot();
    } finally {
      if (panel) panel.style.visibility = '';
      state._hiddenRestored = !panel || getComputedStyle(panel).visibility !== 'hidden';
    }
  }

  /**
   * 不碰 DOM，把截图里浮层所在的矩形涂白，得到「送模型用」的干净截图。
   * 和 askShotHidden 效果等价（模型看不到浮层文字），但浮层永远不会消失/闪烁。
   */
  async function maskShot(base64) {
    try {
      const img = new Image();
      img.src = 'data:image/png;base64,' + base64;
      await img.decode();
      const cv = document.createElement('canvas');
      cv.width = img.naturalWidth;
      cv.height = img.naturalHeight;
      const ctx = cv.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const panel = document.getElementById(PANEL_ID);
      if (panel) {
        const r = panel.getBoundingClientRect();
        const kx = img.naturalWidth / Math.max(1, window.innerWidth);
        const ky = img.naturalHeight / Math.max(1, window.innerHeight);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(Math.floor(r.left * kx) - 4, Math.floor(r.top * ky) - 4, Math.ceil(r.width * kx) + 8, Math.ceil(r.height * ky) + 8);
      }
      return String(cv.toDataURL('image/png')).split(',')[1] || null;
    } catch (_) {
      return null;
    }
  }

  /**
   * 让 background 记住「这个标签页正在监测」，这样关掉 popup 后
   * 点扩展图标能知道要显示「停止」而不是「开始」。
   */
  function reportState(on) {
    try {
      chrome.runtime.sendMessage(
        {
          type: 'watch-state',
          on: !!on,
          url: location.href,
          // 整页跳转后 content script 会被销毁，background 靠这些参数在新页面重新注入
          opts: { server: state.server, withShot: state.withShot, intervalMs: state.intervalMs, recognizeMode: state.recognizeMode, rootSel: state.rootSel || '', once: !!state.once },
        },
        () => void chrome.runtime.lastError
      );
    } catch (_) {}
  }

  /**
   * 带超时 + 重试的 POST /api/watch。
   *
   * 之前直接 fetch 没有任何保护：
   *   - 服务端卡住时请求会一直挂着，监测面板永远停在「识别中」；
   *   - 偶发的 Failed to fetch（服务端 keep-alive 刚好断开、服务刚重启）
   *     直接把面板打成「连接失败」，哪怕下一秒服务就恢复了。
   * 所以这里：单次最多等 120 秒（模型识别通常 5~20 秒），失败隔 800ms 再试一次，
   * 仍然失败才把错误抛给面板显示。
   */
  /**
   * content script 里有没有扩展运行时（chrome.runtime）。
   * 正常通过 popup/background 注入时一定有；单测里用 addScriptTag 直接注入
   * 到页面主世界时没有，这时只能走直连。
   */
  function hasExtensionRuntime() {
    try {
      return typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.id;
    } catch (_) {
      return false;
    }
  }

  /**
   * 让 background（扩展自己的源）代发 POST /api/watch。
   *
   * 为什么不能直接 fetch：content script 的 fetch 用的是**页面自己的源**。
   * Chrome/Edge 的本地网络访问（Local Network Access）策略会拦住
   * 「公网页面 → 127.0.0.1」的请求——实测在 mphylab.tongji.edu.cn 上
   * content script 直接 fetch 127.0.0.1:7788 得到 Failed to fetch，
   * 服务端日志一条都没有；而扩展页面（popup）fetch 同一个地址是 200。
   * background 是扩展的源，manifest 里声明了 host_permissions
   * http://127.0.0.1/*，由它 fetch 不受页面策略限制。
   */
  function postViaBackground(payload) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (fn, v) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(v);
      };
      timer = setTimeout(() => finish(reject, new Error('服务端 300 秒没有响应')), 300000);
      try {
        chrome.runtime.sendMessage({ type: 'watch-post', server: state.server, payload }, (r) => {
          const lastErr = chrome.runtime.lastError;
          if (lastErr) return finish(reject, new Error(lastErr.message || '后台转发失败'));
          if (!r) return finish(reject, new Error('后台没有响应'));
          if (!r.ok) return finish(reject, new Error(r.error || '服务端返回 HTTP ' + (r.status || '?')));
          finish(resolve, r.data);
        });
      } catch (e) {
        finish(reject, e);
      }
    });
  }

  /** 直连 fetch（带超时 + 重试一次）。只在没有扩展运行时 / 后台转发失败时用。 */
  async function postDirect(payload) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 300000) : null;
      try {
        const res = await fetch(state.server + '/api/watch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (!res.ok) throw new Error('服务端返回 HTTP ' + res.status);
        return await res.json();
      } catch (e) {
        lastErr = e;
        if (e && e.name === 'AbortError') lastErr = new Error('服务端 300 秒没有响应');
        if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw lastErr || new Error('请求失败');
  }

  async function postWatch(payload) {
    // 在扩展环境里一律优先让 background 转发（扩展源不受页面 LNA 限制）。
    if (hasExtensionRuntime()) {
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await postViaBackground(payload);
        } catch (e) {
          lastErr = e;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
        }
      }
      // 后台转发也不通（例如扩展刚更新、service worker 正在重启）：再直连试一次。
      try {
        return await postDirect(payload);
      } catch (_) {
        throw lastErr || new Error('请求失败');
      }
    }
    return await postDirect(payload);
  }

  /* ---------------- 主循环 ---------------- */

  async function tick(force) {
    if (!state.running) return;
    if (state.busy) { state._again = state._again || !!force; return; }
    state.busy = true;
    let curSig = '';
    try {
      const page = await grab();
      if (!page) {
        setDot('err', '无法读取页面');
        return;
      }
      state.page = { url: page.url, title: page.title };

      const imageMode = String(state.recognizeMode || 'auto') === 'image';
      // 倒计时（25:36 → 25:35、26分54秒 → 26分53秒）每秒都在变，不能让它算进指纹，
      // 否则每 2 秒都会当成「新页面」重新识别一遍，既费钱又拖慢翻页响应。
      // 整段文本都参与指纹（以前只取前 6000 字，题目排得靠后、或前面有固定公告时，
      // 后面的题目换了也看不出来）。用哈希压成定长，比较起来一样快。
      const sigText = normalizeText(page.text);
      const cheapSig = String(page.url) + '|' + hash64(sigText);
      curSig = cheapSig;
      // 只有「上一次是成功的」才能用指纹挡掉；上一次失败了必须重试（带退避），
      // 否则面板会永远卡在「识别失败」。
      const lastGood = !!(state.lastResult && state.lastResult.ok);
      const waitingRetry = !force && !lastGood && Date.now() < state.retryAt;

      // auto 模式：DOM 文本变了才需要重新识别，先用便宜的指纹挡掉没变的轮次。
      // image 模式不能这样挡：canvas 翻页时 DOM 文本一个字节都不变，
      // 必须靠截图哈希来判断「画面变了没」，否则用户翻页后程序毫无反应。
      if (!imageMode && !force && cheapSig === state.lastSig && (lastGood || waitingRetry)) {
        state.busy = false;
        return;
      }

      let shot = null;
      let vis = null;
      let rawHash = '';
      if (state.withShot) {
        // 截图时**不隐藏浮层**：隐藏浮层的那两帧就是用户看到的「闪」。
        // 浮层区域在下面的画面指纹里被屏蔽，送模型的图再单独截一张隐藏的。
        shot = await askShot();
        if (shot) {
          vis = await shotVisual(shot);
          // 用缩略灰度图算哈希，而不是 hash64(整张 base64)：页面渲染噪声
          // （1~8 个像素的抖动）会让整串 base64 变一个字节、哈希全变。
          rawHash = vis ? hash64(Array.from(vis.gray).join(',')) : hash64(shot);
        }
      }
      // 画面到底变没变：必须用带容差的 visualDiff 比，不能用哈希相等。
      // 实测同一道题的两帧 72px 灰度图有 100~250 格差 1~17 个灰度值
      // （抗锯齿/光标/字体微调），哈希一字节不同就全变 → 每轮都当成新画面
      // 重识别（一次 15~20 秒）→ 面板在「识别中」和答案之间闪。
      // visualDiff 要求至少 VIS_DIFF_CELLS 格差 >24 才算换了画面。
      const shotChanged = !vis || !state.lastVis || visualDiff(state.lastVis, vis) >= VIS_DIFF_CELLS;
      // 没换画面就沿用上一次被接受的哈希，保证 sig / key 稳定。
      const shotHash = shotChanged ? rawHash : (state.lastShotHash || rawHash);
      // image 模式把画面指纹也算进指纹：canvas 翻页时 DOM 文本不变，只有画面变了
      const sig = imageMode ? cheapSig + '|' + shotHash : cheapSig;

      if (!force && sig === state.lastSig && (lastGood || waitingRetry)) {
        state.busy = false;
        return;
      }
      // 这一帧被接受（要送去识别）：记下它作为下一次比较的基准。
      // 只在确定「要识别」时才更新，否则噪声帧会把基准一点点带跑。
      if (vis) { state.lastVis = vis; state.lastShotHash = rawHash; }

      if (imageMode && !shot) {
        setDot('err', '只认截图但截不到图');
        render({ ok: false, error: '识别方式是「只认截图」，但当前页面截不到图。请勾上「附带截图识图」，或换回「截图 + 网页文本」。' });
        state.lastSig = sig;
        state.lastResult = { ok: false, error: '只认截图但截不到图' };
        state.retryAt = Date.now() + 5000;
        return;
      }

      const key = hash64(String(page.url) + '|' + (state.recognizeMode || 'auto') + '|' + shotHash + '|' + hash64(String(page.text)));

      if (!force && key === state.lastKey && lastGood) {
        state.lastSig = sig;
        if (state.lastResult.ok) {
          setDot('', '监测中');
          render(state.lastResult, { cached: false });
        } else {
          setDot('err', '识别失败');
          render(state.lastResult);
        }
        return;
      }

      // 长页（同页多题、需要向下滚）：确定要识别了才滚动分段拍，
      // 平时不滚（每 2.5 秒滚一次会把用户的滚动条抢走）。
      let longShots = null;
      let longKey = '';
      let longParts = null;
      // 只有「需要滚动才看得全」的页面才分段拍；一屏就能放下的页面不再白滚一遍
      // （以前不管页面多高都会先滚动拍一遍，再拿 longShots.length 判断，等于白白
      // 多耗 1~2 秒、还闪一下滚动条）。
      if (state.withShot && !state._noLong && isLongPage()) {
        longShots = await captureLongPage();
      }
      if (longShots && longShots.length > 1) {
        const parts = [];
        for (const s of longShots) {
          const v = await shotVisual(s);
          parts.push(v ? hash64(Array.from(v.gray).join(',')) : hash64(s));
        }
        longParts = parts;
        longKey = hash64(key + '|long|' + parts.join(','));
        if (!force && longKey === state.lastLongKey && lastGood) {
          state.lastSig = sig;
          state.lastKey = key;
          return;
        }
      }

      // 指纹为什么变了？给服务端日志留一条线索（第一处差异附近的文字）
      const changeHint = state._lastSigText && state._lastSigText !== sigText
        ? diffHint(state._lastSigText, sigText)
        : '';
      state._lastSigText = sigText;

      // 真要送去识别时，才把浮层从截图里涂掉（不碰页面 DOM，浮层不会闪）。
      // 注意：现在才把状态点切成「识别中」（以前在截图前就切了，每轮黄色闪烁一下）。
      // 已经识别出答案、只是用户翻到了下一页时，答案区先保留上一页的，等新答案回来直接替换，
      // 中间不插一帧「识别中…」——那正是用户看到的闪。
      setDot('busy', '识别中…');
      if (force || !lastGood) render(null);
      let shotForModel = shot;
      if (state.withShot && shot) {
        const masked = await maskShot(shot);
        if (masked) shotForModel = masked;
      }

      // 长页：把每一段截图都送去识别（服务端逐张转录后按题干去重合并）
      let images = shotForModel ? [{ base64: shotForModel, mime: 'image/png' }] : [];
      let reusedShots = 0;
      if (longShots && longShots.length > 1) {
        // 长页里没变的屏：直接复用上次遮罩好的图片（不用再解码/编码 canvas），
        // 服务端按图片哈希命中单屏缓存，不会重新调模型。
        const prev = state._longVis || [];
        const prevMasked = state._longMasked || [];
        const partsNow = longParts || [];
        const sameLayout = prev.length === partsNow.length;
        // 浮层被拖动过的话，旧遮罩图涂白的位置就不对了（面板会露进图里），不能复用
        let rectNow = '';
        try {
          const pl = document.getElementById(PANEL_ID);
          if (pl) {
            const r = pl.getBoundingClientRect();
            rectNow = [r.left, r.top, r.width, r.height].map((n) => Math.round(n)).join(',');
          }
        } catch (_) {}
        const sameRect = rectNow && rectNow === state._longMaskRect;
        if (!sameRect) state._longMasked = null;
        images = [];
        for (let i = 0; i < longShots.length; i++) {
          const same = sameLayout && sameRect && prev[i] === partsNow[i] && prevMasked[i];
          if (same) {
            images.push({ base64: prevMasked[i], mime: 'image/png' });
            reusedShots++;
            continue;
          }
          let b = longShots[i];
          const m = await maskShot(b);
          if (m) b = m;
          images.push({ base64: b, mime: 'image/png' });
        }
        state._longVis = partsNow;
        state._longMasked = images.map((x) => x.base64);
        state._longMaskRect = rectNow;
        if (reusedShots) setDot('busy', `识别中…（复用 ${reusedShots} 屏）`);
      }

      const res = await postWatch({
        url: page.url,
        title: page.title,
        text: page.text,
        shotHash,
        recognizeMode: state.recognizeMode || 'auto',
        images,
        changeHint,
      });
      const out = res;

      state.lastKey = key;
      state.lastLongKey = longKey || '';
      state.lastSig = sig;
      state.lastResult = out;

      if (out.ok) {
        state.errorCount = 0;
        state.retryAt = 0;
        setDot('', '监测中');
        render(out, { cached: false, segments: images.length, truncated: !!(state._long && state._long.truncated) });
        if (state.once) {
          // 识别一次就停：保留浮层显示答案，但不再轮询/观察，也不再自动续页
          halt(true);
          setDot('', '已识别一次 · 已停止');
          const tt = document.getElementById('qw-time');
          if (tt) tt.textContent = (tt.textContent || '') + ' · 识别一次就停';
          return;
        }
      } else {
        // 失败：保留 lastSig（页面变了要立刻重试），但退避一段时间，
        // 免得对着一个识别不出的页面每 2 秒打一次模型。
        state.errorCount++;
        state.retryAt = Date.now() + Math.min(30000, 4000 * Math.pow(2, Math.min(4, state.errorCount - 1)));
        setDot('err', '识别失败');
        render(out);
      }
    } catch (e) {
      state.errorCount++;
      // 只有「正在看这一页」时才清指纹；如果页面已经换了（用户翻页了），
      // 新指纹不能继承这次失败，否则新页面会被退避挡住。
      if (state.lastSig === curSig) state.lastSig = '';
      state.lastResult = { ok: false, error: e.message };
      state.retryAt = Date.now() + Math.min(30000, 4000 * Math.pow(2, Math.min(4, state.errorCount - 1)));
      setDot('err', '连接失败');
      render({ ok: false, error: '连不上本地服务（' + state.server + '）：' + e.message + '。请确认已运行 node server.js；服务恢复后会自动重试。' });
    } finally {
      state.busy = false;
      // 模型识别期间用户又翻了页：忙完立刻补一次，不用等下一轮定时器
      if (state._again && state.running) {
        const f = state._again;
        state._again = false;
        setTimeout(() => tick(f), 60);
      }
    }
  }

  function watchDom() {
    try {
      state.observer = new MutationObserver(() => {
        // DOM 频繁变化（倒计时、动画）时防抖
        clearTimeout(state._debounce);
        state._debounce = setTimeout(() => tick(false), 900);
      });
      state.observer.observe(document.documentElement, { childList: true, subtree: true, characterData: false });
    } catch (_) {}

    // 用户自己翻页常常是整页跳转或路由切换，定时兜底
    let lastHref = location.href;
    state._hrefTimer = setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        state.lastSig = '';
        // 路由切换后旧基准不再代表当前画面，清掉让新页面重新比较
        state.lastVis = null;
        state.lastShotHash = '';
        tick(true);
      }
    }, 1200);
  }

  function start(opts) {
    if (state.running) {
      if (opts) Object.assign(state, opts);
      tick(true);
      return { ok: true, already: true };
    }
    Object.assign(state, opts || {});
    state.once = !!(opts && opts.once);
    state.answerOnly = !!(opts && opts.answerOnly);
    // 「只认截图」必须有截图，否则什么都识别不出来
    if (String(state.recognizeMode || 'auto') === 'image' && !state.withShot) state.withShot = true;
    state.running = true;
    state.lastKey = '';
    state.lastSig = '';
    state.lastVis = null;
    state.lastShotHash = '';
    state.lastLongKey = '';
    state._long = null;
    state._longVis = null;
    state._longMasked = null;
    state.lastResult = null;
    state._lastSigText = '';
    state.retryAt = 0;
    state.errorCount = 0;
    ensurePanel();
    setDot('busy', '启动中…');
    watchDom();
    reportState(true);
    tick(true);
    state.timer = setInterval(() => tick(false), Math.max(1200, Number(state.intervalMs) || 2500));
    return { ok: true };
  }

  /** 停止轮询与观察；keepPanel=true 时保留浮层（「识别一次就停」用，答案留在页面上） */
  function halt(keepPanel) {
    state.running = false;
    clearInterval(state.timer);
    clearInterval(state._hrefTimer);
    clearTimeout(state._debounce);
    state.timer = null;
    state._hrefTimer = null;
    state._debounce = null;
    try { state.observer?.disconnect(); } catch (_) {}
    state.observer = null;
    if (!keepPanel) removePanel();
    reportState(false);
  }

  function stop() {
    halt(false);
    return { ok: true };
  }

  globalThis.__quizWatcher = { start, stop, tick, normalizeText, diffHint, hash64, askShot, askShotHidden, maskShot, shotVisual, visualDiff, captureLongPage, pickScroller, questionBoxes, topInset, get running() { return state.running; }, state };
})();
