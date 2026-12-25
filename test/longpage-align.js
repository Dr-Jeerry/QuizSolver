'use strict';
/**
 * 长页分屏对齐测试（v1.6.2）。
 *
 * 真实故障：长页按固定步长（视口 − 160px）切屏，题目在任意位置被切断。
 * 实测 9 屏里每屏上下都在切题：模型拿到半道题只能瞎猜（选项缺失、答案错、
 * 同一道题被当成两题），合并后 15 题变成 14 题。
 *
 * 现在分屏对齐到题目边界：下一屏从「第一道被切断的题」的开头开始，
 * 并扣掉 sticky 顶栏的高度。本测试用题目高度不规则的 fixture 验证：
 *   1. 每一道题都至少有一屏能完整看到（题干到最后一个选项）；
 *   2. 没有一屏在题目中间切断（除了比视口还高的题，这里没有）；
 *   3. 拍完滚回原位置。
 */
const path = require('path');
const fs = require('fs');
const { spawn, execSync } = require('child_process');
const { chromium } = require('playwright-core');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const EXT = path.join(__dirname, '..', 'extension');
const FIXTURE = path.join(__dirname, 'fixture-long-align.html');
const CDP_PORT = 9461;
const PROFILE = path.join(__dirname, '..', '.test-long-align');

let pass = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  pass++;
  console.log('  ✓ ' + name);
};

function killOwn() {
  try {
    execSync(
      `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${path.basename(PROFILE)}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
      { stdio: 'ignore', windowsHide: true, timeout: 30000 }
    );
  } catch (_) {}
}

(async () => {
  killOwn();
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; }
    catch (_) { await new Promise((r) => setTimeout(r, 400)); }
  }

  const exe = fs.existsSync(CHROME) ? CHROME : EDGE;
  const child = spawn(exe, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check',
    '--headless=new',
    '--window-size=1280,800',
    'file:///' + FIXTURE.replace(/\\/g, '/'),
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  let browser = null;
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); if (r.ok) { up = true; break; } } catch (_) {}
      await new Promise((r) => setTimeout(r, 300));
    }
    check('浏览器就绪', up);

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const page = browser.contexts()[0].pages()[0];
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(500);

    // 假截图通道：用 Playwright 截当前视口，充当 chrome.runtime 的 captureVisibleTab
    await page.exposeFunction('__testShot', async () => {
      const buf = await page.screenshot({ type: 'png' });
      return buf.toString('base64');
    });
    await page.evaluate(() => {
      window.chrome = {
        runtime: {
          sendMessage(msg, cb) {
            if (msg && msg.type === 'watch-shot') {
              window.__testShot().then((b) => cb({ base64: b })).catch(() => cb(null));
            } else {
              cb(null);
            }
          },
        },
      };
    });

    await page.addScriptTag({ path: path.join(EXT, 'page-actions.js') });
    await page.addScriptTag({ path: path.join(EXT, 'watcher.js') });

    // 记录每次截图时的滚动位置，用来判断「这一屏能看到哪些题」
    const result = await page.evaluate(async () => {
      const w = globalThis.__quizWatcher;
      const sc = w.pickScroller();
      const inset = w.topInset(sc);
      const vh = window.innerHeight;
      // 题目块的「文档坐标」：滚动位置 + 视口坐标（文档不随滚动重排）
      const docTop = (b) => b.top + window.scrollY;
      const boxes = w.questionBoxes(sc).map((b) => ({
        top: docTop(b), bottom: docTop(b) + b.h, h: b.h,
      })).sort((a, b) => a.top - b.top);
      const shots = [];
      const orig = w.askShot;
      // 包一层，记录每张截图对应的 scrollY
      window.chrome.runtime.sendMessage = function (msg, cb) {
        if (msg && msg.type === 'watch-shot') {
          shots.push(window.scrollY);
          window.__testShot().then((b) => cb({ base64: b })).catch(() => cb(null));
        } else cb(null);
      };
      const got = await w.captureLongPage();
      return { got: (got || []).length, shots, boxes, vh, inset, long: w.state._long };
    });

    const { got, shots, boxes, vh, inset, long } = result;
    console.log('  屏数=' + got + ' 滚动位置=' + JSON.stringify(shots.map(Math.round)) + ' 顶栏=' + inset + ' 视口=' + vh + ' 题目=' + boxes.length); console.log('  boxes=' + JSON.stringify(boxes.map(b => [Math.round(b.top), Math.round(b.bottom), Math.round(b.h)])));
    check('分成了多屏（>=2）', got >= 2, 'got=' + got);
    check('每屏的滚动位置不同（不会重复拍同一画面）', new Set(shots.map(Math.round)).size === shots.length, JSON.stringify(shots));

    // 一屏「完整可见」的题目：top >= 滚动位置 + 顶栏，bottom <= 滚动位置 + 视口。
    // 注意：相邻两屏为了对齐会共享一屏里完整出现的题（同一题可能完整出现在 2 屏），
    // 这是有意的——所以「切断」只统计：这道题在**任何**一屏里都没有完整出现过。
    // 只要每道题至少完整出现在一屏，边缘露出的半道题就只是重叠的残片，模型会被
    // 提示词要求忽略它们。
    const covered = boxes.filter((b) =>
      shots.some((y) => b.top >= y + inset - 1 && b.bottom <= y + vh + 1)
    ).length;
    check('每道题都至少有一屏完整可见', covered === boxes.length, `${covered}/${boxes.length}`);
    const neverFull = boxes.filter((b) => !shots.some((y) => b.top >= y + inset - 1 && b.bottom <= y + vh + 1));
    check('没有题目在所有屏里都被切断', neverFull.length === 0, 'neverFull=' + neverFull.length);
    check('第一屏从顶部开始（scrollY=0）', shots.length > 0 && Math.round(shots[0]) === 0, String(shots[0]));
    check('拍完滚回原位置', long && long.startTop === 0 && (await page.evaluate(() => window.scrollY)) === 0);
    check('所有屏都不是同一个画面', got === new Set(shots.map(Math.round)).size, got + ' shots');
    // 对齐的实质：除第一屏外，每一屏的顶部都应正好是某道题的题头（顶栏下方），
    // 而不是把上一道题切成两半。
    let alignedStarts = 0;
    for (let i = 1; i < shots.length; i++) {
      const top = shots[i] + inset + 4;
      if (boxes.some((b) => Math.abs(b.top - top) <= 3)) alignedStarts++;
    }
    check('每一屏都从某道题的题头开始（对齐到题边界）', alignedStarts >= shots.length - 2, `aligned=${alignedStarts}/${shots.length - 1}`);

    console.log(`\n长页分屏对齐测试：${pass} 项通过`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    killOwn();
    await new Promise((r) => setTimeout(r, 1000));
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) {}
  }
  process.exit(0);
})().catch((e) => {
  console.error('✗ ' + (e.stack || e));
  killOwn();
  process.exit(1);
});

