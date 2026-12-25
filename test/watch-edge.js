'use strict';
/**
 * Edge 上的扩展监测测试：确认同一份扩展代码在 Edge（Chromium 变体）里也能跑通。
 *
 * 与 watch-ext.js 的区别：
 *   - 用 msedge.exe 而不是 chrome.exe
 *   - 额外验证「扩展在 Edge 里注册成功」和「浮层用的是 Edge 的渲染」
 *
 * 验证点：
 *   1. Edge 能带扩展启动，service worker 注册成功
 *   2. watcher.js 注入后挂到 globalThis.__quizWatcher
 *   3. start() 后右下角出现浮层，且浮层里有题目和答案
 *   4. 用户点「下一题」后浮层跟着更新
 *   5. 全程 input:checked 恒为 0（真的没点页面）
 *   6. stop() 后浮层消失
 */
const path = require('path');
const fs = require('fs');
const { spawn, execSync } = require('child_process');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright-core');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CDP_PORT = 9391;
const PROFILE = path.join(__dirname, '..', '.test-watch-edge');
const EXT = path.join(__dirname, '..', 'extension');
const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-watch.html')).href;

let pass = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? '  —— ' + extra : ''));
  pass++;
  console.log('  ✓ ' + name);
};

/** 杀掉本测试启动的 Edge 进程（只认 profile 路径，不误伤用户自己的浏览器） */
function killOwnBrowser() {
  try {
    execSync(
      `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='msedge.exe'\\" | Where-Object { $_.CommandLine -like '*${path.basename(PROFILE)}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
      { stdio: 'ignore', windowsHide: true, timeout: 30000 }
    );
  } catch (_) {}
}

(async () => {
  if (!fs.existsSync(EDGE)) {
    console.log('没有装 Edge，跳过本测试。');
    process.exit(0);
  }

  // Windows 上浏览器进程退出有延迟，profile 目录可能还被占用，重试几次
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true });
      break;
    } catch (_) {
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  const child = spawn(
    EDGE,
    [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE}`,
      `--load-extension=${EXT}`,
      `--disable-extensions-except=${EXT}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--headless=new',
      FIXTURE,
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();

  let up = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (r.ok) { up = true; break; }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 300));
  }
  check('Edge 带扩展启动成功', up);

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find((p) => p.url().includes('fixture-watch')) || ctx.pages()[0];
  await page.waitForLoadState('domcontentloaded');

  // 确认扩展真的被 Edge 加载了（service worker 存在）
  let swOk = false;
  for (let i = 0; i < 30; i++) {
    const workers = ctx.serviceWorkers();
    if (workers.some((w) => w.url().includes('background.js'))) { swOk = true; break; }
    await page.waitForTimeout(300);
  }
  check('扩展 service worker 在 Edge 里注册成功', swOk);

  await page.addScriptTag({ path: path.join(EXT, 'page-actions.js') });
  await page.addScriptTag({ path: path.join(EXT, 'watcher.js') });
  check('watcher 注入成功', await page.evaluate(() => !!globalThis.__quizWatcher));

  const started = await page.evaluate(() =>
    globalThis.__quizWatcher.start({ server: 'http://127.0.0.1:7788', withShot: false, intervalMs: 2000 })
  );
  check('start 返回成功', started && started.ok, JSON.stringify(started));

  await page.waitForSelector('#__quiz_watch_panel__', { timeout: 15000 });
  check('浮层已出现', true);

  await page.waitForFunction(
    () => {
      const b = document.getElementById('qw-body');
      return b && /答案\s*[A-H]/.test(b.innerText);
    },
    null,
    { timeout: 90000 }
  );
  const firstText = await page.$eval('#qw-body', (el) => el.innerText);
  check('浮层显示答案', /答案\s*[A-H]/.test(firstText), firstText.slice(0, 120));
  check('浮层显示题干', /端口号|x \+ 3|光合作用/.test(firstText), firstText.slice(0, 120));
  check('浮层有「停」按钮', await page.isVisible('#qw-stop'));

  // 模拟用户自己翻页
  await page.click('#next');
  await page.waitForFunction(
    (prev) => {
      const b = document.getElementById('qw-body');
      return b && b.innerText !== prev && /答案\s*[A-H]/.test(b.innerText);
    },
    firstText,
    { timeout: 90000 }
  );
  const secondText = await page.$eval('#qw-body', (el) => el.innerText);
  check('用户翻页后浮层跟着更新', secondText !== firstText, secondText.slice(0, 120));

  const checked = await page.evaluate(
    () => document.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length
  );
  check('程序没点任何选项（checked=0）', checked === 0, String(checked));

  await page.screenshot({ path: path.join(__dirname, 'watch-edge.png') }).catch(() => {});

  await page.evaluate(() => globalThis.__quizWatcher.stop());
  await page.waitForTimeout(400);
  check('stop 后浮层消失', (await page.$('#__quiz_watch_panel__')) === null);

  await browser.close();
  // CDP 只断开连接，浏览器进程还在。自己起的实例要杀掉，
  // 否则 profile 目录被占用，下次运行前清理会失败。
  killOwnBrowser();
  await new Promise((r) => setTimeout(r, 1200));

  console.log(`\nEdge 监测测试：${pass} 项通过\n`);
  process.exit(0);
})().catch((e) => {
  killOwnBrowser();
  console.error('✗ ' + e.message);
  process.exit(1);
});
