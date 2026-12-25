'use strict';
/**
 * 界面多选冒烟：服务需已启动（默认 7788）。
 * 上传/填入多选页网址 → 等结果 → 断言多选徽章与多个正确高亮。
 */
const path = require('path');
const http = require('http');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright-core');

const PORT = Number(process.env.PORT || 7788);

function serveFixture() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(require('fs').readFileSync(path.join(__dirname, 'fixture-multi.html')));
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

(async () => {
  const srv = await serveFixture();
  const fixtureURL = `http://127.0.0.1:${srv.address().port}/fixture-multi.html`;
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-sandbox'] });
  const page = await b.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.click('.tab[data-tab=\"url\"]');
  await page.fill('#url', fixtureURL);
  await page.click('#go');
  await page.waitForSelector('#results .q', { timeout: 180000 });
  await page.waitForTimeout(1500);

  const multi = await page.$$eval('#results .badge.multi', (els) => els.length);
  const answers = await page.$$eval('#results .ans', (els) => els.map((e) => e.textContent.trim()));
  const correctCounts = await page.$$eval('#results .q', (qs) =>
    qs.map((q) => q.querySelectorAll('.opt.correct').length)
  );

  console.log('多选徽章数:', multi);
  console.log('答案:', answers.join(' | '));
  console.log('每题正确高亮数:', correctCounts.join(','));
  console.log('页面错误:', errors.length ? errors : '无');

  await page.screenshot({ path: path.join(__dirname, 'ui-multi.png'), fullPage: false });

  const ok = multi === 2 && answers.some((a) => a.includes('ABC')) && answers.some((a) => a.includes('AC'))
    && correctCounts.filter((c) => c === 3).length >= 1 && errors.length === 0;
  await b.close();
  srv.close();
  if (!ok) { console.error('✗ 界面多选冒烟失败'); process.exit(1); }
  console.log('✓ 界面多选冒烟通过');
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
