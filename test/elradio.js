'use strict';
/**
 * Element UI 自绘选项测试（真实站点用的就是这一套）：
 *   <label class="el-radio"><span class="el-radio__input">…<input class="el-radio__original"></span>…
 *
 * 原生 input 被 CSS 藏起来（opacity:0、z-index:-1，checkbox 甚至 0×0），
 * 旧逻辑按 input 自身可见性过滤，一个都收不到 → 每题 no-option-input。
 * 这里验证修好之后：
 *   1) 12 个原生 input 确实都不可见（证明旧过滤会全丢）
 *   2) 3 题仍能被点中，input.checked / .is-checked / Vue 模型三者一致
 *   3) 多选题能选多个、改答案会清掉旧项
 *   4) grabPage 的计数仍正常（hasInputs > 0）
 */
const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const { launchBrowser, closeBrowser, clickAnswers, ensureActions } = require('../src/browser');

const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-elradio.html')).href;
let passed = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  passed++;
  console.log('  ✓ ' + name);
};

function cfg() {
  return {
    baseURL: 'http://127.0.0.1:1/v1',
    apiKey: 'mock',
    model: 'mock',
    visionModel: '',
    temperature: 0.2,
    maxTokens: 800,
    timeoutMs: 5000,
    headless: true,
    browserChannel: 'chrome',
    userDataDir: '',
    autoClick: true,
    autoSubmit: false,
    waitAfterLoadMs: 200,
    maxScreenshotHeight: 6000,
    port: 0,
  };
}

(async () => {
  const handle = await launchBrowser(cfg());
  try {
    const page = handle.context.pages()[0] || (await handle.context.newPage());
    await page.goto(FIXTURE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(300);

    // ---- 1. 复现现场：原生 input 全都不可见 ----
    const raw = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input[type=radio],input[type=checkbox]'));
      return inputs.map((i) => {
        const r = i.getBoundingClientRect();
        const s = getComputedStyle(i);
        return { w: r.width, h: r.height, op: s.opacity, z: s.zIndex, cls: i.className };
      });
    });
    check('页面上有 12 个原生选项 input', raw.length === 12, String(raw.length));
    check('原生 input 全部 opacity=0（旧过滤会全丢）', raw.every((r) => Number(r.op) === 0), JSON.stringify(raw.slice(0, 2)));
    check('原生 input 带 el-radio__original / el-checkbox__original 类', raw.every((r) => /el-(radio|checkbox)__original/.test(r.cls)));

    // 诊断：拿不到可见 input（修复前的行为）
    await ensureActions(page);
    const before = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input[type=radio],input[type=checkbox]'));
      const vis = inputs.filter((i) => {
        const r = i.getBoundingClientRect();
        const s = getComputedStyle(i);
        return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && Number(s.opacity) > 0.05;
      });
      return vis.length;
    });
    check('按 input 自身可见性过滤后是 0 个（旧 bug 的根因）', before === 0, String(before));

    // ---- 2. 三题点选（选项文字无 A/B/C 前缀）----
    const answers = [
      { index: 1, answer: 'B', answerText: '80' },
      { index: 2, answer: 'AC', answerText: 'MySQL / Oracle' },
      { index: 3, answer: 'C', answerText: '7' },
    ];
    const clicks = await clickAnswers(page, answers);
    check('3 题全部 clicked', clicks.every((c) => c.clicked), JSON.stringify(clicks.map((c) => c.clicked)));
    check('3 题全部 checked（回读 input.checked）', clicks.every((c) => c.checked), JSON.stringify(clicks.map((c) => c.checked)));
    check('没有 no-option-input', clicks.every((c) => c.how !== 'no-option-input'), JSON.stringify(clicks.map((c) => c.how)));
    check('第 1 题回读 labels=B', JSON.stringify(clicks[0].labels) === '["B"]', JSON.stringify(clicks[0].labels));
    check('第 2 题回读 labels=AC', JSON.stringify(clicks[1].labels) === '["A","C"]', JSON.stringify(clicks[1].labels));
    check('第 3 题回读 labels=C', JSON.stringify(clicks[2].labels) === '["C"]', JSON.stringify(clicks[2].labels));

    const state = await page.evaluate(() => ({
      state: document.querySelector('#state').textContent,
      model: JSON.parse(JSON.stringify(window.__model)),
      checked: Array.from(document.querySelectorAll('input:checked')).map((i) => i.value),
      checkedCls: Array.from(document.querySelectorAll('.option-item.is-checked')).map((d) => d.getAttribute('data-opt')),
      radioChecked: document.querySelectorAll('.el-radio__input.is-checked').length,
      checkboxChecked: document.querySelectorAll('.el-checkbox__input.is-checked').length,
    }));
    check('DOM checked：o2 / o1+o3 / o3', JSON.stringify(state.checked) === '["o2","o1","o3","o3"]', JSON.stringify(state.checked));
    check('Element UI 自绘选中态 .is-checked 同步（2 个单选 + 2 个多选）', state.radioChecked === 2 && state.checkboxChecked === 2, JSON.stringify({ r: state.radioChecked, c: state.checkboxChecked }));
    check('Vue 模型同步 q1=o2 q2=o1,o3 q3=o3', state.state === 'q1=o2 q2=o1,o3 q3=o3', state.state);
    check('__model 与 DOM 一致', JSON.stringify(state.model) === '["o2",["o1","o3"],"o3"]', JSON.stringify(state.model));

    // ---- 3. 改答案：多选 AC → 只留 A，不应有残留 ----
    const again = await clickAnswers(page, [
      { index: 1, answer: 'B', answerText: '80' },
      { index: 2, answer: 'A', answerText: 'MySQL' },
      { index: 3, answer: 'C', answerText: '7' },
    ]);
    const state2 = await page.evaluate(() => ({
      state: document.querySelector('#state').textContent,
      checked: Array.from(document.querySelectorAll('input:checked')).map((i) => i.value),
    }));
    check('改答案后多选只剩 o1', JSON.stringify(state2.checked) === '["o2","o1","o3"]', JSON.stringify(state2.checked));
    check('改答案后模型为 q1=o2 q2=o1 q3=o3', state2.state === 'q1=o2 q2=o1 q3=o3', state2.state);
    check('改答案三题仍 checked', again.every((c) => c.checked), JSON.stringify(again.map((c) => c.checked)));

    // ---- 4. grabPage 计数 ----
    const info = await page.evaluate(() => globalThis.__quizActions.grabPage(4000));
    check('grabPage 能读到题目文本', /HTTP/.test(info.text) && /关系型数据库/.test(info.text));
    check('grabPage 的 hasInputs 计数正常', info.hasInputs >= 12, String(info.hasInputs));
    check('grabPage 的 multiCount=4 radioCount=8（数的是选项 input）', info.multiCount === 4 && info.radioCount === 8, JSON.stringify({ m: info.multiCount, r: info.radioCount }));
  } finally {
    await closeBrowser(handle);
  }

  console.log(`\nElement UI 自绘选项测试：${passed} 通过，0 失败\n`);
})().catch((e) => {
  console.error('\n✗ 测试失败：', e.message);
  process.exit(1);
});
