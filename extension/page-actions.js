'use strict';
/**
 * 页面内执行的函数（同时被三处复用，保证行为一致）：
 *   1. src/browser.js —— Playwright 的 page.evaluate(fn, arg)
 *   2. 浏览器扩展 popup / background —— chrome.scripting.executeScript
 *
 * 重要：Playwright 的 page.evaluate 是把函数 **源码序列化** 后丢进页面执行的，
 * 函数体里不能引用任何模块级变量（会报 findNext is not defined）。
 * 所以下面每个导出函数都必须是「自包含」的 —— 需要的小工具在函数内部重新定义。
 * 顶部的 __isVisible / __btnText 等只服务于「页面内直接调用」的场景（扩展）。
 *
 * 答案格式：answer 既可以是 "B"（单选），也可以是 "AC" / "A、C" / ["A","C"]（多选）。
 */

/* ------------------------------------------------------------------ *
 * 0) 通用小工具
 *
 * 注意：早期版本为了兼容 Playwright 的 page.evaluate 序列化，把工具函数都
 * 内联在每个函数里。现在改成「整包注入」（见 src/browser.js 的 ensureActions），
 * 所以可以共享这些模块级函数了。旧的自包含写法保留着，不影响。
 * ------------------------------------------------------------------ */

const NEXT_TEXT_RE = /^(下一题|下一頁|下一页|下页|下一个|下一问|继续|继续答题|继续做题|下一步|next|next\s*question|next\s*page|continue|›|»|>|→|»)$/i;
const SUBMIT_TEXT_RE = /^(提交|提交答案|提交试卷|交卷|交卷并退出|确认提交|确定|完成|submit|finish|done)$/i;

/**
 * 递归收集所有同源文档（顶层 + iframe + iframe 里的 iframe）。
 *
 * 为什么必须这样：超星、学习通、各类在线考试系统普遍把题目放在 iframe 里，
 * 顶层页面只有侧边栏和倒计时。只扫 document 会得到 0 个选项、也找不到「下一题」。
 * 跨域 iframe 按同源策略读不到，直接跳过。
 */
function allDocs() {
  const out = [];
  const walk = (doc, depth) => {
    if (!doc || depth > 3) return;
    out.push(doc);
    let frames = [];
    try {
      frames = Array.from(doc.querySelectorAll('iframe,frame'));
    } catch (_) {
      return;
    }
    for (const f of frames) {
      let sub = null;
      try {
        sub = f.contentDocument;
      } catch (_) {
        sub = null;
      }
      if (sub) walk(sub, depth + 1);
    }
  };
  walk(document, 0);
  return out;
}

/** 元素自己所属窗口的 getComputedStyle（顶层 window 拿不到 iframe 内的计算样式） */
function styleOf(el) {
  try {
    const doc = el.ownerDocument;
    const win = doc && doc.defaultView;
    return (win || window).getComputedStyle(el);
  } catch (_) {
    return getComputedStyle(el);
  }
}

function isVisible(el) {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  if (r.width <= 2 || r.height <= 2) return false;
  const st = styleOf(el);
  return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
}

function isDisabled(el) {
  if (!el) return true;
  if (el.disabled) return true;
  if (el.getAttribute && (el.getAttribute('aria-disabled') === 'true' || el.getAttribute('disabled') != null)) return true;
  const cls = String(el.className || '') + ' ' + String(el.parentElement?.className || '');
  return /(^|[\s_-])(disabled|is-disabled|btn-disabled|layui-btn-disabled)([\s_-]|$)/i.test(cls);
}

function btnText(el) {
  if (!el) return '';
  return String(
    el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || ''
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/** 元素在自己文档里的中心点（事件派发用，clientX/clientY 必须用这个坐标系） */
function localCenter(el) {
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    w: Math.round(r.width),
    h: Math.round(r.height),
  };
}

/**
 * 元素所在文档相对顶层视口的偏移。
 *
 * iframe 里元素的 getBoundingClientRect() 是**子文档坐标**，而真实鼠标点击
 * 用的是顶层视口坐标。不加上 iframe 自身的位置就会点偏（实测偏出几百像素，
 * 正好落在侧边栏上）。这里沿 frameElement 链逐层累加，含 iframe 的边框。
 */
function frameOffset(el) {
  let x = 0;
  let y = 0;
  try {
    let doc = el.ownerDocument;
    let win = doc && doc.defaultView;
    let guard = 0;
    while (win && win !== window && guard++ < 5) {
      const fe = win.frameElement; // 跨域时为 null
      if (!fe) break;
      const r = fe.getBoundingClientRect();
      const st = getComputedStyle(fe);
      x += r.left + (parseFloat(st.borderLeftWidth) || 0);
      y += r.top + (parseFloat(st.borderTopWidth) || 0);
      doc = fe.ownerDocument;
      win = doc && doc.defaultView;
    }
  } catch (_) {}
  return { x, y };
}

/** 元素中心点（**顶层视口**坐标，可直接喂给鼠标） */
function centerOf(el) {
  const c = localCenter(el);
  const off = frameOffset(el);
  return { x: Math.round(c.x + off.x), y: Math.round(c.y + off.y), w: c.w, h: c.h };
}

/**
 * 模拟一次「完整的鼠标按下—抬起」事件序列。
 *
 * 为什么不能只用 el.click()：很多站点把逻辑挂在 mousedown / pointerdown 上，
 * 或者用 React 的合成事件（监听在 document 上），只派发 click 事件时这些都不会触发。
 * 这里按真实浏览器的顺序把整条链补全。
 *
 * 注意：这些事件 isTrusted 仍是 false。若站点显式检查 isTrusted，
 * 必须用真实鼠标（Playwright 的 page.mouse，或扩展的 chrome.debugger）。
 *
 * @returns {{x:number,y:number}} 元素中心点（顶层视口坐标），供真实鼠标兜底时使用
 */
function fireSequence(el, opts) {
  const o = opts || {};
  if (!el) return null;
  try {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  } catch (_) {}
  // 事件里的 clientX/clientY 必须用「元素所在文档」的坐标；
  // 返回值用顶层视口坐标，给真实鼠标用。
  const c = localCenter(el);
  const top = centerOf(el);
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: c.x,
    clientY: c.y,
    screenX: c.x,
    screenY: c.y,
    button: 0,
    buttons: 0,
    detail: 0,
  };
  const pointer = (t, buttons) => {
    try {
      return new PointerEvent(
        t,
        Object.assign({}, base, {
          buttons,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          width: 1,
          height: 1,
          pressure: buttons ? 0.5 : 0,
        })
      );
    } catch (_) {
      return new MouseEvent(t, Object.assign({}, base, { buttons }));
    }
  };
  const mouse = (t, buttons) =>
    new MouseEvent(t, Object.assign({}, base, { buttons, detail: t === 'click' ? 1 : 0 }));
  const fire = (ev) => {
    try {
      el.dispatchEvent(ev);
    } catch (_) {}
  };

  fire(pointer('pointerover', 0));
  fire(mouse('mouseover', 0));
  fire(pointer('pointerenter', 0));
  fire(mouse('mouseenter', 0));
  fire(pointer('pointermove', 0));
  fire(mouse('mousemove', 0));
  fire(pointer('pointerdown', 1));
  fire(mouse('mousedown', 1));
  if (o.focus !== false) {
    try {
      el.focus({ preventScroll: true });
    } catch (_) {}
  }
  fire(pointer('pointerup', 0));
  fire(mouse('mouseup', 0));
  fire(mouse('click', 0));
  return { x: top.x, y: top.y };
}

