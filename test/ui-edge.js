'use strict';
/**
 * 界面冒烟：Edge 标签页列表要把「浏览器自带页」标灰且不可选。
 * 需要 Edge 已在 9223 端口带调试端口运行，且里面同时有题目页和新标签页。
 */
const path = require('path');
const { chromium } = require('playwright-core');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const UI = 'http://127.0.0.1:7788';

(async () => {
  let pass = 0;
  let fail = 0;
  const check = (name, cond, extra = '') => {
    if (cond) { pass++; console.log('  ✓', name); }
    else { fail++; console.log('  ✗', name, extra); }
  };

  const exe = require('fs').existsSync(CHROME) ? CHROME : EDGE;
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  try {
    await page.goto(UI, { waitUntil: 'domcontentloaded' });
    // 默认就是「已打开的网页」标签页
    await page.fill('#endpoint', 'http://127.0.0.1:9223');
    await page.click('#refresh');
    await page.waitForFunction(
      () => {
        const box = document.querySelector('#tabs');
        return box && box.dataset.loaded === '1' && box.querySelectorAll('.tabrow').length > 0;
      },
      null,
      { timeout: 30000 }
    );

    const rows = await page.$$eval('.tabrow', (els) =>
      els.map((e) => ({ url: e.dataset.url, junk: e.dataset.junk === '1', cls: e.className }))
    );
    console.log('  标签页：', rows.map((r) => (r.junk ? '[自带]' : '[页面]') + r.url.slice(-40)).join('\n           '));

    check('列出了标签页', rows.length > 0, String(rows.length));
    check('至少有一个正常题目页', rows.some((r) => !r.junk), JSON.stringify(rows));
    // 自带页不一定是新标签页：这次实测 Edge 弹的是 edge://sync-confirmation-dialog/。
    // 所以按「浏览器协议前缀 + ntp 新标签页」两类分别判断，不要只认 ntp。
    const edgeRows = rows.filter((r) => /^(edge|chrome|about|data):/i.test(r.url));
    check('edge:// 页面被标成 junk', edgeRows.every((r) => r.junk), JSON.stringify(edgeRows));
    const ntpRows = rows.filter((r) => /ntp\.msn\./.test(r.url));
    if (ntpRows.length) check('ntp 新标签页被标成 junk', ntpRows.every((r) => r.junk), JSON.stringify(ntpRows));
    check('题目页没被误标', rows.filter((r) => /fixture-/.test(r.url)).every((r) => !r.junk), JSON.stringify(rows));
    check('junk 行带 junk 样式类', rows.filter((r) => r.junk).every((r) => r.cls.includes('junk')));
    check('junk 行显示「浏览器页」标记', (await page.$$('.jtag')).length > 0);

    // 点 junk 行不该被选中
    const junkIdx = rows.findIndex((r) => r.junk);
    if (junkIdx >= 0) {
      await page.click(`.tabrow:nth-child(${junkIdx + 1})`);
      const sel = await page.$$eval('.tabrow.sel', (els) => els.map((e) => e.dataset.url));
      check('点自带页不会被选中', !sel.some((u) => /ntp\.msn|newtab/.test(u)), JSON.stringify(sel));
      const st = await page.textContent('#status');
      check('点自带页给出解释', /浏览器自带|新标签页|题目页/.test(st || ''), st);
    }

    check('无页面错误', errors.length === 0, errors.join('; '));
    await page.screenshot({ path: path.join(__dirname, 'ui-edge-tabs.png'), fullPage: false });
    console.log('  截图：test/ui-edge-tabs.png');
  } finally {
    await browser.close();
  }

  console.log(`\nEdge 界面测试：${pass} 通过，${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常：', e.message);
  process.exit(1);
});
