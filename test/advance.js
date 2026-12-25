'use strict';
/**
 * 逐题推进（自动下一题）端到端测试：真实浏览器打开 fixture-steps.html
 *
 * 注意：这里用「按页面文本解析」的桩模型，而不是内置的 MOCK_BANK ——
 * 因为 MOCK_BANK 是固定题库，不随页面变化，无法验证「逐页识别不同题目」。
 *
 *   1) 检测到「下一题」按钮并逐页推进
 *   2) 4 题全部作答、答案正确、DOM 里真实选中
 *   3) 到最后一题后停止，不会无限循环
 *   4) maxPages 上限生效
 *   5) 关闭逐题时只做当前页
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { run } = require('../src/pipeline');

const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-steps.html')).href;
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
let passed = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  passed++;
  console.log('  ✓ ' + name);
};

/** 从页面文本里解析题目（测试用极简解析器） */
function parseQuestions(text) {
  const lines = String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  let cur = null;
  for (const line of lines) {
    const qm = line.match(/^(\d{1,3})\s*[.、．]\s*(.+)$/);
    const om = line.match(/^([A-H])\s*[.、．)）]\s*(.+)$/);
    if (qm && !om) {
      if (cur && cur.options.length >= 2) out.push(cur);
      cur = { stem: line, options: [], multi: /多选/.test(line) };
    } else if (om && cur) {
      cur.options.push({ label: om[1], text: om[2] });
    }
  }
  if (cur && cur.options.length >= 2) out.push(cur);
  return out;
}

const ANSWER_KEY = [
  { re: /端口号/, answer: 'B' },
  { re: /x \+ 3/, answer: 'C' },
  { re: /光合作用/, answer: 'B' },
  { re: /关系型数据库/, answer: 'AC', multi: true },
];

/** 桩模型：只做文本解析 + 按关键词给答案，不走网络 */
function makeStubLLM() {
  return {
    enabled: true,
    isMock: true,
    hasVision: false,
    async extractQuestionsFromImage() { return []; }, // 强制走文本分支
    async extractQuestionsFromText(text) {
      return parseQuestions(text).map((q) => {
        const key = ANSWER_KEY.find((k) => k.re.test(q.stem));
        return { ...q, multi: q.multi || !!key?.multi };
      });
    },
    async solveQuestions(questions) {
      return questions.map((q) => {
        const key = ANSWER_KEY.find((k) => k.re.test(q.stem)) || { answer: 'A' };
        const labels = key.answer.split('');
        const answerText = labels
          .map((L) => q.options.find((o) => o.label === L)?.text || '')
          .filter(Boolean)
          .join(' / ');
        return { ...q, answer: key.answer, answerText, confidence: 0.95, reasoning: '按关键词匹配' };
      });
    },
  };
}

function cfg(extra) {
  return {
    baseURL: 'http://127.0.0.1:1/v1',
    apiKey: 'mock',
    model: 'mock',
    visionModel: '',
    vision: null,
    solver: null,
    temperature: 0.2,
    maxTokens: 800,
    timeoutMs: 5000,
    headless: true,
    browserChannel: 'chrome',
    userDataDir: '',
    attachURL: 'http://127.0.0.1:9222',
    autoClick: true,
    autoSubmit: false,
    autoAdvance: true,
    maxPages: 60,
    pageDelayMs: 400,
    waitAfterLoadMs: 200,
    maxScreenshotHeight: 6000,
    port: 0,
    ...(extra || {}),
  };
}