/**
 * 填空题自动作答：把答案文本写入文本框，并派发 input/change 事件，
 * 让 React / Vue / 原生表单都能感知到值的变化。
 *
 * 为什么不能只 `el.value = v`：React 会劫持 input.value 的 setter，
 * 直接赋值不会触发它的 onChange，所以这里用原生 value setter 写值，
 * 再手动派发 input 事件（这是 React 官方认可的「受控组件外部写入」写法）。
 */
function fillTextInput(el, value) {
  const v = String(value == null ? '' : value);
  try {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  } catch (_) {}
  const isFormField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
  const isContentEditable = el.isContentEditable === true;

  if (isFormField) {
    // 原生 value setter（React 安全）
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    const setter = desc && desc.set;
    try {
      if (setter) setter.call(el, v);
      else el.value = v;
    } catch (_) {
      try { el.value = v; } catch (_) {}
    }
  } else if (isContentEditable) {
    // 富文本编辑区（Vditor/TinyMCE/CKEditor 等）：
    // 直接 innerHTML 只改 DOM，不更新编辑器内部模型——Vditor 用 Lute 存 markdown、提交时读
    // getValue()，合成 input 事件又缺 inputType，会被 Vditor 忽略甚至把内容重置回空。
    // 改用 execCommand 走真实输入管线（携带 beforeinput/input + inputType），编辑器才能正确同步。
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    try { el.focus({ preventScroll: true }); } catch (_) {}
    // 先全选清空现有内容
    try {
      const sel = win.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) {}
    // 逐行插入：insertText 会吞掉换行，故拆行 + insertParagraph 分段落
    const lines = v.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) {
        try { doc.execCommand('insertParagraph', false); } catch (_) {}
      }
      try { doc.execCommand('insertText', false, lines[i]); } catch (_) {}
    }
    // 兜底：execCommand 被禁用/失败（内容仍为空）时回退 innerHTML
    const got = (el.textContent || '').replace(/\s+/g, '');
    const want = v.replace(/\s+/g, '');
    if (want && !got.includes(want.slice(0, Math.min(12, want.length)))) {
      const esc = v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      el.innerHTML = esc.replace(/\n/g, '<br>');
    }
  } else {
    try { el.value = v; } catch (_) {}
  }

  // 用元素所在文档的 window 构造事件（跨 iframe 时不能用顶层 window）
  const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  const fire = (type) => {
    let ev;
    try {
      ev = new win.Event(type, { bubbles: true, cancelable: true, composed: true });
    } catch (_) {
      try { ev = document.createEvent('Event'); ev.initEvent(type, true, false); } catch (_) { return; }
    }
    try { el.dispatchEvent(ev); } catch (_) {}
  };
  try { el.focus({ preventScroll: true }); } catch (_) {}
  fire('input');
  fire('change');
  return v;
}

/**
 * 收集页面上所有「可能可点」的元素，并按「下一题 / 提交」分类。
 *
 * 为什么不能只查 button/[class*=btn]：真实站点里翻页控件经常是
 *   <div class="arrow">、<span>下一页</span>、<i class="icon-right"></i>
 * 甚至是一整块 <li>。所以除了显式选择器，还要把「短文本 + cursor:pointer」
 * 的元素一并纳入候选。
 *
 * @returns {Array<{el, text, disabled, kind:'next'|'submit'}>}
 */
function collectClickable() {
  const STRONG_SEL =
    'button,a,[role=button],input[type=button],input[type=submit],' +
    '[class*=btn],[class*=Btn],[class*=next],[class*=Next],[class*=page],[class*=submit],' +
    '[class*=arrow],[class*=Arrow],[class*=prev],[class*=Prev]';
  // 兜底扫描这些标签：翻页控件常常是它们
  const LOOSE_SEL = 'div,span,li,td,i,em,strong,b,label,p,section';
  const MAX_TEXT = 16;

  const seen = new Set();
  const out = [];

  const consider = (el) => {
    if (seen.has(el)) return;
    seen.add(el);
    if (!isVisible(el)) return;
    const t = btnText(el);
    if (!t || t.length > MAX_TEXT) return;

    const cls = String(el.className || '');
    const isNext = NEXT_TEXT_RE.test(t) || /next/i.test(cls);
    const isSubmit = SUBMIT_TEXT_RE.test(t);
    if (!isNext && !isSubmit) return;

    out.push({ el, text: t, disabled: isDisabled(el), kind: isNext ? 'next' : 'submit' });
  };

  // 顶层 + 所有同源 iframe：考试站的「下一题」几乎总在题目 iframe 里
  for (const doc of allDocs()) {
    let strong = [];
    try {
      strong = Array.from(doc.querySelectorAll(STRONG_SEL));
    } catch (_) {
      continue;
    }
    for (const el of strong) consider(el);

    // 兜底：短文本 + 可点光标 / tabindex / onclick 的普通元素
    let loose = [];
    try {
      loose = Array.from(doc.querySelectorAll(LOOSE_SEL));
    } catch (_) {
      continue;
    }
    for (const el of loose) {
      if (seen.has(el)) continue;
      if (el.querySelector(STRONG_SEL)) continue; // 里面已经有按钮了，跳过容器
      const t = btnText(el);
      if (!t || t.length > MAX_TEXT) continue;
      if (!NEXT_TEXT_RE.test(t) && !SUBMIT_TEXT_RE.test(t)) continue;
      let clickable = el.hasAttribute('onclick') || el.hasAttribute('tabindex');
      if (!clickable) {
        try {
          clickable = styleOf(el).cursor === 'pointer';
        } catch (_) {}
      }
      if (!clickable) continue;
      consider(el);
    }
  }

  return out;
}

/** 从候选里挑一个（优先可用的） */
function pickClickable(cands, kind) {
  const list = cands.filter((c) => c.kind === kind);
  if (!list.length) return null;
  return list.find((c) => !c.disabled) || list[0];
}

/* ------------------------------------------------------------------ *
 * 1) 点选答案
 * ------------------------------------------------------------------ */

/**
 * 在页面上点选答案。
 * 支持：radio/checkbox 组（按 name 或题容器分组）、选项文本前缀 "A." / "（A）" / "A、"。
 * 多选：answer 含多个字母时逐个点击，且会取消未选中的同组选项。
 * 返回 [{index, clicked, how, text, checked, labels, wantLabels}]
 */
/**
 * 收集所有同源文档（顶层 + 递归 iframe）里的输入框，并记下每个文档相对顶层的偏移。
 *
 * 为什么需要偏移：iframe 里的元素 getBoundingClientRect() 给的是**子文档坐标**，
 * 而真实鼠标点击用的是顶层视口坐标。不加上 iframe 自身的位置，就会点到别处
 * （实测会偏出几百像素，正好落在侧边栏上）。
 *
 * 跨域 iframe 读不到（同源策略），只能跳过——调用方可以看 blocked 数量提示用户。
 */
