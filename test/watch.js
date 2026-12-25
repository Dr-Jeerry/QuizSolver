'use strict';
/**
 * 监测模式测试（watch）：只识别、只提示，绝不点击页面。
 *
 * 真实场景复现：用 CDP 附加一个浏览器，测试脚本扮演「用户」自己点「下一题」，
 * 监测程序在旁边看着，题目一变就重新识别。
 *
 * 核心断言：
 *   1. 用户不操作时，程序识别出当前页题目；
 *   2. 用户点「下一题」后，程序发现页面变了并识别出新题目；
 *   3. 全程 input:checked 数量始终为 0（证明程序真的没点任何选项）；
 *   4. 同一页重复扫不重复调模型（缓存命中）；
 *   5. abort 能停下来。
 *
 * 用桩模型（按页面文本解析），不走网络。
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright-core');
const { run } = require('../src/pipeline');
const { loadConfig } = require('../src/config');

const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-watch.html')).href;
const CDP_PORT = 9366;
const PROFILE = path.join(__dirname, '..', '.test-watch-profile');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

let passed = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  passed++;
  console.log('  ✓ ' + name);
};

/** 从页面文本解析题目 */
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

const KEY = [
  { re: /端口号/, answer: 'B' },
  { re: /x \+ 3/, answer: 'C' },
  { re: /光合作用/, answer: 'B' },
  { re: /关系型数据库/, answer: 'AC', multi: true },
];

function makeStubLLM() {
  return {
    enabled: true,
    isMock: true,
    hasVision: true,
    calls: { image: 0, text: 0, solve: 0 },
    async extractQuestionsFromImage() {
      this.calls.image++;
      return [];
    },
    async extractQuestionsFromText(text) {
      this.calls.text++;
      return parseQuestions(text);
    },
    async solveQuestions(questions) {
      this.calls.solve++;
      return questions.map((q, i) => {
        const hit = KEY.find((k) => k.re.test(q.stem)) || { answer: 'A' };
        const labels = hit.answer.split('');
        return {
          ...q,
          index: i + 1,
          answer: hit.answer,
          answerText: labels.map((L) => q.options.find((o) => o.label === L)?.text || '').filter(Boolean).join(' / '),
          reasoning: '测试用解析：' + hit.answer,
          confidence: 0.9,
        };
      });
    },
  };
}

async function waitPort(port, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return true;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/** 等事件里出现满足条件的那一条 */
function waitEvent(events, pred, timeoutMs = 30000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const hit = events.find(pred);
      if (hit) {
        clearInterval(timer);
        return resolve(hit);
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error('等待事件超时'));
      }
    }, 200);
  });
}

(async () => {
  fs.rmSync(PROFILE, { recursive: true, force: true });

  console.log('监测模式测试：');

  // ---- 起一个带调试端口的浏览器，打开 fixture ----
  const exe = fs.existsSync(CHROME) ? CHROME : EDGE;
  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--headless=new',
      FIXTURE,
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();
  check('浏览器调试端口就绪', await waitPort(CDP_PORT));

  // 测试脚本扮演「用户」
  const user = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const userPage = user.contexts()[0].pages().find((p) => p.url().includes('fixture-watch')) || user.contexts()[0].pages()[0];
  await userPage.waitForLoadState('domcontentloaded');

  const cfg = { ...loadConfig(), headless: true, browserChannel: 'chrome', maxScreenshotHeight: 4000 };
  const abort = new AbortController();
  const llm = makeStubLLM();
  const events = [];

  const promise = run({
    attach: `http://127.0.0.1:${CDP_PORT}`,
    pageMatch: 'fixture-watch',
    watch: true,
    cfg,
    llm,
    overrides: { headless: true, watchIntervalMs: 1000, maxWatchMs: 120000 },
    signal: abort.signal,
    onEvent: (e) => events.push(e),
  });

  // ---- 1) 用户不动，程序识别第 1 题 ----
  const ev1 = await waitEvent(events, (e) => e.stage === 'watch' && e.questions && e.questions.length > 0, 45000);
  check('识别到第 1 题', ev1.questions[0].answer === 'B', ev1.questions[0].answer);
  check('第 1 题题干含「端口号」', /端口号/.test(ev1.questions[0].stem), ev1.questions[0].stem);

  const before = llm.calls.solve;
  check('确实调用了推理', before >= 1, String(before));

  // ---- 2) 用户自己点「下一题」 ----
  await userPage.click('#next');
  await userPage.waitForTimeout(400);

  const ev2 = await waitEvent(
    events,
    (e) => e.stage === 'watch' && e.questions && e.questions.length > 0 && /x \+ 3/.test(e.questions[0].stem),
    45000
  );
  check('用户翻页后识别到第 2 题', ev2.questions[0].answer === 'C', ev2.questions[0].answer);

  // ---- 3) 程序全程没点任何选项 ----
  const checked = await userPage.evaluate(
    () => document.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length
  );
  check('程序没有点选任何选项（checked=0）', checked === 0, String(checked));

  // ---- 4) 用户再翻一页 ----
  await userPage.click('#next');
  const ev3 = await waitEvent(
    events,
    (e) => e.stage === 'watch' && e.questions && e.questions.length > 0 && /光合作用/.test(e.questions[0].stem),
    45000
  );
  check('翻页后识别到第 3 题', ev3.questions[0].answer === 'B', ev3.questions[0].answer);

  // ---- 5) 同一页不重复推理（缓存） ----
  const solveCallsBefore = llm.calls.solve;
  await new Promise((r) => setTimeout(r, 4000)); // 停在同一页 4 秒，跨过好几个轮询周期
  const solveCallsAfter = llm.calls.solve;
  check('同一页不重复调模型（缓存生效）', solveCallsAfter === solveCallsBefore, `${solveCallsBefore} → ${solveCallsAfter}`);

  // ---- 6) 停止 ----
  abort.abort();
  const result = await promise;

  check('abort 后正常返回', result && typeof result === 'object');
  check('结果为 watch 模式', result.mode === 'watch', result.mode);
  check('识别到题目', (result.questions || []).length >= 1, String((result.questions || []).length));
  check('绝不产生点击记录', (result.clicked || []).length === 0, String((result.clicked || []).length));
  check('绝不自动提交', !result.submit, JSON.stringify(result.submit));

  // 断开测试连接（不影响用户浏览器，但这里是测试自己起的，直接关掉）
  await user.close().catch(() => {});
  try {
    require('./kill-own').killOwnBrowser(PROFILE);
  } catch (_) {}

  console.log(`\n监测测试：${passed} 项通过`);
  process.exit(0);
})().catch((e) => {
  console.error('✗ ' + e.message);
  process.exit(1);
});
