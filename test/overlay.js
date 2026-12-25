/**
 * 遮罩测试：验证 MAA 的 ensure_hittable 机制。
 *
 * 场景：页面上有一层全屏透明遮罩（z-index 9999），正好盖住「下一题」。
 * 不做命中检测时，真实鼠标会点到遮罩上 —— 表现就是「点了没反应」。
 *
 * 期望：
 *   1. locateNext 报告 hittable=false，并指出遮挡者；
 *   2. 不做处理直接点，页面不会翻页（对照组）；
 *   3. clickNext 能自动识别遮挡、临时放行、成功翻页。
 */
const path = require('path');
const { pathToFileURL } = require('url');
const {
  launchBrowser, closeBrowser, ensureActions,
} = require('../src/browser');

const { clickNext, getPageSignature, realClick } = require('../src/browser');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? '  → ' + extra : ''}`);
  }
}

(async () => {
  const file = path.join(__dirname, 'fixture-overlay.html');
  const url = pathToFileURL(file).href;

  const handle = await launchBrowser({
    headless: true,
    browserChannel: 'chrome',
    waitAfterLoadMs: 300,
    maxScreenshotHeight: 6000,
  });

  const page = await handle.context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(300);

  console.log('\n[遮罩测试] 页面已加载');

  const ok = await ensureActions(page);
  check('注入 page-actions.js 成功', ok === true);

  // 1) 命中检测
  const loc = await page.evaluate(() => globalThis.__quizActions.locateNext({ allowSubmit: false }));
  check('找到「下一题」', !!loc && loc.found && loc.kind === 'next', JSON.stringify(loc));
  check('识别出按钮被遮罩盖住', loc && loc.hittable === false, `hittable=${loc && loc.hittable}`);
  check('指出了遮挡元素', !!loc && /div/i.test(loc.coveredBy || ''), `coveredBy=${loc && loc.coveredBy}`);

  // 2) 对照组：不处理遮罩，直接点 → 应该翻不动
  const before = await getPageSignature(page);
  await realClick(page, loc.point);
  await page.waitForTimeout(700);
  const same = (await getPageSignature(page)) === before;
  const ate = await page.evaluate(() => window.__maskAte || 0);
  check('对照组：遮罩吃掉了点击', ate > 0, `__maskAte=${ate}`);
  check('对照组：页面没有翻页', same === true);

  // 3) clickNext 应自动处理遮罩
  const step = await clickNext(page, { allowSubmit: false });
  check('clickNext 报告点击成功', !!step && step.clicked === true, JSON.stringify(step));
  check('clickNext 走的是真实鼠标', !!step && step.mouse === true);
  await page.waitForTimeout(400);
  const idx = await page.evaluate(() => window.__idx());
  check('页面确实翻到了第 2 题', idx === 1, `idx=${idx}`);

  // 4) 再翻一次，确认可重复
  const step2 = await clickNext(page, { allowSubmit: false });
  check('第二次翻页也成功', !!step2 && step2.clicked === true, JSON.stringify(step2));
  await page.waitForTimeout(400);
  const idx2 = await page.evaluate(() => window.__idx());
  check('页面翻到了第 3 题', idx2 === 2, `idx=${idx2}`);

  // 5) 最后一题「下一题」隐藏 → 应报告未找到
  const step3 = await clickNext(page, { allowSubmit: false });
  check('最后一题不再翻页', !!step3 && step3.clicked === false, JSON.stringify(step3));

  await closeBrowser(handle);

  console.log(`\n结果：\x1b[32m${pass} 通过\x1b[0m，${fail ? `\x1b[31m${fail} 失败\x1b[0m` : '0 失败'}\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