function collectDocs() {
  const docs = [];
  const walk = (doc, ox, oy, depth) => {
    if (!doc || depth > 3) return;
    docs.push({ doc, ox, oy });
    let frames = [];
    try {
      frames = Array.from(doc.querySelectorAll('iframe,frame'));
    } catch (_) {
      return;
    }
    for (const f of frames) {
      let sub = null;
      try {
        sub = f.contentDocument;
      } catch (_) {
        sub = null;
      }
      if (!sub) continue;
      let r;
      try {
        r = f.getBoundingClientRect();
      } catch (_) {
        continue;
      }
      // 加上 iframe 自身的边框，否则会有 1~2px 的偏移
      const bs = getComputedStyle(f);
      const bl = parseFloat(bs.borderLeftWidth) || 0;
      const bt = parseFloat(bs.borderTopWidth) || 0;
      walk(sub, ox + r.left + bl, oy + r.top + bt, depth + 1);
    }
  };
  walk(document, 0, 0, 0);
  return docs;
}

/** 在某个文档里取元素的中心点，并换算成顶层视口坐标 */
function centerIn(docInfo, el) {
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(docInfo.ox + r.left + r.width / 2),
    y: Math.round(docInfo.oy + r.top + r.height / 2),
    w: Math.round(r.width),
    h: Math.round(r.height),
  };
}

