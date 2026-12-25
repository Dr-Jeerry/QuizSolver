'use strict';
/**
 * 监测模式 + 「只认截图」测试（watch-image）。
 *
 * 复现的正是这个场景：题目画在 canvas 上，用户点「下一题」后
 * **DOM 文本一个字节都不变**，只有画面变了。
 *
 * 如果监测循环只用「URL + 文本」当指纹，就永远发现不了翻页 —— 这是真 bug。
 * 这个测试锁住修复：指纹必须包含画面哈希。
 *
 * 桩模型的 extractQuestionsFromImage 按「第几张不同的截图」给题目，
 * 所以第 1 张图 → 第 1 题，第 2 张不同的图 → 第 2 题。
 * 一旦监测循环没发现画面变化，就只会停在 1 题，测试立刻失败。
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright-core');
const { run } = require('../src/pipeline');
const { loadConfig } = require('../src/config');

const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-canvas.html')).href;
const CDP_PORT = 9399;
const PROFILE = path.join(__dirname, '..', '.test-watch-image');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

let passed = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  passed++;
  console.log('  ✓ ' + name);
};

/** 第 N 张不同的截图 → 第 N 道题 */
function makeStubLLM() {
  const seenShots = new Map(); // 截图哈希 → 题号
  const calls = { image: 0, text: 0, solve: 0 };
  return {
    enabled: true,
    isMock: true,
    hasVision: true,
    calls,
    seenShots,
    async extractQuestionsFromImage(base64) {
      calls.image++;
      const h = require('crypto').createHash('sha1').update(String(base64)).digest('hex').slice(0, 12);
      if (!seenShots.has(h)) seenShots.set(h, seenShots.size + 1);
      const n = seenShots.get(h);
      return [
        {
          stem: `${n}. 这是第 ${n} 张截图里的题目`,
          options: [
            { label: 'A', text: '选项甲' },
            { label: 'B', text: '选项乙' },
            { label: 'C', text: '选项丙' },
            { label: 'D', text: '选项丁' },
          ],
          multi: false,
        },
      ];
    },
    async extractQuestionsFromText() {
      calls.text++; // 只认截图模式下这个必须是 0
      return [];
    },
    async solveQuestions(qs) {
      calls.solve++;
      return qs.map((q, i) => ({
        ...q,
        index: i + 1,
        answer: 'B',
        answerText: '选项乙',
        reasoning: 'stub',
        confidence: 1,
      }));
    },
  };
}

(async () => {
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true });
      break;
    } catch (_) {
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  const exe = fs.existsSync(CHROME) ? CHROME : EDGE;
  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--headless=new',
      '--window-size=1280,900',
      FIXTURE,
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();

  let up = false;
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).ok) {
        up = true;
        break;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!up) {
    console.log('  ✗ 浏览器没起来');
    process.exit(1);
  }

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const page = browser.contexts()[0].pages()[0];
  await page.setViewportSize({ width: 1280, height: 900 }).catch(() => {});
  await page.waitForTimeout(600);

  const textBefore = await page.evaluate(() => document.body.innerText);
  check('canvas 页面的 DOM 文本几乎是空的', textBefore.trim().length < 120, JSON.stringify(textBefore.trim().slice(0, 80)));

  const cfg = loadConfig();
  const llm = makeStubLLM();
  const events = [];
  const ac = new AbortController();

  const task = run({
    attach: `http://127.0.0.1:${CDP_PORT}`,
    pageMatch: 'fixture-canvas',
    watch: true,
    cfg,
    llm,
    signal: ac.signal,
    overrides: { recognizeMode: 'image', watchIntervalMs: 900, autoClick: false, autoAdvance: false, headless: true },
    onEvent: (e) => {
      if (e.stage === 'watch' && Array.isArray(e.questions) && e.questions.length) events.push(e.questions);
    },
  });

  const waitFor = async (pred, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  };

  try {
    check('第一次识别出现', await waitFor(() => events.length >= 1, 25000));
    const first = events[0][0];
    check('第 1 题是「第 1 张截图」', /第 1 张截图/.test(first.stem), first.stem);
    check('答案已推理', first.answer === 'B', first.answer);

    // 扮演用户：点 canvas 上的「下一题」（x 300~450, y 700~752）
    await page.mouse.click(375, 726);
    await page.waitForTimeout(400);
    const idx = await page.evaluate(() => window.__idx);
    check('用户点击后 canvas 翻到第 2 页', idx === 1, String(idx));

    const textAfter = await page.evaluate(() => document.body.innerText);
    check('翻页后 DOM 文本完全没变（关键前提）', textAfter === textBefore, `before=${textBefore.trim().length} after=${textAfter.trim().length}`);

    check('监测发现了画面变化并重新识别', await waitFor(() => events.length >= 2, 25000), `events=${events.length}`);
    const second = events[events.length - 1][0];
    check('新题目来自「第 2 张截图」', /第 2 张截图/.test(second.stem), second.stem);
    check('没有走文本识别（只认截图）', llm.calls.text === 0, String(llm.calls.text));
    check('确实调用了视觉识别', llm.calls.image >= 2, String(llm.calls.image));

    // 再停一会儿：画面没变就不该再调模型
    const before = llm.calls.image;
    await new Promise((r) => setTimeout(r, 2500));
    check('画面没变时不重复调模型（缓存生效）', llm.calls.image === before, `${before} -> ${llm.calls.image}`);
  } finally {
    ac.abort();
    const res = await task.catch((e) => ({ error: e.message }));
    check('abort 后正常返回', !res.error, res.error || '');
    check('全程没有点选任何选项', !res.clicked || res.clicked.length === 0, JSON.stringify(res.clicked || []));
    check('没有提交', !res.submit);
    await browser.close().catch(() => {});
    require('./kill-own').killOwnBrowser(PROFILE);
    await new Promise((r) => setTimeout(r, 1000));
    for (let i = 0; i < 6; i++) {
      try {
        fs.rmSync(PROFILE, { recursive: true, force: true });
        break;
      } catch (_) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  console.log(`\n监测 + 只认截图测试：${passed} 项通过\n`);
  process.exit(0);
})().catch((e) => {
  console.error('\n测试异常：' + e.message);
  process.exit(1);
});
