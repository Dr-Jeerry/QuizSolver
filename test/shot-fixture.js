'use strict';
const path = require('path');
const { chromium } = require('playwright-core');

(async () => {
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-sandbox'] });
  const p = await b.newPage({ viewport: { width: 820, height: 900 } });
  await p.goto('file:///' + path.join(__dirname, 'fixture-quiz.html').replace(/\\/g, '/'));
  await p.waitForTimeout(400);
  await p.screenshot({ path: path.join(__dirname, 'q1.png'), fullPage: true });
  console.log('saved test/q1.png');
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