function clickInPage(answers) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const labelRe = (lab) => new RegExp('^\\s*[（(]?\\s*' + lab + '(?=[.．、,，:：)）\\s]|$)', 'i');

  const stOf = (el) => {
    try {
      const w = el.ownerDocument && el.ownerDocument.defaultView;
      return (w || window).getComputedStyle(el);
    } catch (_) {
      return getComputedStyle(el);
    }
  };
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const st = stOf(el);
    return r.width > 2 && r.height > 2 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
  };

  // 原生 input 经常被「自绘组件」藏起来：
  //   Element UI 的 el-radio  → input.el-radio__original 是 opacity:0、z-index:-1
  //   Element UI 的 el-checkbox → input.el-checkbox__original 是 0×0、opacity:0
  // 这些 input 自己是不可见的，但外面那层 <label class="el-radio"> / .el-checkbox /
  // .option-item 是可见的、可点的。以前只按 input 自身是否可见来过滤，结果整页
  // 一个 input 都收不到（all = []）→ 每道题都返回 no-option-input，表现就是
  // 「答案识别出来了，但选择题点不了」。
  const wrapperOf = (input) => {
    let el = null;
    try {
      if (input.id) {
        const owner = input.ownerDocument || document;
        el = owner.querySelector('label[for="' + CSS.escape(input.id) + '"]');
      }
    } catch (_) {}
    if (!el) {
      try {
        el = input.closest(
          'label,.el-radio,.el-checkbox,[role=radio],[role=checkbox],[class*=option-item],[class*=optionItem]'
        );
      } catch (_) {}
    }
    return el;
  };
  const usable = (input) => {
    if (visible(input)) return true;
    const w = wrapperOf(input);
    return !!(w && visible(w));
  };

  const textOf = (input) => {
    // 自绘选项（纯 div，如好课平台的 .quiz-select-item）：直接取自身文本；
    // 原生 input/textarea 才走 label 关联逻辑。
    if (input.tagName !== 'INPUT' && input.tagName !== 'TEXTAREA') {
      return norm(input.innerText || input.textContent || '');
    }
    const id = input.id;
    const owner = input.ownerDocument || document;
    let near = id ? owner.querySelector('label[for="' + CSS.escape(id) + '"]') : null;
    if (!near) near = input.closest('label');
    if (!near && input.parentElement) near = input.parentElement.querySelector('label') || input.parentElement;
    return norm(near ? near.innerText : '');
  };

  // 题目容器：多选常把一组 checkbox 放在同一个卡片里，即使 name 各不相同。
  // 通用做法：向上找「最近一个包含 2~8 个输入框的祖先」。
  // 若某个祖先一次包含超过 8 个输入框，说明它把好几道题都包进去了，此时返回上一层的候选。
  const boxOf = (input) => {
    let el = input.parentElement;
    while (el) {
      const n = el.querySelectorAll('input[type=radio],input[type=checkbox]').length;
      if (n >= 2) {
        if (n <= 8) return el;
        return null; // 再往上就是整个表单了，交给「按选项字母重排」兜底
      }
      el = el.parentElement;
    }
    return null;
  };

  // 跨 iframe 收集：真实考试站（超星/学习通等）的题目就在 iframe 里
  const docInfos = collectDocs();
  const inputDoc = new Map();
  const all = [];
  for (const di of docInfos) {
    let list = [];
    try {
      list = Array.from(di.doc.querySelectorAll('input[type=radio],input[type=checkbox]'));
    } catch (_) {
      continue;
    }
    for (const input of list) {
      if (!usable(input)) continue;
      all.push(input);
      inputDoc.set(input, di);
    }
  }

  // 自绘选项（无原生 radio/checkbox）：Vue/React 框架把选项做成纯 div（如好课平台/知途的
  // .quiz-select-item：.select-az 是 "A." 字母、.md-wrap 是内容），点选靠 @click 而非原生
  // input。原生 radio/checkbox 一个都没有时，收集这些「伪选项」并按题目容器分组点选。
  const PSEUDO_SEL = [
    '[role=radio]', '[role=checkbox]', '[role=option]', '[role=menuitemradio]',
    '.quiz-select-item', '.select-item', '.option-item', '.answer-item', '.choice-item',
    '[class*="option-item"]', '[class*="optionItem"]', '[class*="select-item"]',
    '[class*="answer-item"]', '[class*="answer-option"]', '[class*="choice-item"]',
    '[class*="radio-item"]',
  ].join(',');
  const pseudoAll = [];
  if (all.length === 0) {
    for (const di of docInfos) {
      let list = [];
      try {
        list = Array.from(di.doc.querySelectorAll(PSEUDO_SEL));
      } catch (_) {
        continue;
      }
      for (const el of list) {
        if (!visible(el)) continue;
        // 排除「列表容器」：自身还包含其它伪选项的是包裹层，不是单个选项
        let isContainer = false;
        try { isContainer = !!el.querySelector(PSEUDO_SEL); } catch (_) {}
        if (isContainer) continue;
        pseudoAll.push({ el, di });
      }
    }
    // 与 textAll 同理：按顶层视口位置排序，使收集顺序 = 题号顺序
    pseudoAll.sort((a, b) => {
      const pa = centerIn(a.di, a.el);
      const pb = centerIn(b.di, b.el);
      return pa.y - pb.y || pa.x - pb.x;
    });
  }

  // 填空题文本框：跨 frame 收集可写的文本输入框，并按「题目容器」分组。
  // 为什么要分组：不同答题网站的空题结构差别很大，常见两种——
  //   ① 每空一个框：同一道题的多个空是并列的几个 <input>（如 Canvas 的
  //      fill_in_multiple_blanks，框内联在题干里，多个框同在一个题目容器内）；
  //   ② 一题一个框：题干里写 ____ 但答案只给一个 <textarea>（如 Canvas 的 essay 题、
  //      慕课/学堂在线的简答/填空），多空答案必须拼进同一个框。
  // 若不按容器归组，②会把「答案串」拆到相邻题目的框里，出现「第一空对、后面全错位」。
  const QCONTAINER_SEL = [
    '.display_question', '[id^="question_"]', '.question', '.quiz-question',
    '.problem', '.subject-item', '.ques-item', '.question-item',
    '[data-question-id]', '.form-group', 'fieldset'
  ].join(',');
  const textAll = [];
  {
    const pairs = [];
    for (const di of docInfos) {
      let list = [];
      try {
        list = Array.from(di.doc.querySelectorAll(
          'input[type=text],input[type=number],input:not([type]),textarea,[contenteditable=true]'
        ));
      } catch (_) {
        continue;
      }
      for (const el of list) {
        const t = (el.type || '').toLowerCase();
        if (t === 'hidden' || t === 'file' || t === 'submit' || t === 'button' || t === 'reset' || t === 'image') continue;
        if (el.disabled || el.readOnly) continue;
        if (!visible(el)) continue;
        pairs.push({ el, di });
      }
    }
    // docInfos 是「顶层文档 → 各 iframe」顺序，而答案按页面题号顺序；两者不一致会导致
    // 空题/大题答案错位（Canvas：顶层 input 排在 iframe 内 RCE 之前）。按顶层视口 Y（再 X）
    // 排序，使收集顺序 = 视觉题号顺序。
    pairs.sort((a, b) => {
      const pa = centerIn(a.di, a.el);
      const pb = centerIn(b.di, b.el);
      return pa.y - pb.y || pa.x - pb.x;
    });
    for (const p of pairs) textAll.push(p.el);
  }

  // 归组：同一题目容器内的文本框算一组；找不到容器（或容器里混着 radio/checkbox，
  // 说明那是整卷包裹层而非单题容器）时，每框自成一组。
  const blankGroups = [];
  {
    const groupByKey = new Map();
    const groupOrder = [];
    for (const el of textAll) {
      let c = null;
      try { c = el.closest(QCONTAINER_SEL); } catch (_) {}
      if (c) {
        let mixed = false;
        try { mixed = !!c.querySelector('input[type=radio],input[type=checkbox]'); } catch (_) {}
        if (mixed) c = null;
      }
      const key = c || el;
      if (!groupByKey.has(key)) {
        const g = { els: [] };
        groupByKey.set(key, g);
        groupOrder.push(g);
      }
      groupByKey.get(key).els.push(el);
    }
    blankGroups.push(...groupOrder);
  }
  const centerFor = (input) => {
    const di = inputDoc.get(input);
    try {
      return di ? centerIn(di, labelFor(input)) : centerOf(labelFor(input));
    } catch (_) {
      return null;
    }
  };

  // 伪选项按「题目容器」分组：最近一个包含 2~8 个伪选项的祖先（超出 8 视为整卷包裹层）
  const pseudoGroups = [];
  if (pseudoAll.length) {
    const byKey = new Map();
    const order = [];
    for (const p of pseudoAll) {
      let box = null;
      let n = p.el.parentElement;
      while (n) {
        let cnt = 0;
        try { cnt = n.querySelectorAll(PSEUDO_SEL).length; } catch (_) {}
        if (cnt >= 2) {
          if (cnt <= 8) box = n;
          break;
        }
        n = n.parentElement;
      }
      const key = box || p.el;
      if (!byKey.has(key)) { byKey.set(key, []); order.push(key); }
      byKey.get(key).push(p.el);
    }
    for (const k of order) pseudoGroups.push(byKey.get(k));
  }

  // ---- 分组：先按 name；name 唯一的（如 q3a/q3b/q3c）再按题目容器合并 ----
  const byName = new Map();
  for (const input of all) {
    if (!input.name) continue;
    const k = 'name:' + input.name;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(input);
  }

  const groupOfInput = new Map();
  const groups = [];
  const addGroup = (inputs) => {
    if (!inputs.length) return;
    const g = { inputs, order: all.indexOf(inputs[0]) };
    inputs.forEach((i) => groupOfInput.set(i, g));
    groups.push(g);
  };

  for (const [, list] of byName) {
    if (list.length >= 2) addGroup(list);
  }

  const singles = all.filter((i) => !groupOfInput.has(i));
  const byBox = new Map();
  const loose = [];
  for (const input of singles) {
    const box = boxOf(input);
    if (!box) { loose.push(input); continue; }
    if (!byBox.has(box)) byBox.set(box, []);
    byBox.get(box).push(input);
  }
  for (const [, list] of byBox) addGroup(list);
  for (const input of loose) addGroup([input]);

  groups.sort((a, b) => a.order - b.order);
  let groupList = groups.map((g) => g.inputs);

  // 兜底：分组数与题数对不上时（例如每题选项 name 全不同、又没有任何包裹容器），
  // 按 DOM 顺序把输入框平均切成 answers.length 组。
  const need = answers.filter((a) => a.type !== 'blank' && a.type !== 'essay').length;
  if (groupList.length > need && need > 0 && all.length % need === 0) {
    const per = all.length / need;
    if (per >= 2) {
      groupList = [];
      for (let i = 0; i < need; i++) groupList.push(all.slice(i * per, (i + 1) * per));
    }
  }

  const labelFor = (input) => {
    const owner = input.ownerDocument || document;
    return (
      (input.id ? owner.querySelector('label[for="' + CSS.escape(input.id) + '"]') : null) ||
      input.closest('label') ||
      input
    );
  };

  const doClick = (input) => {
    // 已经选中的不能再点，否则 label 点击会把它取消掉
    if (input.checked) return { ok: true, point: centerFor(input) };
    const target = labelFor(input);
    let point = null;
    try {
      point = fireSequence(target);
    } catch (_) {}
    if (!input.checked) {
      try { input.click(); } catch (_) {}
    }
    if (!point) {
      try { point = centerFor(input); } catch (_) {}
    }
    return { ok: !!input.checked, point };
  };

  const uncheck = (input) => {
    if (!input.checked) return;
    const target = labelFor(input);
    try { target.click(); } catch (_) {}
    if (input.checked) {
      try { input.click(); } catch (_) {}
    }
  };

  let gi = 0;
  let bi = 0;
  return answers.map((a, qi) => {
    if (a.type === 'essay') {
      const txt = String(a.answer || a.answerText || '').trim();
      if (!txt) {
        return { index: qi + 1, clicked: false, how: 'essay-no-answer', text: '', checked: false, labels: [], wantLabels: [] };
      }
      const group = blankGroups[bi++] || { els: [] };
      const els = group.els || [];
      // 大题：整段解答（含解题过程）填进一个 textarea / contenteditable；找不到就用组内第一个文本框
      const target = els.find((el) => el.tagName === 'TEXTAREA' || el.isContentEditable === true) || els[0];
      if (!target) {
        return { index: qi + 1, clicked: false, how: 'essay-no-input', text: '', checked: false, labels: [], wantLabels: [] };
      }
      fillTextInput(target, txt);
      return {
        index: qi + 1,
        clicked: true,
        how: 'essay-filled',
        text: txt.replace(/\s+/g, ' ').slice(0, 80),
        checked: true,
        labels: [],
        wantLabels: [],
      };
    }
    if (a.type === 'blank') {
      const raw = String(a.answer || a.answerText || '').trim();
      // 多个空用顿号/分号隔开（与 solveQuestions 的约定一致）
      const parts = raw ? raw.split(/[\u3001\uFF1B;]/).map((s) => s.trim()).filter(Boolean) : [];
      const values = parts.length ? parts : (raw ? [raw] : []);
      if (!values.length) {
        return { index: qi + 1, clicked: false, how: 'blank-no-answer', text: '', checked: false, labels: [], wantLabels: [] };
      }
      const group = blankGroups[bi++] || { els: [] };
      const els = group.els || [];
      const filled = [];
      if (els.length === 1) {
        const only = els[0];
        const isEssay = only.tagName === 'TEXTAREA' || only.isContentEditable === true;
        if (isEssay) {
          // essay / 简答：一题一个框，多空答案用中文分号拼进同一个框
          const joined = values.length > 1 ? values.join('；') : values[0];
          fillTextInput(only, joined);
          filled.push(joined);
        } else if (values.length > 1) {
          // 单个 <input> 但答案有多个：多半是「每空一框、只是没找到共同容器」，
          // 向后逐值取独立框，兼容旧的平铺行为
          const collect = [only];
          while (collect.length < values.length) {
            const nx = blankGroups[bi];
            if (nx && nx.els && nx.els.length === 1) { collect.push(nx.els[0]); bi++; }
            else break;
          }
          for (let i = 0; i < values.length && i < collect.length; i++) {
            fillTextInput(collect[i], values[i]);
            filled.push(values[i]);
          }
        } else {
          fillTextInput(only, values[0]);
          filled.push(values[0]);
        }
      } else {
        // 多框：一空填一个（多退少补）
        for (let i = 0; i < values.length && i < els.length; i++) {
          fillTextInput(els[i], values[i]);
          filled.push(values[i]);
        }
      }
      if (!filled.length) {
        return { index: qi + 1, clicked: false, how: 'blank-no-input', text: '', checked: false, labels: [], wantLabels: [] };
      }
      return {
        index: qi + 1,
        clicked: true,
        how: 'blank-filled',
        text: values.join(' | ').slice(0, 80),
        checked: true,
        labels: [],
        wantLabels: [],
      };
    }
    // 自绘选项（纯 div）时没有原生 input 组，改走 pseudoGroups
    const usePseudo = all.length === 0 && pseudoGroups.length > 0;
    const g = usePseudo ? pseudoGroups[gi++] : groupList[gi++];
    if (!g || !g.length) {
      return { index: qi + 1, clicked: false, how: 'no-option-input', text: '', checked: false, labels: [], wantLabels: [] };
    }

    const raw = String(Array.isArray(a.answer) ? a.answer.join('') : a.answer || '').toUpperCase();
    const labels = raw.split('').filter((c) => /[A-H]/.test(c));
    const wantLabels = labels.filter((c, i) => labels.indexOf(c) === i);
    // 模型没给出有效答案时绝不要默认点 A（旧逻辑会静默全选 A）。
    if (!wantLabels.length) {
      return { index: qi + 1, clicked: false, how: 'no-answer', text: '', checked: false, labels: [], wantLabels: [] };
    }
    const wants = wantLabels;

    const hits = [];
    let how = '';

    for (const lab of wants) {
      let target = g.find((r) => labelRe(lab).test(textOf(r)));
      let h = 'label-prefix';
      if (!target && a.answerText) {
        const t = norm(a.answerText).slice(0, 12);
        if (t.length >= 2) { target = g.find((r) => textOf(r).includes(t)); h = 'text-match'; }
      }
      if (!target) {
        const idx = lab.charCodeAt(0) - 65;
        if (g[idx]) { target = g[idx]; h = 'ordinal'; }
      }
      if (target) { hits.push({ target, how: h, label: lab }); how = h; }
    }

    if (!hits.length) {
      return { index: qi + 1, clicked: false, how: 'not-found', text: '', checked: false, labels: [], wantLabels };
    }

    let allOk = true;
    const points = [];
    if (usePseudo) {
      // 自绘选项：点元素本身（fireSequence 的合成 click 会触发 Vue/React 的 @click）
      for (const h of hits) {
        let point = null;
        try { point = fireSequence(h.target); } catch (_) {}
        if (!point) { try { point = centerOf(h.target); } catch (_) {} }
        if (point) points.push(point);
      }
    } else {
      // 复选框组（多选）先清掉不该选的项；radio 组浏览器会自动互斥
      const isCheckboxGroup = g.some((r) => r.type === 'checkbox');
      if (isCheckboxGroup) {
        for (const r of g) {
          if (!hits.some((h) => h.target === r)) uncheck(r);
        }
      }
      for (const h of hits) {
        const r = doClick(h.target);
        if (!r.ok) allOk = false;
        if (r.point) points.push(r.point);
      }
    }

    // 自绘选项没有 .checked，点击后无法可靠读取选中态，用「已点击」代替
    const gotLabels = usePseudo ? wantLabels : hits.filter((h) => h.target.checked).map((h) => h.label);

    return {
      index: qi + 1,
      clicked: allOk,
      how,
      text: textOf(hits[0].target).slice(0, 80),
      checked: allOk,
      labels: gotLabels,
      wantLabels,
      // 真实鼠标兜底用：选项中心的视口坐标
      points,
    };
  });
}

