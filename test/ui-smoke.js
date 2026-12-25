'use strict';
/** UI 冒烟测试：真实打开 Web 界面，填网址、点击按钮、等结果渲染。 */
const path = require('path');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright-core');

const PORT = process.env.PORT || 7799;
const BASE = `http://127.0.0.1:${PORT}`;
const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-quiz.html')).href;

(async () => {
  const b = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-crash-reporter', '--disable-breakpad'],
  });
  const p = await b.newPage({ viewport: { width: 1100, height: 900 } });
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

  await p.goto(BASE, { waitUntil: 'networkidle' });
  await p.waitForFunction(() => !/读取配置/.test(document.querySelector('#meta').textContent));

  const meta = await p.textContent('#meta');
  console.log('meta:', meta.replace(/\s+/g, ' ').trim());

  await p.fill('#url', FIXTURE);
  await p.click('#go');
  await p.waitForSelector('.q .ans', { timeout: 60000 });
  await p.waitForTimeout(400);

  const answers = await p.$$eval('.q .ans', (els) => els.map((e) => e.textContent.trim()));
  const stems = await p.$$eval('.q .stem', (els) => els.map((e) => e.textContent.trim().slice(0, 20)));
  const correct = await p.$$eval('.opt.correct .lb', (els) => els.map((e) => e.textContent.trim()));
  const status = await p.textContent('#status');

  console.log('answers:', answers.join(' | '));
  console.log('correct marks:', correct.join(','));
  console.log('status:', status.trim());
  console.log('page errors:', errs.length ? errs : 'none');

  await p.screenshot({ path: path.join(__dirname, 'ui-screenshot.png'), fullPage: true });

  await b.close();

  const okAll = answers.length === 3 && correct.join('') === 'BCB' && errs.length === 0;
  console.log(okAll ? '\nUI 冒烟测试通过' : '\nUI 冒烟测试失败');
  process.exit(okAll ? 0 : 1);
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
