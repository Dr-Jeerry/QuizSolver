'use strict';
/**
 * 监测模式 + 只认截图 的界面冒烟：
 * 选「只认截图」，对着 canvas 页跑监测，确认能出答案。
 * 用真实模型（需 config.json 配好密钥）。
 */
const path = require('path');
const { chromium } = require('playwright-core');

const BASE = process.env.QUIZ_UI_BASE || 'http://127.0.0.1:7788';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const fixture = 'file:///' + path.join(__dirname, 'fixture-canvas.html').replace(/\\/g, '/');

(async () => {
  let pass = 0;
  let fail = 0;
  const check = (n, c, x = '') => { c ? (pass++, console.log('  \u2713', n)) : (fail++, console.log('  \u2717', n, x)); };

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1200, height: 1100 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(700);

    await page.click('.tab[data-tab="url"]');
    await page.waitForTimeout(200);
    await page.selectOption('#recognizeMode', 'image');
    await page.fill('#url', fixture);
    await page.uncheck('#autoClick');

    await page.click('#watch');
    // 监测模式下，第一次识别完成后就会渲染 .watchcard
    const ok = await page.waitForFunction(
      () => !!document.querySelector('.watchcard'),
      null,
      { timeout: 120000 }
    ).then(() => true).catch(() => false);

    check('监测模式产出结果卡片', ok);
    if (ok) {
      // .watchcard 只是头部横幅，题目卡片是它后面的 .q
      const head = await page.$eval('.watchcard', (e) => e.textContent || '');
      check('头部显示「实时」', /实时/.test(head), head.slice(0, 60));
      check('头部说明不会点击页面', /不会点击页面|由你自己操作/.test(head), head.slice(0, 80));

      const results = await page.$eval('#results', (e) => e.textContent || '');
      check('结果区里有答案', /答案\s*[A-H]/.test(results), results.slice(0, 120));
      check('结果区里有题干', /HTTP|端口|x \+ 3|光合作用/.test(results), results.slice(0, 120));
      const correct = await page.$$eval('#results .opt.correct', (els) => els.length);
      check('正确选项有高亮', correct >= 1, String(correct));

      await page.screenshot({ path: path.join(__dirname, 'ui-watch-image.png'), fullPage: false });
      console.log('  截图：test/ui-watch-image.png');
    }

    // 停掉
    const btn = await page.$('#watch');
    if (btn) {
      await page.click('#watch');
      await page.waitForTimeout(800);
      const label = await page.$eval('#watch', (e) => e.textContent);
      check('停止后按钮恢复', /开始实时监测/.test(label), label);
    }

    check('无页面错误', errors.length === 0, errors.join(' | '));
  } catch (e) {
    fail++;
    console.log('  \u2717 测试异常：', e.message);
  } finally {
    await browser.close();
  }

  console.log(`\n界面监测 + 只认截图测试：${pass} 通过，${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
})();