(async () => {
  // ---------- 1) 逐题推进 ----------
  const c = cfg();
  const r = await run({
    url: FIXTURE,
    cfg: c,
    llm: makeStubLLM(),
    overrides: { autoAdvance: true, maxPages: 20, pageDelayMs: 300 },
  });
  check('逐题模式成功', r.ok === true, r.error || '');
  check('走的是逐题分支（有 pages）', Array.isArray(r.pages) && r.pages.length > 0, String(r.pages?.length));
  check('翻了 4 页', r.pages.length === 4, `实际 ${r.pages?.length}`);
  check('共 4 道题', r.questions.length === 4, `实际 ${r.questions.length}`);
  check('答案 B|C|B|AC', r.questions.map((q) => q.answer).join('|') === 'B|C|B|AC', r.questions.map((q) => q.answer).join('|'));
  check('每页都点选了', r.pages.every((p) => p.clicked.length === 1 && p.clicked[0].clicked === true), JSON.stringify(r.pages.map((p) => p.clicked)));
  check('第 1~3 页点了下一题', r.pages.slice(0, 3).every((p) => p.advanced?.clicked && p.advanced.kind === 'next'), JSON.stringify(r.pages.map((p) => p.advanced)));
  check('第 4 页没有下一题', r.pages[3].advanced?.clicked === false, JSON.stringify(r.pages[3].advanced));
  check('用时大于 0', r.elapsedMs > 0);

  // ---------- 2) 真实 DOM 状态（附加模式，跑完直接读页面） ----------
  {
    const CDP = 9344;
    const PROFILE = path.join(__dirname, '..', '.test-advance-profile');
    fs.rmSync(PROFILE, { recursive: true, force: true });
    const exe = fs.existsSync(CHROME) ? CHROME : EDGE;
    const child = spawn(exe, [
      `--remote-debugging-port=${CDP}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--headless=new',
      FIXTURE,
    ], { detached: true, stdio: 'ignore' });
    child.unref();

    let up = false;
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${CDP}/json/version`);
        if (r.ok) { up = true; break; }
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 400));
    }
    check('调试端口就绪', up);

    if (up) {
      const c2 = cfg({ autoAdvance: true });
      const r2 = await run({
        attach: `http://127.0.0.1:${CDP}`,
        pageMatch: 'fixture-steps',
        cfg: c2,
        llm: makeStubLLM(),
        overrides: { autoAdvance: true, maxPages: 20, pageDelayMs: 300 },
      });
      check('附加模式逐题 4 题', r2.questions.length === 4, `实际 ${r2.questions.length}`);

      // 用 CDP 再连一次读页面状态
      const { chromium } = require('playwright-core');
      const b = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`);
      const pg = b.contexts()[0].pages().find((p) => p.url().includes('fixture-steps'));
      const state = await pg.evaluate(() => {
        const checked = Array.from(document.querySelectorAll('input:checked')).map((i) => i.value).sort();
        const stem = document.querySelector('#card h3')?.innerText || '';
        const nextEl = document.querySelector('#next');
        const nextVisible = !!nextEl && getComputedStyle(nextEl).display !== 'none';
        return { checked, stem, nextVisible };
      });
      check('停在最后一题', /关系型数据库/.test(state.stem), state.stem);
      check('最后一题选中 A 和 C', state.checked.join('') === 'AC', JSON.stringify(state.checked));
      check('最后一题「下一题」已隐藏', state.nextVisible === false, String(state.nextVisible));
      await b.close(); // CDP 只断开
    }

    require('./kill-own').killOwnBrowser(PROFILE);
    await new Promise((r) => setTimeout(r, 1200));
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; } catch (_) { await new Promise((r) => setTimeout(r, 700)); }
    }
  }

  // ---------- 3) 上限保护 ----------
  {
    const c3 = cfg();
    const r3 = await run({ url: FIXTURE, cfg: c3, llm: makeStubLLM(), overrides: { autoAdvance: true, maxPages: 2, pageDelayMs: 300 } });
    check('maxPages=2 时只翻 2 页', r3.pages.length === 2, `实际 ${r3.pages.length}`);
    check('maxPages 限制下仍有结果', r3.questions.length === 2, `实际 ${r3.questions.length}`);
  }

  // ---------- 4) 关闭逐题时只做一页 ----------
  {
    const c4 = cfg();
    const r4 = await run({ url: FIXTURE, cfg: c4, llm: makeStubLLM(), overrides: { autoAdvance: false } });
    check('autoAdvance=false 只处理当前页', (r4.pages || []).length === 0 && r4.questions.length === 1, `pages=${r4.pages?.length} q=${r4.questions.length}`);
  }

  console.log(`\n逐题推进测试：${passed} 项通过\n`);
  process.exit(0);
})().catch((e) => {
  console.error('\n失败：', e.message);
  process.exit(1);
});