/* ------------------------------------------------------------------ *
 * 2) 页面指纹（判断翻页是否真的生效）
 * ------------------------------------------------------------------ */

/**
 * 页面指纹：用来判断「翻页是否真的生效」「内容是否变了」。
 *
 * 必须包含 iframe 里的内容 —— 考试站翻页时 URL 往往不变、顶层文字也不变，
 * 只有 iframe 里的题干换了。旧实现只读顶层，导致监测永远认为「页面没变」，
 * 表现就是「翻页后不识别」。
 */
function pageSignature() {
  const strip = (t) =>
    String(t || '')
      .replace(/\d{1,2}:\d{2}(:\d{2})?/g, 'T') // 去掉倒计时，避免每帧都变
      .replace(/\s+/g, '');

  const parts = [];
  let inputs = 0;
  for (const doc of allDocs()) {
    try {
      const body = doc.body || doc.documentElement;
      if (!body) continue;
      const clone = body.cloneNode(true);
      clone.querySelectorAll('script,style,noscript,svg,iframe,canvas,#__quiz_watch_panel__,#__quiz_watch_style__').forEach((n) => n.remove());
      const t = strip(clone.innerText || clone.textContent || '');
      if (t) parts.push(t.slice(0, 400));
      inputs += doc.querySelectorAll('input[type=radio],input[type=checkbox]').length;
    } catch (_) {}
  }

  return location.href + '|' + inputs + '|' + parts.join('~').slice(0, 900);
}

/**
 * 题目指纹：判断「题目是否真的换了」。
 *
 * 与 pageSignature 的区别：它把作答区（input / textarea / contenteditable）
 * 从正文里剔除，所以「选中选项」「填入答案」不会改变指纹，只有「翻到下一题」
 * （题干、选项整体更换）才会变。用于检测「平台在选中答案后是否自动翻了页」。
 */
