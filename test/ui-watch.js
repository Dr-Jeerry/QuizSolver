'use strict';
/**
 * 界面冒烟：监测模式。
 *
 * 验证网页界面上的「开始实时监测」按钮能跑起来、能显示答案、
 * 并且**不会**去点页面（这个页面是服务端自己开的，测试只看界面行为）。
 */
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const BASE = 'http://127.0.0.1:7788';
const FIXTURE = 'file:///' + path.join(__dirname, 'fixture-watch.html').replace(/\\/g, '/');

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  let pass = 0;
  const check = (name, cond, extra) => {
    if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
    pass++;
    console.log('  ✓ ' + name);
  };

  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });

    // 切到「网址模式」填本地测试页
    await page.click('.tab[data-tab="url"]');
    await page.fill('#url', FIXTURE);

    check('监测按钮存在', await page.isVisible('#watch'));

    await page.click('#watch');
    // 等第一条监测结果渲染出来
    await page.waitForSelector('#results .q', { timeout: 120000 });
    await page.waitForTimeout(1500);

    const heads = await page.$$eval('#results .q .head', (els) => els.length);
    check('结果区出现题目卡片', heads >= 1, String(heads));

    const text = await page.$eval('#results', (el) => el.innerText);
    check('显示答案 B', /答案\s*B/.test(text), text.slice(0, 120));
    check('含「实时」标记', /实时/.test(text));
    check('含「不会点击页面」说明', /不会点击页面|由你自己操作/.test(text));

    const status = await page.$eval('#watchStatus', (el) => el.textContent);
    check('监测状态有输出', !!status, status);

    const btnText = await page.$eval('#watch', (el) => el.textContent);
    check('按钮变成「停止」', /停止/.test(btnText), btnText);

    // 停止
    await page.click('#watch');
    await page.waitForTimeout(800);
    const after = await page.$eval('#watch', (el) => el.textContent);
    check('停止后按钮恢复', /开始实时监测/.test(after), after);

    check('没有页面错误', errors.length === 0, errors.join('; '));

    await page.screenshot({ path: path.join(__dirname, 'ui-watch.png'), fullPage: false });
    console.log(`\n界面监测冒烟：${pass} 项通过（截图 test/ui-watch.png）`);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error('✗ ' + e.message);
  process.exit(1);
});
