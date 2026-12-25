'use strict';
/**
 * 逐 frame 读取页面内容。
 *
 * 为什么单独一个文件：考试站（超星、学习通等）把题目放在 **iframe** 里，
 * 而且常常是跨域 iframe。content script 受同源策略限制读不到
 * （contentDocument 为 null），只有扩展后台能用
 * chrome.scripting.executeScript({ allFrames: true }) 注入到每个 frame。
 *
 * 两个出口：
 *   - background.js 用 importScripts() 载入，把 readFrame 作为 func 传给
 *     executeScript（函数源码会被序列化，所以必须自包含、不引用外部变量）。
 *   - 测试用 require() 载入，在 Playwright 的每个 frame 里 evaluate 同一个函数，
 *     这样验证的就是生产代码本身，而不是另写一份。
 *
 * 注意：readFrame 里**不能**引用本文件里的任何其他变量/函数，
 * 否则注入后会 ReferenceError。
 */

/**
 * 读取**当前 frame 自己的**文档（不递归子 frame，避免文字重复）。
 * @param {number} n 文本截断长度
 */
function readFrame(n, rootSel) {
  const limit = Number(n) || 100000;
  // 浮层/样式是我们自己注入的，绝不能混进「页面文本」里当题目送去识别
  const bad = 'script,style,noscript,svg,iframe,canvas,#__quiz_watch_panel__,#__quiz_watch_style__';
  const body = document.body || document.documentElement;
  let text = '';

  if (body) {
    const clone = body.cloneNode(true);
    const doc = clone.ownerDocument;

    // —— 公式还原（慕课/考试站大量使用 MathJax、KaTeX 渲染数学公式）——
    // 渲染后的排版节点里 innerText 是乱码或空（MathJax 3 的 CHTML 是一堆
    // mjx-* 自定义元素，KaTeX 是 .katex-html 里的一堆 span）。真正的 LaTeX
    // 源在 <annotation encoding="application/x-tex"> 或 MathJax 2 的
    // <script type="math/tex"> 里。必须在删 script/svg 之前把它们换成 $tex$。
    const mk = (tex, display) => {
      const s = doc.createElement('span');
      s.textContent = (display ? '$$' : '$') + tex + (display ? '$$' : '$');
      return s;
    };
    const texIn = (el) => {
      try {
        const a = el.querySelector(
          'annotation[encoding="application/x-tex"],annotation[encoding="application/x-latex"]'
        );
        if (a && String(a.textContent || '').trim()) return String(a.textContent).trim();
      } catch (_) {}
      return String(el.getAttribute('aria-label') || '').trim();
    };

    // MathJax 3/4（mjx-container）、KaTeX（.katex）、MathJax 2 CHTML（.MathJax）
    clone.querySelectorAll('mjx-container,.katex,.MathJax').forEach((el) => {
      const tex = texIn(el);
      if (!tex) return;
      const display =
        el.getAttribute('display') === 'true' ||
        el.classList.contains('katex-display') ||
        el.getAttribute('display') === 'block';
      el.replaceWith(mk(tex, display));
    });

    // MathJax 2：源在 <script type="math/tex"> 里（马上要被当 script 删掉）
    clone.querySelectorAll('script[type^="math/tex"]').forEach((s) => {
      const tex = String(s.textContent || '').trim();
      const display = /mode=display/i.test(s.getAttribute('type') || '');
      const next = s.nextElementSibling;
      if (next && /(^|\s)MathJax(\s|$)/.test(String(next.className || ''))) next.remove();
      if (tex) s.replaceWith(mk(tex, display));
      else s.remove();
    });

    // 剩下的原生 MathML / 带 annotation 的 <math>
    clone.querySelectorAll('math').forEach((m) => {
      let tex = '';
      try {
        const a = m.querySelector('annotation[encoding="application/x-tex"]');
        if (a) tex = String(a.textContent || '').trim();
      } catch (_) {}
      if (!tex) tex = String(m.getAttribute('alttext') || '').trim();
      if (tex) m.replaceWith(mk(tex, m.getAttribute('display') === 'block'));
    });

    clone.querySelectorAll(bad).forEach((x) => x.remove());
    let main = clone;
    if (rootSel) {
      // 站点配置里的「题目区域选择器」：只抽这块，排除导航/广告/公告的干扰
      try {
        const hit = clone.querySelector(rootSel);
        if (hit) main = hit;
      } catch (_) {}
    }
    if (!rootSel) main = clone.querySelector('main,article,[role=main],.content,.container,#content') || clone;
    // 脱离文档的节点 innerText 不换行，题目会糊成一行，必须挂到屏幕外容器里读
    const host = document.createElement('div');
    host.setAttribute('style', 'position:fixed;left:-99999px;top:0;width:1200px;height:auto;overflow:hidden;');
    host.appendChild(main);
    body.appendChild(host);
    try {
      text = (main.innerText || main.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    } finally {
      host.remove();
    }
  }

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

  let hasNext = false;
  let nextText = '';
  let hasSubmit = false;
  let submitText = '';

  for (const el of Array.from(document.querySelectorAll(SEL))) {
    const t = txt(el);
    if (!t || t.length > 16) continue;
    if (!vis(el)) continue;
    if (!hasNext && (NEXT.test(t) || /next/i.test(String(el.className || '')))) {
      hasNext = true;
      nextText = t;
    }
    if (!hasSubmit && SUBMIT.test(t)) {
      hasSubmit = true;
      submitText = t;
    }
  }

  return {
    url: location.href,
    text: text.slice(0, limit),
    inputs: document.querySelectorAll('input[type=radio],input[type=checkbox]').length,
    hasNext,
    nextText,
    hasSubmit,
    submitText,
  };
}

/**
 * 把多个 frame 的读取结果合成一份页面内容。
 * 文本按前 100 字去重——嵌套 iframe 会重复包含子 frame 的文字。
 */
function mergeFrames(frames, limit) {
  const cap = Number(limit) || 100000;
  const list = (frames || []).filter((f) => f && typeof f === 'object');
  const texts = [];
  const seen = new Set();
  let inputs = 0;
  let hasNext = false;
  let nextText = '';
  let hasSubmit = false;
  let submitText = '';
  let url = '';

  for (const f of list) {
    if (!url && f.url) url = f.url;
    const t = String(f.text || '').trim();
    if (t) {
      const k = t.slice(0, 100);
      if (!seen.has(k)) {
        seen.add(k);
        texts.push(t);
      }
    }
    inputs += Number(f.inputs) || 0;
    if (f.hasNext && !hasNext) {
      hasNext = true;
      nextText = f.nextText || '';
    }
    if (f.hasSubmit && !hasSubmit) {
      hasSubmit = true;
      submitText = f.submitText || '';
    }
  }

  return {
    url,
    title: '',
    text: texts.join('\n\n').slice(0, cap),
    hasInputs: inputs,
    framesRead: list.length,
    hasNext,
    nextText,
    hasSubmit,
    submitText,
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { readFrame, mergeFrames };
if (typeof globalThis !== 'undefined') globalThis.__quizFrameReader = { readFrame, mergeFrames };
