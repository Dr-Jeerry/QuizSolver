'use strict';
/**
 * 整页跳转后自动接着监测（watch-nav）。
 *
 * 真实考试站常是「一题一页」：用户点下一题是整页跳转（location.href）。
 * 整页跳转会销毁 content script（浮层、定时器一起没了）。
 * 旧行为：background 在 onUpdated(loading) 直接把 WATCHING 删掉 →
 * 翻到第 2 题后监测静默消失，用户得重新点一次「开始监测」。
 *
 * 本测试真实加载扩展、走 background 的 toggleWatch：
 *   1. 开启监测 → 浮层出现、显示答案
 *   2. 用户点「下一题」→ 整页跳转到第 2 题 → 浮层**自动**重新出现并显示答案
 *   3. 全程没点任何选项
 *   4. 用户点「停止」后再翻页 → 浮层不会再冒出来
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');
const { chromium } = require('playwright-core');
const { createServer } = require('../server');
const { loadConfig } = require('../src/config');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const EXT = path.join(__dirname, '..', 'extension');
const PROFILE = path.join(__dirname, '..', '.test-watch-nav');
const CDP_PORT = 9434;
const SRV_PORT = 7834;
const WEB_PORT = 7835;

let pass = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  pass++;
  console.log('  ✓ ' + name);
};

function unpackedId(absPath) {
  const p = path.resolve(absPath).replace(/\//g, '\\');
  const hex = crypto.createHash('sha256').update(Buffer.from(p, 'utf16le')).digest('hex').slice(0, 32);
  return hex.replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
}

function killOwn() {
  try {
    execSync(
      `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${path.basename(PROFILE)}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
      { stdio: 'ignore', windowsHide: true, timeout: 30000 }
    );
  } catch (_) {}
}

(async () => {
  process.env.QUIZ_API_KEY = 'mock';
  const cfg = loadConfig();
  const server = createServer({ config: cfg });
  await new Promise((r) => server.listen(SRV_PORT, '127.0.0.1', r));

  // 静态题库页：一题一页，点下一题整页跳转
  const web = http.createServer((req, res) => {
    const file = path.join(__dirname, 'fixture-watch-nav.html');
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(file));
  });
  await new Promise((r) => web.listen(WEB_PORT, '127.0.0.1', r));

  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; }
    catch (_) { await new Promise((r) => setTimeout(r, 400)); }
  }

  const exe = fs.existsSync(EDGE) ? EDGE : CHROME;
  const child = spawn(exe, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE}`,
    `--load-extension=${EXT}`,
    `--disable-extensions-except=${EXT}`,
    '--no-first-run', '--no-default-browser-check',
    '--headless=new',
    `http://127.0.0.1:${WEB_PORT}/fixture-watch-nav.html?p=0`,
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
    const ctx = browser.contexts()[0];
    const extId = unpackedId(EXT);
    const page = ctx.pages().find((p) => p.url().includes('fixture-watch-nav')) || ctx.pages()[0];
    await page.waitForLoadState('domcontentloaded');
    check('打开的是第 1 题页面', /第 1 题/.test(await page.title()) || /第 1 题/.test(await page.innerText('body')), page.url());

    // 从扩展页面（扩展源）里操作，走真实路径：background.toggleWatch
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`, { timeout: 15000 });
    await popup.waitForTimeout(600);
    await popup.evaluate(async (port) => {
      await chrome.storage.local.set({ server: `http://127.0.0.1:${port}`, watchInterval: 1500, watchShot: true });
    }, SRV_PORT);

    const tabId = await popup.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url && x.url.includes('fixture-watch-nav'));
      return t ? t.id : null;
    });
    check('找到题目标签页', tabId != null);

    // 开启监测（右键菜单/快捷键最终调的就是 toggleWatch）
    await popup.evaluate((id) => chrome.runtime.sendMessage({ type: 'watch-toggle', tabId: id }), tabId);

    await page.waitForSelector('#__quiz_watch_panel__', { timeout: 20000 });
    check('第 1 题：浮层已出现', true);
    await page.waitForFunction(
      () => {
        const b = document.getElementById('qw-body');
        return b && /答案\s*[A-H]/.test(b.innerText);
      },
      null,
      { timeout: 60000 }
    );
    check('第 1 题：浮层显示答案', true);

    const q1 = await popup.evaluate(async () => {
      const r = await chrome.runtime.sendMessage({ type: 'watch-query', tabId: (await chrome.tabs.query({})).find((x) => x.url && x.url.includes('fixture-watch-nav')).id });
      return r;
    });
    check('background 记录为正在监测', q1 && q1.watching === true, JSON.stringify(q1));

    // 用户自己点「下一题」→ 整页跳转
    await page.click('#next');
    await page.waitForURL(/p=1/, { timeout: 15000 });
    await page.waitForLoadState('domcontentloaded');
    check('已整页跳转到第 2 题', /p=1/.test(page.url()), page.url());
    check('第 2 题题干正确', /x \+ 3/.test(await page.innerText('body')));

    // 关键断言：不重新点监测，浮层自己回来
    await page.waitForSelector('#__quiz_watch_panel__', { timeout: 20000 });
    check('整页跳转后浮层自动重新出现', true);
    await page.waitForFunction(
      () => {
        const b = document.getElementById('qw-body');
        return b && /答案\s*[A-H]/.test(b.innerText);
      },
      null,
      { timeout: 60000 }
    );
    check('第 2 题：浮层自动显示答案', true);

    const checked = await page.evaluate(
      () => document.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length
    );
    check('程序没点任何选项（checked=0）', checked === 0, String(checked));

    // 用户点「停止」→ 再翻页，不应该再自动起来
    await popup.evaluate((id) => chrome.runtime.sendMessage({ type: 'watch-toggle', tabId: id }), tabId);
    await page.waitForTimeout(600);
    check('停止后浮层消失', (await page.$('#__quiz_watch_panel__')) === null);

    const q2 = await popup.evaluate(async () => {
      const t = (await chrome.tabs.query({})).find((x) => x.url && x.url.includes('fixture-watch-nav'));
      return chrome.runtime.sendMessage({ type: 'watch-query', tabId: t.id });
    });
    check('停止后 background 不再认为在监测', q2 && q2.watching === false, JSON.stringify(q2));

    await page.click('#next');
    await page.waitForURL(/p=2/, { timeout: 15000 });
    await page.waitForTimeout(4000);
    check('停止后再翻页不会自动重新开始', (await page.$('#__quiz_watch_panel__')) === null);

    console.log(`\n整页跳转自动续监测测试：${pass} 项通过\n`);
  } finally {
    try { await browser?.close(); } catch (_) {}
    killOwn();
    await new Promise((r) => setTimeout(r, 1000));
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) {}
    await new Promise((r) => web.close(r));
    await new Promise((r) => server.close(r));
  }
  process.exit(0);
})().catch((e) => {
  killOwn();
  console.error('✗ ' + e.message);
  process.exit(1);
});
