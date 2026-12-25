'use strict';
/**
 * questionSignature 单测：验证「题目指纹」在作答时稳定、换题时才变。
 *
 * 用于「平台选中后自动翻页」的检测（2.2.3 修复）：
 *   - 填答案（contenteditable/textarea/input）不改指纹
 *   - 换题（题干变化）才改指纹
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
let passed = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  passed++;
  console.log('  ✓ ' + name);
};

const ACTIONS = fs.readFileSync(path.join(__dirname, '..', 'extension', 'page-actions.js'), 'utf8');

(async () => {
  const CDP = 9355;
  const PROFILE = path.join(__dirname, '..', '.test-qsig-profile');
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const exe = fs.existsSync(CHROME) ? CHROME : EDGE;
  const child = spawn(exe, [
    `--remote-debugging-port=${CDP}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check', '--headless=new', 'about:blank',
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${CDP}/json/version`); if (r.ok) { up = true; break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  check('调试端口就绪', up);

  const b = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`);
  const ctx = b.contexts()[0];
  const pg = ctx.pages()[0] || await ctx.newPage();

  await pg.setContent(`
    <div id="q"><h3>1. 1+1=?</h3><div id="ans" contenteditable="true"></div></div>
    <textarea id="txt"></textarea>
    <input id="inp" type="text">
    <button id="next">下一题</button>
  `);
  await pg.addScriptTag({ content: ACTIONS });
  await pg.evaluate(() => { if (typeof globalThis.__quizActions !== 'object') throw new Error('page-actions 注入失败'); });

  const sig1 = await pg.evaluate(() => globalThis.__quizActions.questionSignature());
  check('有题目指纹', typeof sig1 === 'string' && sig1.length > 0, String(sig1));

  // 1) contenteditable 填答案 → 指纹不变
  await pg.evaluate(() => { document.querySelector('#ans').textContent = '2'; });
  const sig2 = await pg.evaluate(() => globalThis.__quizActions.questionSignature());
  check('contenteditable 填答案后指纹不变', sig2 === sig1);

  // 2) textarea/input 填答案 → 指纹不变
  await pg.evaluate(() => { document.querySelector('#txt').value = 'x'; document.querySelector('#inp').value = 'y'; });
  const sig3 = await pg.evaluate(() => globalThis.__quizActions.questionSignature());
  check('textarea/input 填答案后指纹不变', sig3 === sig1);

  // 3) 换题（题干变化）→ 指纹变
  await pg.evaluate(() => { document.querySelector('#q h3').textContent = '2. 2+2=?'; });
  const sig4 = await pg.evaluate(() => globalThis.__quizActions.questionSignature());
  check('换题后指纹变化', sig4 !== sig1);

  await b.close();
  require('./kill-own').killOwnBrowser(PROFILE);
  await new Promise((r) => setTimeout(r, 1200));
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) {}

  console.log(`\nquestionSignature 测试：${passed} 项通过\n`);
  process.exit(0);
})().catch((e) => {
  console.error('\n失败：', e.message);
  process.exit(1);
});
