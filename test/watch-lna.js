'use strict';
/**
 * 本地网络访问（LNA）回归测试 —— 真实考试页上「连不上本地服务 Failed to fetch」的根因。
 *
 * 背景：
 *   扩展的 content script 里 fetch('http://127.0.0.1:7788/api/watch') 用的是
 *   **页面自己的源**。Chrome/Edge 的本地网络访问策略会拦住「公网页面 → 127.0.0.1」，
 *   实测在 mphylab.tongji.edu.cn 上得到 Failed to fetch，服务端日志一条都没有。
 *   而扩展页面（popup）fetch 同一个地址是 200。
 *
 * 修法：watcher.js 改走 chrome.runtime.sendMessage({type:'watch-post'}) 让
 *   background（扩展源，manifest 有 host_permissions http://127.0.0.1/*）代发。
 *
 * 本测试用「非回环地址」的页面来复现 LNA：
 *   - 页面从 http://<本机局域网IP>:7832/fixture-watch.html 打开（不是 127.0.0.1）
 *   - 按真实路径注入（chrome.scripting.executeScript → content script，有 chrome.runtime）
 *   - 断言：content script 直接 fetch 本地服务 → 失败；经 background 转发 → 浮层出现答案
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const os = require('os');
const { spawn, execSync } = require('child_process');
const { chromium } = require('playwright-core');
const { createServer } = require('../server');
const { loadConfig } = require('../src/config');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EXT = path.join(__dirname, '..', 'extension');
const PROFILE = path.join(__dirname, '..', '.test-lna2');
const CDP_PORT = 9433;
const SRV_PORT = 7831;   // 主服务（本地模型桩）
const WEB_PORT = 7832;   // 题库页面，绑 0.0.0.0 以便用非回环 IP 访问

let pass = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  pass++;
  console.log('  ✓ ' + name);
};

function lanIP() {
  const ifs = os.networkInterfaces();
  for (const k of Object.keys(ifs)) {
    for (const a of ifs[k] || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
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
  const ip = lanIP();
  if (!ip) { console.log('没有非回环 IPv4，跳过本测试。'); process.exit(0); }

  process.env.QUIZ_API_KEY = 'mock';
  const cfg = loadConfig();
  const server = createServer({ config: cfg });
  await new Promise((r) => server.listen(SRV_PORT, '127.0.0.1', r));

  // 题库静态服务（绑 0.0.0.0，用局域网 IP 访问 → 页面源不是 localhost）
  const web = http.createServer((req, res) => {
    const file = path.join(__dirname, 'fixture-watch.html');
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(file));
  });
  await new Promise((r) => web.listen(WEB_PORT, '0.0.0.0', r));

  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; }
    catch (_) { await new Promise((r) => setTimeout(r, 400)); }
  }

  const exe = fs.existsSync(EDGE) ? EDGE : CHROME;
  const child = spawn(exe, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check',
    `--load-extension=${EXT}`,
    `--disable-extensions-except=${EXT}`,
    '--headless=new',
    `http://${ip}:${WEB_PORT}/fixture-watch.html`,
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

    // 扩展 id：Edge 对同一路径的解压扩展会派生稳定的 id（与 version.js 里一致）。
    // 不能随便取第一个 service worker——浏览器内置扩展也有 background.js。
    const extId = 'ckgfkofhemmgngienfplhneenmddcoei';
    console.log('  · 扩展 id:', extId);

    const page = ctx.pages().find((p) => p.url().includes('fixture-watch')) || ctx.pages()[0];
    await page.waitForLoadState('domcontentloaded');
    const pageUrl = page.url();
    console.log('  · 页面:', pageUrl);
    check('页面是非回环地址（复现 LNA 条件）', !/^https?:\/\/(127\.0\.0\.1|localhost)/i.test(pageUrl), pageUrl);

    // 打开扩展 popup 页面（扩展源），用它来按真实路径注入
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`, { timeout: 15000 });
    await popup.waitForTimeout(800);

    // 先证明 content script 直接 fetch 本地服务会被拦（这就是原来的 bug）
    const direct = await popup.evaluate(async (webUrl) => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url && x.url.includes('fixture-watch'));
      if (!t) return { error: '找不到题目标签页', tabs: tabs.map((x) => x.url) };
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: async (port) => {
          try {
            const r = await fetch('http://127.0.0.1:' + port + '/api/config');
            return { ok: r.ok, status: r.status };
          } catch (e) { return { error: String(e) }; }
        },
        args: [7831],
      });
      return res[0].result;
    }, pageUrl);
    console.log('  · content script 直连:', JSON.stringify(direct));
    check('content script 直连本地服务被拦（LNA）', !!direct.error, JSON.stringify(direct));

    // 按生产路径启动监测：popup → executeScript 注入 page-actions.js + watcher.js → start()
    const started = await popup.evaluate(async (port) => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url && x.url.includes('fixture-watch'));
      if (!t) return { ok: false, error: '找不到题目标签页' };
      await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['page-actions.js'] });
      await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['watcher.js'] });
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: (o) => globalThis.__quizWatcher ? globalThis.__quizWatcher.start(o) : { ok: false, error: '注入失败' },
        args: [{ server: 'http://127.0.0.1:' + port, withShot: false, intervalMs: 2000 }],
      });
      return result || { ok: false, error: '无返回值' };
    }, SRV_PORT);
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
    const text = await page.$eval('#qw-body', (el) => el.innerText);
    check('经 background 转发后浮层显示答案', /答案\s*[A-H]/.test(text), text.slice(0, 120));
    check('浮层显示题干', /端口号|x \+ 3|光合作用/.test(text), text.slice(0, 120));

    // 用户翻页 → 新页面仍能经 background 转发识别。
    // 注意：mock 模型的题库是固定的（3 题，与页面无关），所以浮层文字不会变，
    // 不能用「文字变了」判断；改看服务端 out/watch.log 有没有收到翻页后的新请求。
    const logFile = path.join(__dirname, '..', 'out', 'watch.log');
    const countLog = () => {
      try { return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).length; } catch (_) { return 0; }
    };
    const beforeCount = countLog();
    await page.click('#next');
    await page.waitForFunction(() => /第 2 题/.test(document.getElementById('page')?.textContent || ''), null, { timeout: 10000 });
    let afterCount = beforeCount;
    for (let i = 0; i < 60 && afterCount <= beforeCount; i++) {
      await page.waitForTimeout(500);
      afterCount = countLog();
    }
    check('用户翻页后服务端收到新识别请求（经 background 转发）', afterCount > beforeCount, `${beforeCount} → ${afterCount}`);
    const afterText = await page.$eval('#qw-body', (el) => el.innerText);
    check('翻页后浮层仍显示答案', /答案\s*[A-H]/.test(afterText), afterText.slice(0, 120));

    const checked = await page.evaluate(
      () => document.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length
    );
    check('程序没点任何选项（checked=0）', checked === 0, String(checked));

    // watcher 跑在 content script 的隔离世界，Playwright 的 page.evaluate 看不到它；
    // 必须从扩展页面用 chrome.scripting 去调 stop（这也是 popup 停监测的真实路径）。
    await popup.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url && x.url.includes('fixture-watch'));
      if (t) await chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => globalThis.__quizWatcher && globalThis.__quizWatcher.stop() });
    });
    await page.waitForTimeout(400);
    check('stop 后浮层消失', (await page.$('#__quiz_watch_panel__')) === null);

    console.log(`\nLNA 回归测试：${pass} 项通过\n`);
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
