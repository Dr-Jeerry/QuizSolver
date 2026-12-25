'use strict';
/**
 * 真实鼠标测试：页面只响应 isTrusted 的点击事件。
 * 验证「DOM 点击失败 → 自动降级为真实鼠标」这条路径真的能翻页。
 */
const { chromium } = require('playwright-core');
const path = require('path');

const FIXTURE = 'file:///' + path.resolve(__dirname, 'fixture-trusted.html').replace(/\\/g, '/');

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

(async () => {
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-sandbox'] });
  const page = await b.newPage({ viewport: { width: 1100, height: 800 } });

  await page.goto(FIXTURE);
  const { clickNext, ensureActions, diagnose, clickAnswers } = require('../src/browser');

  console.log('[1] 注入与诊断');
  const injected = await ensureActions(page);
  ok('page-actions.js 注入成功', injected);
  const diag = await diagnose(page);
  ok('诊断能列出「下一题」按钮', diag.buttons.some((x) => x.kind === 'next'), JSON.stringify(diag.buttons.map((x) => x.text)));
  const nextBtn = diag.buttons.find((x) => x.kind === 'next');
  ok('「下一题」是 div（不是 button）', nextBtn && nextBtn.tag === 'div', nextBtn && nextBtn.tag);
  ok('诊断给出了可点坐标', nextBtn && nextBtn.x > 0 && nextBtn.y > 0, JSON.stringify(nextBtn));

  console.log('[2] 合成点击应该无效');
  // 先验证：纯 DOM 点击（非 isTrusted）翻不了页
  const domClickResult = await page.evaluate(() => {
    const el = document.querySelector('#next');
    el.click();
    return document.querySelector('#card').innerText.slice(0, 20);
  });
  await page.waitForTimeout(300);
  const stillQ1 = await page.evaluate(() => document.querySelector('#card').innerText.slice(0, 20));
  ok('el.click() 确实翻不动（对照组）', stillQ1.includes('HTTP'), stillQ1);

  console.log('[3] 真实鼠标翻页');
  const before = await page.evaluate(() => document.querySelector('#card').innerText.slice(0, 30));
  const step = await clickNext(page, {});
  await page.waitForTimeout(700);
  const after = await page.evaluate(() => document.querySelector('#card').innerText.slice(0, 30));
  ok('clickNext 报告成功', step.clicked, JSON.stringify(step));
  ok('走的是真实鼠标（mouse=true）', step.mouse === true, JSON.stringify(step));
  ok('页面确实翻到了第 2 题', after !== before && after.includes('x + 3'), 'before=' + before + ' after=' + after);

  console.log('[4] 连续翻到底');
  let pages = 2; // 上面第 3 步已经翻到第 2 题了
  for (let i = 0; i < 6; i++) {
    const s = await clickNext(page, {});
    if (!s.clicked) break;
    await page.waitForTimeout(700);
    pages++;
  }
  const lastText = await page.evaluate(() => document.querySelector('#card').innerText.slice(0, 40));
  ok('一共翻到 3 页', pages === 3, '实际 ' + pages + '（已翻 ' + (pages-1) + ' 次）');
  ok('停在最后一题', lastText.includes('光合作用'), lastText);
  const nextHidden = await page.evaluate(() => getComputedStyle(document.querySelector('#next')).display === 'none');
  ok('最后一题「下一题」已隐藏', nextHidden);

  console.log('[5] 选项点选（真实鼠标兜底）');
  await page.goto(FIXTURE);
  await ensureActions(page);
  const res = await clickAnswers(page, [{ answer: 'B' }, { answer: 'C' }, { answer: 'B' }]);
  ok('返回了 3 条结果', res.length === 3, res.length);
  const checked = await page.evaluate(() =>
    Array.from(document.querySelectorAll('input[type=radio]')).filter((x) => x.checked).map((x) => x.value)
  );
  ok('第 1 题选中 B', checked[0] === 'B', JSON.stringify(checked));

  await page.screenshot({ path: 'test/trusted.png' });
  await b.close();

  console.log('\n真实鼠标测试：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常：', e.message);
  process.exit(1);
});
