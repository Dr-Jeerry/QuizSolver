'use strict';
/**
 * 好课平台导航复现：用真实 Vue 3 建一个「下一题翻页」页，验证
 * 1) fireSequence 合成 click 能否触发 Vue @click；
 * 2) 模拟 popup.js 循环在「翻页有异步耗时」时是否会发生连跳两题。
 * 用法: node test/hk-nav-repro.js
 */
const { launchBrowser, closeBrowser, ensureActions } = require('../src/browser');
const path = require('path');

function cfg() {
  return {
    baseURL: 'http://127.0.0.1:1/v1', apiKey: 'mock', model: 'mock', visionModel: '',
    temperature: 0.2, maxTokens: 800, timeoutMs: 30000, headless: true,
    browserChannel: 'msedge', userDataDir: '', autoClick: true, autoSubmit: false,
    waitAfterLoadMs: 500, maxScreenshotHeight: 6000, port: 0,
  };
}

const HTML_DIR = 'D:\\code\\claudefold\\quizsolver\\quiz-solver-1.6.6(1)\\quiz-solver\\test';

async function open(handle, delayMs) {
  const page = handle.context.pages()[0] || (await handle.context.newPage());
  const url = 'file:///' + path.join(HTML_DIR, 'hk-repro.html').replace(/\\/g, '/') + '?delay=' + delayMs;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(600);
  await ensureActions(page);
  return page;
}

// 模拟 popup.js #go 循环里「手动翻页」那一段（真实鼠标走 CDP，这里用 fireSequence 等价测试合成点击路径）
// 修复后逻辑：点击派发成功即视为「已点」，长超时等待翻页，绝不补刀。
async function simulateLoop(page, waitMs) {
  return await page.evaluate(async (waitMs) => {
    const A = globalThis.__quizActions;
    const beforeNo = A.currentQuestionNo();
    const loc = A.locateNext({ allowSubmit: false, targetNo: (beforeNo || 0) + 1 });
    if (!loc || !loc.found || loc.disabled) return { beforeNo, loc, result: 'no-loc' };
    // 只点一次
    A.advancePage({ allowSubmit: false, targetNo: (beforeNo || 0) + 1 });

    // waitForNav 等价：轮询 currentQuestionNo，长超时
    let moved = false;
    const t0 = Date.now();
    while (Date.now() - t0 < waitMs) {
      const no = A.currentQuestionNo();
      if (no != null && no !== beforeNo) { moved = true; break; }
      await new Promise((r) => setTimeout(r, 250));
    }

    // 等翻页彻底完成（若有剩余异步）
    await new Promise((r) => setTimeout(r, 1000));
    const finalNo = A.currentQuestionNo();
    return { beforeNo, finalNo, moved };
  }, waitMs);
}

(async () => {
  const handle = await launchBrowser(cfg());
  try {
    console.log('=== 场景1：翻页无延迟（delay=0）——验证合成 click 能否触发 Vue @click ===');
    {
      const page = await open(handle, 0);
      const r = await page.evaluate(() => {
        const A = globalThis.__quizActions;
        const before = A.currentQuestionNo();
        A.advancePage({ allowSubmit: false, targetNo: before + 1 });
        return { before };
      });
      await page.waitForTimeout(800);
      const after = await page.evaluate(() => globalThis.__quizActions.currentQuestionNo());
      console.log('  before=', r.before, 'after=', after, after === r.before + 1 ? '✓ 单步翻页成功' : '✗ 失败');
    }

    console.log('\n=== 场景2：翻页异步耗时 5s（delay=5000）+ 长超时 15s（修复后：只点一次，不补刀）===');
    {
      const page = await open(handle, 5000);
      const r = await simulateLoop(page, 15000);
      console.log('  结果:', JSON.stringify(r));
      if (r.beforeNo != null && r.finalNo === r.beforeNo + 2) {
        console.log('  ✗ 仍连跳两题（before=' + r.beforeNo + ' → final=' + r.finalNo + '）');
      } else if (r.finalNo === r.beforeNo + 1) {
        console.log('  ✓ 正常单步（before=' + r.beforeNo + ' → final=' + r.finalNo + '）');
      } else {
        console.log('  ? 其他结果');
      }
    }
  } finally {
    await closeBrowser(handle);
  }
})().catch((e) => {
  console.error('\n✗ 失败：', e.message);
  process.exit(1);
});
