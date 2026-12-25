'use strict';
/**
 * iframe 支持测试。
 *
 * 背景：用户反馈「实时监测经常识别不到题目」。根因是考试站（超星、学习通、
 * 各类在线考试系统）普遍把题目和「下一题」按钮放在 iframe 里，而早期实现
 * 只扫顶层 document，还会主动把 iframe 从克隆体里删掉。
 * 实测典型页面：顶层只有 37 字 + 0 个输入框，iframe 里有 12 个选项。
 *
 * 本测试覆盖：grabPage 穿透、pageSignature 反映 iframe 变化、clickInPage
 * 跨 iframe 点选与坐标换算、locateNext/advancePage 找到 iframe 里的按钮。
 */
const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright-core');
const { serve } = require('./serve-fixture');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PROFILE = path.join(__dirname, '..', '.test-iframe-profile');
const CDP_PORT = 9355;
const WEB_PORT = 7795;

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) { pass++; console.log('  \x1b[32m✓\x1b[0m ' + name); }
  else { fail++; console.log('  \x1b[31m✗\x1b[0m ' + name + (detail ? '  → ' + detail : '')); }
};

async function waitPort(port, timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) return true; } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

(async () => {
  console.log('[iframe] 启动本地服务与浏览器…');
  const web = await serve(WEB_PORT);
  fs.rmSync(PROFILE, { recursive: true, force: true });

  const exe = fs.existsSync(EDGE) ? EDGE : CHROME;
  const page1 = `http://127.0.0.1:${WEB_PORT}/fixture-iframe-steps.html`;
  const child = spawn(exe, [
    `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check', '--headless=new', page1,
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  let browser = null;
  try {
    check('调试端口就绪', await waitPort(CDP_PORT));
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find((p) => p.url().includes('fixture-iframe-steps')) || ctx.pages()[0];
    await page.waitForTimeout(1600);
    await page.addScriptTag({ path: require.resolve('../extension/page-actions.js') });
    check('page-actions 注入成功',
      await page.evaluate(() => !!(globalThis.__quizActions && globalThis.__quizActions.grabPage)));

    // ---- 1) grabPage 必须读到 iframe 里的题目 ----
    const g1 = await page.evaluate(() => {
      const g = globalThis.__quizActions.grabPage(15000);
      return { text: g.text, inputs: g.hasInputs, frames: g.frames, hasNext: g.hasNext, nextText: g.nextText };
    });
    check('grabPage 读到 iframe 里的题干', /HTTP 协议默认使用的端口号/.test(g1.text), g1.text.slice(0, 80));
    check('grabPage 读到 iframe 里的选项', /A\. 21/.test(g1.text) && /B\. 80/.test(g1.text), g1.text.slice(0, 120));
    check('grabPage 统计到 iframe 里的输入框', g1.inputs === 4, String(g1.inputs));
    check('grabPage 报告读取到 1 个 iframe', g1.frames.read === 1 && g1.frames.blocked === 0, JSON.stringify(g1.frames));
    check('grabPage 找到 iframe 里的「下一题」', g1.hasNext && /下一题/.test(g1.nextText), g1.nextText);
    check('顶层文字没被丢掉（顶栏/侧边栏仍在）', /在线考试系统/.test(g1.text));

    // ---- 2) pageSignature 必须反映 iframe 内部的变化 ----
    const sig1 = await page.evaluate(() => globalThis.__quizActions.pageSignature());
    check('pageSignature 含 iframe 里的题干', /端口号/.test(sig1), String(sig1).slice(0, 100));

    // ---- 3) locateNext 能找到 iframe 里的按钮，且坐标已换算到顶层 ----
    const loc = await page.evaluate(() => globalThis.__quizActions.locateNext({ allowSubmit: false }));
    check('locateNext 找到「下一题」', loc.found && loc.kind === 'next', JSON.stringify(loc));
    check('locateNext 命中检测通过', loc.hittable === true, 'coveredBy=' + loc.coveredBy);
    check('按钮坐标落在 iframe 区域内（x>200）', loc.point && loc.point.x > 200, JSON.stringify(loc.point));

    // ---- 4) advancePage 真的翻页，指纹随之变化 ----
    const adv1 = await page.evaluate(() => globalThis.__quizActions.advancePage({ allowSubmit: false }));
    check('advancePage 点击成功', adv1.clicked === true && adv1.kind === 'next', JSON.stringify(adv1));
    await page.waitForTimeout(900);
    const sig2 = await page.evaluate(() => globalThis.__quizActions.pageSignature());
    check('iframe 内翻页后指纹变化', sig1 !== sig2);
    const g2 = await page.evaluate(() => {
      const g = globalThis.__quizActions.grabPage(15000);
      return g.text;
    });
    check('翻页后读到第 2 题', /x \+ 3 = 10/.test(g2), g2.slice(0, 100));

    // ---- 5) clickInPage 跨 iframe 点选 ----
    const clicked = await page.evaluate((answers) =>
      globalThis.__quizActions.clickInPage(answers), [{ answer: 'C' }]);
    check('clickInPage 在 iframe 里点选成功', clicked[0] && clicked[0].clicked === true, JSON.stringify(clicked[0]));
    check('clickInPage 报告 label-prefix 命中', clicked[0] && clicked[0].how === 'label-prefix', clicked[0] && clicked[0].how);
    check('clickInPage 返回顶层视口坐标', clicked[0] && clicked[0].points && clicked[0].points[0] && clicked[0].points[0].x > 200,
      JSON.stringify(clicked[0] && clicked[0].points));

    const checked = await page.evaluate(() => {
      const f = document.querySelector('iframe');
      const d = f && f.contentDocument;
      if (!d) return 'NO_FRAME';
      return Array.from(d.querySelectorAll('input:checked')).map((i) => i.value).join('');
    });
    check('iframe 内 DOM 真实选中 C', checked === 'C', String(checked));

    // ---- 6) 最后一题：只有提交，没有下一题 ----
    await page.evaluate(() => globalThis.__quizActions.advancePage({ allowSubmit: false }));
    await page.waitForTimeout(800);
    const last = await page.evaluate(() => {
      const g = globalThis.__quizActions.grabPage(15000);
      return { hasNext: g.hasNext, hasSubmit: g.hasSubmit, submitText: g.submitText };
    });
    check('最后一题没有「下一题」', last.hasNext === false);
    check('最后一题有「提交答案」', last.hasSubmit === true, last.submitText);
    const advLast = await page.evaluate(() => globalThis.__quizActions.advancePage({ allowSubmit: false }));
    check('不点提交时返回 only-submit', advLast.clicked === false && advLast.reason === 'only-submit', JSON.stringify(advLast));

    // ---- 7) 跨域 iframe 要能被识别出来（读不到，但要让调用方知道）----
    const cross = await page.evaluate(async () => {
      const f = document.createElement('iframe');
      f.src = 'http://127.0.0.1:1/nope.html'; // 不同端口 = 跨域
      document.body.appendChild(f);
      await new Promise((r) => setTimeout(r, 600));
      const g = globalThis.__quizActions.grabPage(15000);
      f.remove();
      return g.frames;
    });
    check('跨域 iframe 计入 blocked', cross.blocked >= 1, JSON.stringify(cross));
  } finally {
    if (browser) { try { await browser.close(); } catch (_) {} }
    web.close();
    require('./kill-own').killOwnBrowser(PROFILE);
    await new Promise((r) => setTimeout(r, 1200));
    for (let i = 0; i < 6; i++) {
      try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; }
      catch (_) { await new Promise((r) => setTimeout(r, 600)); }
    }
  }

  console.log('\niframe 支持测试：' + (fail === 0 ? '\x1b[32m' : '\x1b[31m') + pass + ' 通过\x1b[0m，' + fail + ' 失败');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常：', e.message);
  process.exit(1);
});