function questionSignature() {
  const strip = (t) =>
    String(t || '')
      .replace(/\d{1,2}:\d{2}(:\d{2})?/g, 'T')
      .replace(/\s+/g, '');

  let all = '';
  for (const doc of allDocs()) {
    try {
      const body = doc.body || doc.documentElement;
      if (!body) continue;
      const clone = body.cloneNode(true);
      clone.querySelectorAll(
        'script,style,noscript,svg,iframe,canvas,' +
        'input,textarea,[contenteditable="true"],[contenteditable=""],' +
        '#__quiz_watch_panel__,#__quiz_watch_style__'
      ).forEach((n) => n.remove());
      all += strip(clone.innerText || clone.textContent || '');
    } catch (_) {}
  }

  // 对「去掉作答区后的整页文本」做双 32 位 FNV-1a 哈希，不截断。
  // 之前 slice(0,400) 只截到页头（标题/导航），题干在 400 字符之后，
  // 翻页后指纹不变 → waitForChange 误判「没翻页」→ 重复点「下一题」连跳两题。
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < all.length; i++) {
    const c = all.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (all.length - i), 0x01000193);
  }
  return location.href + '|' + (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16);
}

/**
 * 当前题号：读答题卡上 `.answer-sheet-item.current` 的题号文本。
 *
 * 这是「我在第几题」最直接、最可靠的信号——比文本指纹稳定得多：
 * 作答（选中/填入）不会改它，只有翻页才会变。用于翻页后的验证。
 * @returns {number|null} 没有答题卡（.answer-sheet-item.current）时返回 null，
 *   调用方应回退到 questionSignature。
 */
function currentQuestionNo() {
  for (const doc of allDocs()) {
    try {
      const cur = doc.querySelector('.answer-sheet-item.current');
      if (cur) {
        const t = String(cur.textContent || '').replace(/\s+/g, '');
        const n = parseInt(t, 10);
        if (Number.isFinite(n) && n > 0) return n;
      }
    } catch (_) {}
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 3) 找「下一题」/「提交」按钮（自包含，可单独 evaluate）
 * ------------------------------------------------------------------ */

function findNext(scope) {
  const cands = collectClickable();
  const pick = pickClickable(cands, 'next');
  if (!pick) return { found: false, text: '', disabled: false };
  return { found: true, text: pick.text, disabled: !!pick.disabled };
}

function findSubmit(scope) {
  const cands = collectClickable();
  const pick = pickClickable(cands, 'submit');
  if (!pick) return { found: false, text: '', disabled: false };
  return { found: true, text: pick.text, disabled: !!pick.disabled };
}

/**
 * 答题卡导航兜底：部分新平台（如好课平台）没有「下一题」按钮，
 * 而是用右侧答题卡的题号翻页。找到「当前题号」(.answer-sheet-item.current)，
 * 返回它后面（DOM 顺序）的下一个题号元素，供点击翻页。
 * @returns {Element|null}
 */
function findAnswerSheetNext(targetNo) {
  const all = [];
  for (const doc of allDocs()) {
    try {
      for (const it of doc.querySelectorAll('.answer-sheet-item')) all.push(it);
    } catch (_) {}
  }
  if (!all.length) return null;

  // 指定题号：按文本（答题卡题号就是文本）匹配，兜底按 0-based 索引。
  // 点「下一页的题号」是幂等的——即使平台在作答后已自动翻页（.current 已后移），
  // 也不会连跳，只会落到指定的那一题。
  // 点答题卡时点最内层的 .answer-sheet-item-text，而不是外层容器：
  // 点击事件向上冒泡，点内层能同时触发「内层」和「外层」上挂的处理器，
  // 反过来（点外层）则无法触发内层处理器。
  const inner = (it) => it.querySelector('.answer-sheet-item-text') || it;

  if (targetNo != null) {
    const n = String(targetNo).trim();
    for (const it of all) {
      if ((it.textContent || '').trim() === n) return inner(it);
    }
    const idx = Number(n) - 1;
    if (idx >= 0 && idx < all.length) return inner(all[idx]);
    return null;
  }

  const cur = all.findIndex((it) => /\bcurrent\b/.test(String(it.className || '')));
  if (cur < 0 || cur >= all.length - 1) return null;
  return inner(all[cur + 1]) || null;
}

/* ------------------------------------------------------------------ *
 * 4) 翻到下一题
 * ------------------------------------------------------------------ */

/**
 * 翻到下一题。
 * opts.allowSubmit=true 时，若没有「下一题」但有「提交」，就点提交（视为做完）。
 * 返回 {clicked, kind:'next'|'submit'|'', text, reason, point}
 *   point: 按钮中心的视口坐标 {x,y}，调用方可用真实鼠标再点一次
 */
/**
 * 命中检测：目标点最上层真的是这个元素（或它的子孙）吗？
 *
 * 对应 MAA 的 `AnchoredTouchInput::ensure_hittable`。
 * 页面上经常有看不见的遮罩（loading 蒙层、固定的顶栏/底栏、cookie 提示条）
 * 盖住按钮，此时真实鼠标点下去会落到遮罩上，表现就是「点了没反应」。
 *
 * @returns {{hittable:boolean, top?:string, topCls?:string, covered?:boolean}}
 */
function hitTest(el, point) {
  const pt = point || centerOf(el);
  // 元素在 iframe 里时，必须用**它自己文档**的 elementFromPoint + 子文档坐标；
  // 拿顶层坐标去顶层 document 里查，命中的永远是那个 iframe 元素本身。
  let doc = document;
  let p = pt;
  try {
    if (el.ownerDocument && el.ownerDocument !== document) {
      doc = el.ownerDocument;
      const off = frameOffset(el);
      p = { x: pt.x - off.x, y: pt.y - off.y };
    }
  } catch (_) {}

  let top = null;
  try {
    top = doc.elementFromPoint(p.x, p.y);
  } catch (_) {}
  if (!top) return { hittable: false, top: '', topCls: '', covered: true };

  // 目标本身、它的子孙、或包着它的 label 都算命中
  if (top === el || el.contains(top) || top.contains(el)) {
    return { hittable: true, top: top.tagName.toLowerCase(), topCls: String(top.className || '').slice(0, 60), covered: false };
  }
  return {
    hittable: false,
    top: top.tagName.toLowerCase(),
    topCls: String(top.className || '').slice(0, 60),
    covered: true,
  };
}

/**
 * 找出可能挡住目标点的遮罩层，并尝试临时移除。
 *
 * 只处理「明显是浮层」的元素：position 为 fixed/absolute、覆盖了目标点、
 * 且 z-index 较高。移除后返回 restore 函数，点完再放回去。
 */
function clearOverlays(point) {
  const removed = [];
  // 顶层和 iframe 里都可能有浮层（考试站的弹窗常挂在顶层，把整个 iframe 盖住）
  const all = [];
  for (const doc of allDocs()) {
    let list = [];
    try {
      list = Array.from(doc.querySelectorAll('body *'));
    } catch (_) {
      continue;
    }
    for (const el of list) all.push({ el, doc });
  }
  for (const { el, doc } of all) {
    if (!isVisible(el)) continue;
    // 用顶层坐标做覆盖判断：iframe 内元素要先换算，否则永远判不中
    let box;
    try {
      box = centerOf(el);
      const w = box.w;
      const h = box.h;
      const left = box.x - w / 2;
      const top = box.y - h / 2;
      if (!(left <= point.x && point.x <= left + w && top <= point.y && point.y <= top + h)) continue;
    } catch (_) {
      continue;
    }
    let st;
    try {
      st = styleOf(el);
    } catch (_) {
      continue;
    }
    if (st.position !== 'fixed' && st.position !== 'absolute') continue;
    // 太小的不算遮罩
    if (box.w < 40 || box.h < 20) continue;
    // 透明的不算（比如空的占位层）
    const op = Number(st.opacity);
    if (!Number.isFinite(op) || op < 0.05) continue;
    const zi = parseInt(st.zIndex, 10);
    if (!(zi >= 100) && !st.position) continue;

    try {
      removed.push({ el, style: el.getAttribute('style') });
      el.style.pointerEvents = 'none';
    } catch (_) {}
  }
  return () => {
    for (const r of removed) {
      try {
        if (r.style == null) r.el.removeAttribute('style');
        else r.el.setAttribute('style', r.style);
      } catch (_) {}
    }
  };
}

function locateNext(opts) {
  const o = opts || {};
  const cands = collectClickable();

  const build = (c, kind) => {
    if (c.disabled) {
      return { found: true, kind, text: c.text, disabled: true, point: null, reason: kind === 'next' ? 'next-disabled' : 'submit-disabled' };
    }
    let pt = null;
    try {
      c.el.scrollIntoView({ block: 'center', inline: 'center' });
      pt = centerOf(c.el);
    } catch (_) {}
    const hit = pt ? hitTest(c.el, pt) : { hittable: false, covered: true, top: '', topCls: '' };
    return {
      found: true,
      kind,
      text: c.text,
      disabled: false,
      point: pt,
      reason: '',
      hittable: hit.hittable,
      // 被遮挡时告诉调用方上面盖着什么，方便排查
      coveredBy: hit.hittable ? '' : hit.top + (hit.topCls ? '.' + hit.topCls.split(/\s+/)[0] : ''),
    };
  };

  const next = pickClickable(cands, 'next');
  if (next) return build(next, 'next');

  const sub = pickClickable(cands, 'submit');
  if (sub) {
    if (!o.allowSubmit) {
      return { found: true, kind: 'submit', text: sub.text, disabled: false, point: null, reason: 'only-submit' };
    }
    return build(sub, 'submit');
  }

  const sheet = findAnswerSheetNext(o.targetNo);
  if (sheet) {
    try {
      sheet.scrollIntoView({ block: 'center', inline: 'center' });
      const pt = centerOf(sheet);
      return {
        found: true, kind: 'next', text: '答题卡' + (sheet.textContent || '').trim(),
        disabled: false, point: pt, reason: '', hittable: true, coveredBy: '',
      };
    } catch (_) {}
  }

  return { found: false, kind: '', text: '', disabled: false, point: null, reason: 'not-found' };
}

function advancePage(opts) {
  const o = opts || {};
  const cands = collectClickable();

  const press = (c, kind) => {
    let point = null;
    try {
      // fireSequence 末尾已经派发了 click 事件，会触发按钮的默认行为（翻页）。
      // 这里绝不能再补 el.click()，否则等于连点两次，会直接跳过一题。
      point = fireSequence(c.el);
    } catch (_) {}
    if (!point) {
      try { point = centerOf(c.el); } catch (_) {}
    }
    return { clicked: true, kind, text: c.text, reason: '', point };
  };

  const next = pickClickable(cands, 'next');
  if (next) {
    if (next.disabled) return { clicked: false, kind: '', text: next.text, reason: 'next-disabled', point: null };
    try {
      return press(next, 'next');
    } catch (e) {
      return { clicked: false, kind: '', text: next.text, reason: 'click-failed', point: null };
    }
  }

  const sub = pickClickable(cands, 'submit');
  if (sub) {
    if (!o.allowSubmit) return { clicked: false, kind: '', text: sub.text, reason: 'only-submit', point: null };
    if (sub.disabled) return { clicked: false, kind: '', text: sub.text, reason: 'submit-disabled', point: null };
    try {
      return press(sub, 'submit');
    } catch (e) {
      return { clicked: false, kind: '', text: sub.text, reason: 'click-failed', point: null };
    }
  }

  const sheet = findAnswerSheetNext(o.targetNo);
  if (sheet) {
    try {
      const point = fireSequence(sheet);
      return {
        clicked: true, kind: 'next', text: '答题卡' + (sheet.textContent || '').trim(),
        reason: '', point: point || centerOf(sheet),
      };
    } catch (e) {
      return { clicked: false, kind: '', text: '', reason: 'click-failed', point: null };
    }
  }

  return { clicked: false, kind: '', text: '', reason: 'not-found', point: null };
}

/* ------------------------------------------------------------------ *
 * 4b) 诊断：看看页面上到底有什么可点的东西
 * ------------------------------------------------------------------ */

/**
 * 列出页面里所有看起来像「下一题/提交」的元素、canvas 与 iframe。
 * 自动翻页失败时用它看清页面结构。
 */
function diagnosePage() {
  const buttons = collectClickable().map((c) => {
    const pt = centerOf(c.el);
    return {
      tag: c.el.tagName.toLowerCase(),
      cls: String(c.el.className || '').slice(0, 80),
      text: c.text.slice(0, 40),
      kind: c.kind,
      disabled: c.disabled,
      x: pt.x,
      y: pt.y,
      w: pt.w,
      h: pt.h,
    };
  });

  const canvases = Array.from(document.querySelectorAll('canvas')).map((c) => {
    const r = c.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), cls: String(c.className || '').slice(0, 60) };
  });

  const iframes = Array.from(document.querySelectorAll('iframe')).map((f) => {
    const r = f.getBoundingClientRect();
    return { src: String(f.src || '').slice(0, 120), w: Math.round(r.width), h: Math.round(r.height) };
  });

  return {
    url: location.href,
    title: document.title,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    scroll: { y: Math.round(window.scrollY), h: Math.round(document.body.scrollHeight) },
    inputs: document.querySelectorAll('input[type=radio],input[type=checkbox]').length,
    buttons: buttons.slice(0, 60),
    canvases,
    iframes,
  };
}


