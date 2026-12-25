'use strict';
/**
 * 长页（同页多题、需要向下滚动）监测测试。
 *
 * 复现用户反馈：「如果题目不是翻页的话，只能选到屏幕上的，不能下滑」——
 * 以前 watcher 只截当前视口一张图，屏幕外的题永远看不到。
 *
 * 现在 watcher 在确定要识别时把整页逐屏拍下来（相邻屏重叠），多张图一起送给
 * /api/watch。本测试用「一个本地假服务 + 一个假截图通道」跑真实 watcher：
 *   1. 页面高度远超视口（8 题在同一页）
 *   2. 第一次识别时确实滚动了（scroll 事件里出现 > 0 的 scrollY）
 *   3. 送给服务端的 images 至少 2 张，且各段截图内容不同
 *   4. 拍完滚回用户原来的位置（scrollY 回到 0）
 *   5. 浮层显示「整页 N 屏」
 *   6. 全程没有点任何选项（input:checked 恒为 0）
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');
const { chromium } = require('playwright-core');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const EXT = path.join(__dirname, '..', 'extension');
const FIXTURE = path.join(__dirname, 'fixture-long.html');
const CDP_PORT = 9455;
const WEB_PORT = 7841;
const PROFILE = path.join(__dirname, '..', '.test-longpage');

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
  const payloads = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/api/watch') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch (_) {}
        payloads.push(body);
        const n = (body.images || []).length || 1;
        const questions = Array.from({ length: n }, (_, i) => ({
          stem: `第 ${i + 1} 屏的题目`,
          multi: false,
          options: [
            { label: 'A', text: '甲' },
            { label: 'B', text: '乙' },
            { label: 'C', text: '丙' },
            { label: 'D', text: '丁' },
          ],
          answer: 'B',
          answerText: '乙',
          reasoning: 'stub',
          confidence: 0.95,
        }));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ ok: true, questions, warnings: [], elapsedMs: 1 }));
      });
      return;
    }
    fs.readFile(FIXTURE, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buf);
    });
  });
  await new Promise((r) => server.listen(WEB_PORT, '127.0.0.1', r));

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
    `http://127.0.0.1:${WEB_PORT}/`,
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
    const page = ctx.pages().find((p) => p.url().includes(`:${WEB_PORT}`)) || ctx.pages()[0];
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(500);

    const dims = await page.evaluate(() => ({ h: document.documentElement.scrollHeight, vh: window.innerHeight, y: window.scrollY }));
    check('页面是长页（高度远超视口）', dims.h > dims.vh + 200, JSON.stringify(dims));

    // 假截图通道：用 Playwright 截当前视口，充当 chrome.runtime 的 captureVisibleTab
    await page.exposeFunction('__testShot', async () => {
      const buf = await page.screenshot({ type: 'png' });
      return buf.toString('base64');
    });
    await page.evaluate(() => {
      window.__scrollLog = [];
      window.addEventListener('scroll', () => window.__scrollLog.push(window.scrollY));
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

    const started = await page.evaluate(
      (server) => globalThis.__quizWatcher.start({ server, withShot: true, intervalMs: 8000, recognizeMode: 'auto' }),
      `http://127.0.0.1:${WEB_PORT}`
    );
    check('watcher 启动', started && started.ok);

    await page.waitForFunction(
      () => {
        const b = document.getElementById('qw-body');
        return b && /答案\s*[A-H]/.test(b.innerText);
      },
      null,
      { timeout: 60000 }
    );

    check('服务端收到识别请求', payloads.length >= 1, 'payloads=' + payloads.length);
    const p0 = payloads[0];
    const imgs = p0.images || [];
    check('长页把整页分成多屏送识别（>=2 张图）', imgs.length >= 2, 'images=' + imgs.length);
    const hashes = imgs.map((i) => crypto.createHash('sha1').update(String(i.base64)).digest('hex'));
    check('各屏截图内容不同', new Set(hashes).size === hashes.length, 'distinct=' + new Set(hashes).size);

    const scrollLog = await page.evaluate(() => window.__scrollLog);
    check('识别时确实向下滚动过', scrollLog.some((y) => y > 100), JSON.stringify(scrollLog.slice(0, 12)));

    const after = await page.evaluate(() => ({ y: window.scrollY, checked: document.querySelectorAll('input:checked').length }));
    check('拍完滚回原来的位置（scrollY=0）', after.y === 0, 'y=' + after.y);
    check('全程没点任何选项（checked=0）', after.checked === 0, String(after.checked));

    const bodyText = await page.$eval('#qw-body', (el) => el.innerText);
    check('浮层显示识别结果', /第 1 屏的题目/.test(bodyText), bodyText.slice(0, 80));
    check('浮层里有多屏的题', /第 2 屏的题目/.test(bodyText), bodyText.slice(0, 80));
    const timeText = await page.$eval('#qw-time', (el) => el.textContent);
    check('浮层标注「整页 N 屏」', /整页\s*\d+\s*屏/.test(timeText), timeText);

    // 等一轮：页面没变 → 不再请求（长页指纹生效，不重复花钱）
    const n1 = payloads.length;
    await page.waitForTimeout(9000);
    check('画面没变不重复识别（缓存/指纹生效）', payloads.length === n1, n1 + ' → ' + payloads.length);

    await page.evaluate(() => globalThis.__quizWatcher.stop());
    await page.waitForTimeout(300);
    check('stop 后浮层消失', (await page.$('#__quiz_watch_panel__')) === null);

    console.log(`\n长页监测测试：${pass} 项通过`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    killOwn();
    await new Promise((r) => setTimeout(r, 1000));
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) {}
    server.close();
  }
  process.exit(0);
})().catch((e) => {
  console.error('✗ ' + e.stack || e);
  killOwn();
  process.exit(1);
});
