'use strict';
const path = require('path');
const { chromium } = require('playwright-core');

(async () => {
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-sandbox'] });
  const p = await b.newPage({ viewport: { width: 1000, height: 760 } });
  await p.goto('http://127.0.0.1:7788', { waitUntil: 'networkidle' });
  await p.waitForTimeout(700);
  await p.screenshot({ path: path.join(__dirname, 'running.png') });
  console.log('status:', (await p.textContent('#status')).trim());
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