function grabPage(limit, rootSel) {
  // 注意：这个函数会被 Playwright 序列化后单独执行，不能引用 findNext/findSubmit，
  // 所以这里内联一份「找按钮」的扫描逻辑。
  const NEXT_TEXT_RE = /^(下一题|下一頁|下一页|下页|下一个|下一问|继续|继续答题|继续做题|下一步|next|next\s*question|next\s*page|continue|›|»|>)$/i;
  const SUBMIT_RE = /^(提交|提交答案|提交试卷|交卷|交卷并退出|确认提交|确定|完成|submit|finish|done)$/i;
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
  };
  const isDisabled = (el) => {
    if (el.disabled) return true;
    if (el.getAttribute('aria-disabled') === 'true' || el.getAttribute('disabled') != null) return true;
    const cls = String(el.className || '') + ' ' + String(el.parentElement?.className || '');
    return /(^|[\s_-])(disabled|is-disabled|btn-disabled|layui-btn-disabled)([\s_-]|$)/i.test(cls);
  };
  const btnText = (el) =>
    String(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();

  /** 顶层 + 所有同源 iframe 的文档列表（考试站的按钮常在题目 iframe 里） */
  function docsAll() {
    const out = [];
    const walk = (doc, depth) => {
      if (!doc || depth > 3) return;
      out.push(doc);
      let frames = [];
      try {
        frames = Array.from(doc.querySelectorAll('iframe,frame'));
      } catch (_) {
        return;
      }
      for (const f of frames) {
        let sub = null;
        try {
          sub = f.contentDocument;
        } catch (_) {
          sub = null;
        }
        if (sub) walk(sub, depth + 1);
      }
    };
    walk(document, 0);
    return out;
  }

  const scan = (re, extraClsRe) => {
    const SEL =
      'button,a,[role=button],input[type=button],input[type=submit],' +
      '[class*=btn],[class*=Btn],[class*=next],[class*=Next],[class*=page],[class*=submit]';
    const seen = new Set();
    const out = [];
    for (const doc of docsAll()) {
      let list = [];
      try {
        list = Array.from(doc.querySelectorAll(SEL));
      } catch (_) {
        continue;
      }
      for (const el of list) {
        if (seen.has(el)) continue;
        seen.add(el);
        const t = btnText(el);
        if (!t || t.length > 16) continue;
        if (!(re.test(t) || (extraClsRe && extraClsRe.test(String(el.className || ''))))) continue;
        if (!isVisible(el)) continue;
        out.push({ text: t, disabled: isDisabled(el) });
      }
    }
    if (!out.length) return { found: false, text: '', disabled: false };
    const enabled = out.find((c) => !c.disabled);
    const pick = enabled || out[0];
    return { found: true, text: pick.text, disabled: !!pick.disabled };
  };

  const bad = 'script,style,noscript,svg,iframe,canvas,#__quiz_watch_panel__,#__quiz_watch_style__';

  /**
   * 读一个文档里的正文。
   *
   * 为什么不能直接 clone.innerText：脱离文档的节点没有布局，innerText 不会换行，
   * 题目会糊成一行「1. xxx？ A. 21 B. 80 C. 443 D. 3306」，解析器就识别不出选项。
   * 所以要把克隆挂进一个屏幕外的容器里再读，让它真的参与布局。
   */
  function readDocText(doc, rootSel) {
    const body = doc.body || doc.documentElement;
    if (!body) return '';
    const clone = body.cloneNode(true);
    const cdoc = clone.ownerDocument || doc;
    // 公式还原：MathJax/KaTeX 渲染后 innerText 是乱码或空，LaTeX 源在 annotation /
    // script[type="math/tex"] / aria-label 里。必须在删 script/svg 之前替换成 $tex$。
    const mk = (tex, display) => {
      const s = cdoc.createElement('span');
      s.textContent = (display ? '$$' : '$') + tex + (display ? '$$' : '$');
      return s;
    };
    const texIn = (el) => {
      try {
        const a = el.querySelector('annotation[encoding="application/x-tex"],annotation[encoding="application/x-latex"]');
        if (a && String(a.textContent || '').trim()) return String(a.textContent).trim();
      } catch (_) {}
      return String(el.getAttribute('aria-label') || '').trim();
    };
    clone.querySelectorAll('mjx-container,.katex,.MathJax').forEach((el) => {
      const tex = texIn(el);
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
    let main = clone;
    if (rootSel) {
      // 站点配置的题目区域优先；找不到就退回原来的自动选择
      try {
        const hit = clone.querySelector(rootSel);
        if (hit) main = hit;
      } catch (_) {}
    }
    if (main === clone) main = clone.querySelector('main,article,[role=main],.content,.container,#content') || clone;
    const host = doc.createElement('div');
    host.setAttribute('style', 'position:fixed;left:-99999px;top:0;width:1200px;height:auto;overflow:hidden;');
    host.appendChild(main);
    body.appendChild(host);
    let t = '';
    try {
      t = (main.innerText || main.textContent || '');
    } finally {
      host.remove();
    }
    return t.replace(/\n{3,}/g, '\n\n').trim();
  }

  /**
   * 递归收集同源 iframe 里的内容。
   *
   * 这是「经常识别不到题目」最主要的原因：超星、学习通、各类在线考试系统
   * 都把题目放在 iframe 里，顶层页面只有侧边栏和倒计时。
   * 实测一个典型考试页：顶层 grabPage 只读到 37 个字、0 个输入框，
   * 而 iframe 里有 12 个选项和「下一题」按钮。
   *
   * 跨域 iframe 读不到（浏览器同源策略），只能靠截图识别，所以这里静默跳过
   * 并把数量报出去，让调用方知道「还有内容没读到」。
   */
  function collectFrames(rootDoc, out, depth) {
    if (depth > 3) return; // 真实页面不会嵌得更深，防环
    let frames = [];
    try {
      frames = Array.from(rootDoc.querySelectorAll('iframe,frame'));
    } catch (_) {
      return;
    }
    for (const f of frames) {
      let doc = null;
      try {
        doc = f.contentDocument; // 同源才有值；跨域是 null
      } catch (_) {
        doc = null;
      }
      if (!doc) {
        out.blocked++;
        continue;
      }
      let t = '';
      try {
        t = readDocText(doc, rootSel);
      } catch (_) {
        out.blocked++;
        continue;
      }
      if (t) {
        out.texts.push(t);
        out.read++;
      }
      try {
        out.inputs += doc.querySelectorAll('input[type=radio],input[type=checkbox]').length;
        out.multi += doc.querySelectorAll('input[type=checkbox]').length;
        out.radio += doc.querySelectorAll('input[type=radio]').length;
      } catch (_) {}
      collectFrames(doc, out, depth + 1);
    }
  }

  const frameInfo = { texts: [], read: 0, blocked: 0, inputs: 0, multi: 0, radio: 0 };
  collectFrames(document, frameInfo, 0);

  const ownText = readDocText(document, rootSel);
  const text = [ownText].concat(frameInfo.texts).filter(Boolean).join('\n\n');

  const multiCount = document.querySelectorAll('input[type=checkbox]').length + frameInfo.multi;
  const radioCount = document.querySelectorAll('input[type=radio]').length + frameInfo.radio;
  const next = scan(NEXT_TEXT_RE, /next/i);
  const submit = scan(SUBMIT_RE, null);
  return {
    url: location.href,
    title: document.title || '',
    text: text.slice(0, limit || 100000),
    hasInputs: document.querySelectorAll('input[type=radio],input[type=checkbox]').length + frameInfo.inputs,
    multiCount,
    radioCount,
    // frames：读到了几个 iframe、有几个因为跨域读不到。跨域时提示用户改用截图。
    frames: { read: frameInfo.read, blocked: frameInfo.blocked },
    hasNext: next.found && !next.disabled,
    nextText: next.text,
    hasSubmit: submit.found,
    submitText: submit.text,
  };
}

// 仅 Node 端（Playwright 复用）走这里
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { clickInPage, grabPage, pageSignature, questionSignature, currentQuestionNo, findNext, findSubmit, advancePage, locateNext, diagnosePage, fireSequence, centerOf, collectClickable, hitTest, clearOverlays };
}

// 浏览器里通过 chrome.scripting.executeScript({files:['page-actions.js']}) 注入，
// 把函数挂到全局，供后续注入的脚本调用。
if (typeof globalThis !== 'undefined') {
  globalThis.__quizActions = { clickInPage, grabPage, pageSignature, questionSignature, currentQuestionNo, findNext, findSubmit, advancePage, locateNext, diagnosePage, fireSequence, centerOf, collectClickable, hitTest, clearOverlays };
}
