'use strict';
/**
 * 版本自检测试：验证「磁盘上的扩展比浏览器里新」这件事能被发现。
 *
 * 为什么值得单独测：这个功能第一版是**错的**。原实现拿
 * `background.js` 里写死的 BUILD_VERSION 当「磁盘版本」，
 * 但浏览器连脚本一起缓存了 —— 实测把磁盘改成 9.9.9 并重启 service worker 后，
 * 返回的仍是旧值 1.5.0，两个版本永远相等，警告永远不会出现。
 *
 * 现在的实现改由本机服务读磁盘（GET /api/ext-version），
 * 本测试就锁定这条链路：
 *   1. /api/ext-version 能返回磁盘上的真实版本
 *   2. 改了磁盘上的 manifest 版本、但**不**重新加载扩展时，
 *      popup 能显示「磁盘上已是 vX」并亮出黄色警告
 *   3. 还原文件后警告消失
 */
const path = require('path');
const fs = require('fs');
const { spawn, execSync } = require('child_process');
const { chromium } = require('playwright-core');
const { createServer } = require('../server');
const { loadConfig } = require('../src/config');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EXT = path.resolve(__dirname, '..', 'extension');
const MF = path.join(EXT, 'manifest.json');
const TAG = '.test-ver-profile';
const PROFILE = path.join(__dirname, '..', TAG);
const CDP_PORT = 9415;
const SRV_PORT = 7821;

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, extra); }
};

function killOwn() {
  try {
    execSync(
      `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${TAG}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
      { stdio: 'ignore', windowsHide: true, timeout: 30000 }
    );
  } catch (_) {}
}

(async () => {
  const origMf = fs.readFileSync(MF, 'utf8');
  const origVer = JSON.parse(origMf).version;

  // 兜底：进程被强杀时也要把 manifest 还原，否则扩展会带着假版本号留在磁盘上
  const restore = () => {
    try { fs.writeFileSync(MF, origMf, 'utf8'); } catch (_) {}
  };
  process.on('SIGINT', () => { restore(); process.exit(130); });
  process.on('SIGTERM', () => { restore(); process.exit(143); });
  process.on('uncaughtException', (e) => { restore(); killOwn(); console.error(e); process.exit(1); });

  process.env.QUIZ_API_KEY = 'mock';
  const cfg = loadConfig();
  const server = createServer({ config: cfg });
  await new Promise((r) => server.listen(SRV_PORT, '127.0.0.1', r));

  let browser = null;
  try {
    // 1. 接口本身
    const r = await fetch(`http://127.0.0.1:${SRV_PORT}/api/ext-version`);
    const j = await r.json();
    check('/api/ext-version 返回 200', r.ok, String(r.status));
    check('返回磁盘上的真实版本', j.disk === origVer, 'disk=' + j.disk + ' 磁盘=' + origVer);

    // 2. 起浏览器加载扩展
    for (let i = 0; i < 8; i++) {
      try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; } catch (_) { await new Promise((x) => setTimeout(x, 400)); }
    }
    const exe = fs.existsSync(EDGE) ? EDGE : CHROME;
    const child = spawn(exe, [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE}`,
      `--load-extension=${EXT}`,
      `--disable-extensions-except=${EXT}`,
      '--no-first-run', '--no-default-browser-check', '--headless=new', 'about:blank',
    ], { detached: true, stdio: 'ignore' });
    child.unref();

    let up = false;
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).ok) { up = true; break; } } catch (_) {}
      await new Promise((x) => setTimeout(x, 300));
    }
    check('浏览器启动', up);
    if (!up) throw new Error('浏览器没起来');

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const ctx = browser.contexts()[0];
    await new Promise((x) => setTimeout(x, 2500));

    const popupUrl = 'chrome-extension://ckgfkofhemmgngienfplhneenmddcoei/popup.html';
    const readPopup = async () => {
      const p = await ctx.newPage();
      // popup 里 fetch 的是它自己存的 server 地址，默认 7788；
      // 这里让它指向测试用的端口，避免依赖外部服务。
      await p.goto(popupUrl, { timeout: 12000 });
      await p.evaluate(async (port) => {
        await chrome.storage.local.set({ server: 'http://127.0.0.1:' + port });
      }, SRV_PORT);
      await p.reload({ waitUntil: 'domcontentloaded' });
      await p.waitForTimeout(2000);
      const out = await p.evaluate(() => {
        const el = document.querySelector('#ver');
        const w = document.querySelector('#verWarn');
        return { ver: el ? el.textContent : '', warned: w ? !w.hidden : null, warnText: w ? w.textContent : '' };
      });
      await p.close();
      return out;
    };

    const before = await readPopup();
    check('正常情况下显示当前版本', new RegExp('^v' + origVer.replace(/\./g, '\\.')).test(before.ver), before.ver);
    check('正常情况下不报警告', before.warned === false, JSON.stringify(before));

    // 3. 只改磁盘，不重新加载扩展
    const fake = '99.0.0';
    fs.writeFileSync(MF, origMf.replace(/"version":\s*"[^"]+"/, '"version": "' + fake + '"'), 'utf8');
    const after = await readPopup();
    check('磁盘更新后显示「磁盘上已是 vX」', after.ver.includes(fake), after.ver);
    check('磁盘更新后亮出黄色警告', after.warned === true, JSON.stringify(after));
    check('警告文案提示去点「重新加载」', /重新加载/.test(after.warnText), after.warnText);
    check('警告文案里带磁盘版本号', after.warnText.includes(fake), after.warnText);

    // 4. 还原
    fs.writeFileSync(MF, origMf, 'utf8');
    const restored = await readPopup();
    check('还原后警告消失', restored.warned === false, JSON.stringify(restored));
    check('还原后版本显示正常', new RegExp('^v' + origVer.replace(/\./g, '\\.')).test(restored.ver), restored.ver);
  } finally {
    fs.writeFileSync(MF, origMf, 'utf8'); // 无论成败都要还原
    if (browser) await browser.close().catch(() => {});
    killOwn();
    await new Promise((x) => setTimeout(x, 1200));
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) {}
    await new Promise((r) => server.close(r));
  }

  console.log(`\n版本自检测试：${pass} 通过，${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  killOwn();
  console.error('测试异常：', e.message);
  process.exit(1);
});
