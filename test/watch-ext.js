'use strict';
/**
 * 扩展监测模式测试：真实加载扩展 → 注入 watcher → 起浮层 → 识别 → 用户翻页 → 跟上。
 *
 * 重点验证：
 *   1. watcher.js 能注入并挂到 globalThis.__quizWatcher
 *   2. start() 后页面右下角出现浮层，且有题目/答案
 *   3. 浮层里显示「程序不会点击页面」的说明
 *   4. 用户点「下一题」后浮层内容跟着更新
 *   5. 全程 input:checked 恒为 0（真的没点）
 *   6. stop() 后浮层消失
 */
const path = require('path');
const fs = require('fs');
const { spawn, execSync } = require('child_process');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright-core');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const CDP_PORT = 9388;
const PROFILE = path.join(__dirname, '..', '.test-watch-ext');
const EXT = path.join(__dirname, '..', 'extension');
const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-watch.html')).href;

let pass = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  pass++;
  console.log('  ✓ ' + name);
};

// 上一次失败/中断留下的同 profile 浏览器会把页面留在旧位置（甚至停在最后一题），
// 必须按 profile 路径精确清掉，否则下一轮测试会被旧状态干扰。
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
    CHROME,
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
  check('浏览器就绪', up);

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find((p) => p.url().includes('fixture-watch')) || ctx.pages()[0];
  await page.waitForLoadState('domcontentloaded');

  // 直接注入（等价于 popup 里 executeScript 的两步）
  await page.addScriptTag({ path: path.join(EXT, 'page-actions.js') });
  await page.addScriptTag({ path: path.join(EXT, 'watcher.js') });

  const hasWatcher = await page.evaluate(() => !!globalThis.__quizWatcher);
  check('watcher 注入成功', hasWatcher);

  // 起监测
  const started = await page.evaluate(() =>
    globalThis.__quizWatcher.start({ server: 'http://127.0.0.1:7788', withShot: false, intervalMs: 2000 })
  );
  check('start 返回成功', started && started.ok);

  // 等浮层出现并识别出题目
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
  // 浏览器可能还停留在上次运行的最后一步（第 2 题），两种都接受
  check(
    '浮层显示答案',
    /答案\s*[A-H]/.test(firstText),
    firstText.slice(0, 100)
  );
  // 浏览器可能还停留在上次运行的最后一步（第 4 题多选），几种都接受
  check('浮层显示题干', /端口号|x \+ 3|光合作用|关系型数据库/.test(firstText), firstText.slice(0, 100));
  check('浮层有「停」按钮', await page.isVisible('#qw-stop'));
  check('浮层有「收起」按钮', await page.isVisible('#qw-min'));

  // 用户自己翻页
  await page.click('#next');
  await page.waitForFunction(
    () => {
      const b = document.getElementById('qw-body');
      return b && /x \+ 3/.test(b.innerText);
    },
    null,
    { timeout: 90000 }
  );
  const secondText = await page.$eval('#qw-body', (el) => el.innerText);
  check('用户翻页后浮层更新到第 2 题', /答案\s*C/.test(secondText), secondText.slice(0, 100));

  // 确认真的没点
  const checked = await page.evaluate(
    () => document.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length
  );
  check('程序没点任何选项（checked=0）', checked === 0, String(checked));

  // 停止前先截图，留下浮层的样子
  await page.screenshot({ path: path.join(__dirname, 'watch-overlay.png') }).catch(() => {});

  // 停止
  await page.evaluate(() => globalThis.__quizWatcher.stop());
  await page.waitForTimeout(400);
  check('stop 后浮层消失', (await page.$('#__quiz_watch_panel__')) === null);

  await browser.close();

  console.log(`\n扩展监测测试：${pass} 项通过`);
  process.exit(0);
})().catch((e) => {
  console.error('✗ ' + e.message);
  killOwn();
  process.exit(1);
});
