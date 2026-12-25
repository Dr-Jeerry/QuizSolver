'use strict';
/** 界面冒烟：打开网页界面，检查标签页列表能显示出来 */
const { chromium } = require('playwright-core');

(async () => {
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-sandbox'] });
  const page = await b.newPage({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.goto('http://127.0.0.1:7788', { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);

  const tabsCount = await page.locator('.tabrow').count();
  console.log('标签页行数:', tabsCount);
  const firstTab = tabsCount ? await page.locator('.tabrow .t').first().innerText() : '';
  console.log('第一个标签页:', firstTab);

  // 选中并开始
  if (tabsCount) {
    await page.locator('.tabrow').first().click();
    await page.waitForTimeout(300);
    await page.locator('#go').click();
    console.log('已点击开始，等待结果…');
    await page.waitForSelector('#results .q', { timeout: 120000 });
    await page.waitForTimeout(1500);
    const answers = await page.locator('#results .q .ans').allInnerTexts();
    console.log('答案卡片:', answers.join(' | '));
    const marks = await page.locator('#results .opt.correct').count();
    console.log('正确选项高亮数:', marks);
    const status = await page.locator('#status').innerText();
    console.log('状态:', status);
  }

  await page.screenshot({ path: 'test/ui-attach.png', fullPage: true });
  console.log('截图已存 test/ui-attach.png');
  console.log('页面错误:', errors.length ? errors : '无');
  await b.close();
  process.exit(errors.length ? 1 : 0);
})().catch((e) => { console.error('失败:', e.message); process.exit(1); });
