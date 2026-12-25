'use strict';
/** 界面冒烟：网址模式 + 逐题作答（自动下一题），验证分页渲染 */
const { chromium } = require('playwright-core');
const path = require('path');

const FIXTURE = 'file:///' + path.resolve(__dirname, 'fixture-steps.html').replace(/\\/g, '/');

(async () => {
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-sandbox'] });
  const page = await b.newPage({ viewport: { width: 1100, height: 1000 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.goto('http://127.0.0.1:7788', { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);

  // 切到网址标签页
  await page.locator('.tab[data-tab="url"]').click();
  await page.fill('#url', FIXTURE);
  // 开启逐题作答
  const chk = page.locator('#autoAdvance');
  if (!(await chk.isChecked())) await chk.check();
  await page.fill('#maxPages', '10');
  await page.waitForTimeout(200);

  await page.locator('#go').click();
  console.log('已开始逐题作答，等待结果…');
  await page.waitForSelector('#results .q', { timeout: 180000 });
  await page.waitForTimeout(2000);

  const pageHeads = await page.locator('#results .pagehead').count();
  const answers = await page.locator('#results .q .ans').allInnerTexts();
  const marks = await page.locator('#results .opt.correct').count();
  const status = await page.locator('#status').innerText();

  console.log('分页标题数:', pageHeads);
  console.log('答案卡片:', answers.join(' | '));
  console.log('正确选项高亮数:', marks);
  console.log('状态:', status);

  await page.screenshot({ path: 'test/ui-advance.png', fullPage: true });
  console.log('截图已存 test/ui-advance.png');
  console.log('页面错误:', errors.length ? errors : '无');

  const ok =
    pageHeads >= 4 &&
    answers.length === 4 &&
    answers.join('|').includes('AC') &&
    marks >= 5 &&
    errors.length === 0;
  await b.close();
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error('失败:', e.message); process.exit(1); });
