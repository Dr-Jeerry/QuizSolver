'use strict';
/**
 * 跨域 iframe 测试。
 *
 * 真实考试站常把题目放在另一个域名的 iframe 里（如超星的 mooc1.chaoxing.com）。
 * 页面内脚本受同源策略限制读不到（contentDocument 为 null），扩展的
 * grabPage 也拿不到——但 Playwright 能进入任意 frame。
 * 本测试验证「命令行/服务端模式」在跨域 iframe 下仍能取到题目、找到按钮、翻页。
 *
 * 注：浏览器扩展受同源策略限制，跨域 iframe 只能靠截图识别（watch 模式
 * 默认带截图，所以仍然可用）。
 */
const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright-core');
const { serve } = require('./serve-fixture');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PROFILE = path.join(__dirname, '..', '.test-iframe-cross-profile');
const CDP_PORT = 9356;
const WEB_PORT = 7796;
const PAGE = `http://127.0.0.1:${WEB_PORT}/fixture-iframe-cross.html`;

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
  console.log('[跨域 iframe] 启动本地服务与浏览器…');
  const web = await serve(WEB_PORT);
  fs.rmSync(PROFILE, { recursive: true, force: true });

  const exe = fs.existsSync(EDGE) ? EDGE : CHROME;
  const child = spawn(exe, [
    `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check', '--headless=new', PAGE,
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  let browser = null;
  try {
    check('调试端口就绪', await waitPort(CDP_PORT));
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find((p) => p.url().includes('fixture-iframe-cross')) || ctx.pages()[0];
    await page.waitForTimeout(2200);

    // 1) 确认这真的是跨域：页面内脚本读不到 iframe 内容
    const crossInfo = await page.evaluate(() => {
      const f = document.querySelector('#qframe');
      if (!f) return { ok: false };
      let readable = false;
      try { readable = !!f.contentDocument; } catch (_) { readable = false; }
      return { ok: true, readable };
    });
    check('iframe 确实是跨域的（页面内读不到）', crossInfo.ok && crossInfo.readable === false, JSON.stringify(crossInfo));

    // 2) 页面内 grabPage 只能拿到顶层（证明扩展在此场景下受限）
    const g = await page.evaluate(() => {
      // 注入 page-actions 需要 addScriptTag，这里直接内联一个最小版本判断
      const body = document.body;
      return { topText: String(body.innerText || '').slice(0, 120) };
    });
    check('顶层文字只有侧边栏（无题干）', !/HTTP 协议默认使用的端口号/.test(g.topText), g.topText.slice(0, 60));

    // 3) Playwright 层：能进 frame 读到题干
    const browserApi = require('../src/browser');
    const text = await browserApi.extractPageText(page, 15000);
    check('extractPageText 读到跨域 iframe 里的题干', /HTTP 协议默认使用的端口号/.test(text), text.slice(0, 120));
    check('extractPageText 读到选项', /A\. 21/.test(text) && /B\. 80/.test(text));
    check('extractPageText 同时保留顶层文字', /在线考试系统/.test(text));

    // 4) 指纹能反映跨域 frame 的变化
    const sig1 = await browserApi.getPageSignature(page);
    check('pageSignature 含跨域 iframe 里的题干', /端口号/.test(sig1), String(sig1).slice(0, 100));

    // 5) 找到并点击跨域 frame 里的「下一题」
    const nav = await browserApi.inspectNavigation(page);
    check('inspectNavigation 找到跨域 frame 里的「下一题」',
      !!(nav.next && nav.next.found && /下一题/.test(nav.next.text)), JSON.stringify(nav));

    const step = await browserApi.clickNext(page, { allowSubmit: false });
    check('clickNext 在跨域 frame 里点击成功', step.clicked === true && step.kind === 'next', JSON.stringify(step));
    check('标记为跨域 frame 点击', step.frame === true, JSON.stringify(step));

    await page.waitForTimeout(800);
    const sig2 = await browserApi.getPageSignature(page);
    check('跨域 iframe 翻页后指纹变化', sig1 !== sig2);

    const text2 = await browserApi.extractPageText(page, 15000);
    check('翻页后读到第 2 题', /x \+ 3 = 10/.test(text2), text2.slice(0, 120));

    // 6) 跨域 iframe 里的选项必须能点上。
    // 页面内 clickInPage 只能钻同源 iframe，跨域的 contentDocument 是 null，
    // 所以 clickAnswers 会转到 clickInFrames 逐 frame 注入。
    const frame2 = page.frames().find((f) => f.url().includes('fixture-quiz-steps-inner'));
    const clicked = await browserApi.clickAnswers(page, [{ answer: 'C' }]);
    check('跨域 iframe 里点选成功', clicked[0] && clicked[0].clicked === true, JSON.stringify(clicked));
    const checkedInFrame = await frame2.evaluate(
      () => Array.from(document.querySelectorAll('input:checked')).map((i) => i.value)
    );
    check('跨域 iframe 内 DOM 真实选中 C', checkedInFrame.join('') === 'C', JSON.stringify(checkedInFrame));
    check('点选结果标记 checked=true', clicked[0] && clicked[0].checked === true, JSON.stringify(clicked[0]));
    // 坐标必须换算到顶层视口，否则真实鼠标会点偏
    const pt = clicked[0] && clicked[0].points && clicked[0].points[0];
    check('点选坐标已换算到顶层（x>200）', !!pt && pt.x > 200, JSON.stringify(pt));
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

  console.log('\n跨域 iframe 测试：' + (fail === 0 ? '\x1b[32m' : '\x1b[31m') + pass + ' 通过\x1b[0m，' + fail + ' 失败');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常：', e.message);
  process.exit(1);
});
