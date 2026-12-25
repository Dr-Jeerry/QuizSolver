// 界面冒烟：视觉坐标模式（canvas 页面，DOM 里没有题目）
const path = require('path');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright-core');

const BASE = process.env.QUIZ_UI_BASE || 'http://127.0.0.1:7788';
const ok = (c, m) => { console.log(`${c ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${m}`); if (!c) process.exitCode = 1; return c; };

(async () => {
  const url = pathToFileURL(path.join(__dirname, 'fixture-canvas.html')).href;
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.click('.tab[data-tab="url"]');
  await page.selectOption('#clickMode', 'visual');
  await page.fill('#url', url);
  await page.fill('#maxPages', '5');
  const adv = await page.$('#autoAdvance');
  if (adv && !(await adv.isChecked())) await adv.check();
  await page.click('#go');

  await page.waitForFunction(() => {
    const s = document.querySelector('#status');
    return s && (/^完成：/.test(s.textContent.trim()) || /失败|错误/.test(s.textContent));
  }, null, { timeout: 240000 });

  const status = await page.textContent('#status');
  const heads = await page.$$eval('.pagehead', (n) => n.map((x) => x.textContent.trim()));
  const answers = await page.$$eval('.q .ans', (n) => n.map((x) => x.textContent.trim()));
  const marks = await page.$$eval('.opt.correct', (n) => n.length);

  console.log('状态:', status);
  console.log('分页:', heads.length, heads.join(' | '));
  console.log('答案:', answers.join(' | '));
  ok(/完成/.test(status), '流程完成');
  ok(heads.length >= 3, `逐题翻页（${heads.length} 页）`);
  ok(answers.some((a) => /B/.test(a)), '含答案 B');
  ok(marks >= 3, `正确项高亮 ${marks} 个`);
  ok(errs.length === 0, '无页面错误' + (errs.length ? ': ' + errs[0] : ''));

  await page.screenshot({ path: path.join(__dirname, 'ui-visual.png'), fullPage: true });
  await browser.close();
  console.log(process.exitCode ? '有失败项' : '界面视觉模式通过');
})().catch((e) => { console.error(e); process.exit(1); });
