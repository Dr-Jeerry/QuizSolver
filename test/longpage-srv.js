'use strict';
/**
 * 长页监测 + 真实本地服务（/api/watch → runPageContent → 桩模型）端到端测试。
 *
 * longpage.js 验证的是 watcher 的「滚动分段截图 → 多图送识别」；
 * 这里再验证服务端真的把多张图逐张识别并合并成多道题（而不是只用第一张）。
 *
 * 做法：用真实 createServer，但把全局 fetch 换成桩——模型的 HTTP 请求不走网络，
 * 而是按请求里的图片数量回答，这样能看到完整的 /api/watch 链路。
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execSync } = require('child_process');
const { chromium } = require('playwright-core');
const { createServer } = require('../server');
const { loadConfig } = require('../src/config');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const EXT = path.join(__dirname, '..', 'extension');
const FIXTURE = path.join(__dirname, 'fixture-long.html');
const CDP_PORT = 9456;
const WEB_PORT = 7842;
const SRV_PORT = 7843;
const PROFILE = path.join(__dirname, '..', '.test-longpage-srv');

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
  // 服务端用真实 server.js，只是模型 fetch 走桩
  const cfg = loadConfig();
  // 用假密钥让 LLM 走真实 HTTP 路径（isMock 只在密钥是 mock 时开启），
  // 再由下面的 fetch 桩接住，不花钱也不出网。
  cfg.apiKey = 'sk-test-longpage';
  cfg.solver = null;
  cfg.vision = { ...(cfg.vision || {}), apiKey: 'sk-test-longpage' };
  // 桩模型：按「图片在请求里出现的先后」给题；文本返回空
  const origFetch = globalThis.fetch;
  let calls = { image: 0, text: 0, solve: 0 };
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (!/chat\/completions/.test(u)) return origFetch(url, opts);
    const body = JSON.parse(opts.body);
    const msgs = body.messages || [];
    const user = msgs.find((m) => m.role === 'user');
    const content = user && user.content;
    const hasImage = Array.isArray(content) && content.some((c) => c.type === 'image_url');
    if (hasImage) {
      calls.image++;
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ questions: [
          { stem: `图 ${calls.image} 的题目`, multi: false, options: [
            { label: 'A', text: '甲' }, { label: 'B', text: '乙' }, { label: 'C', text: '丙' }, { label: 'D', text: '丁' },
          ] },
        ] }) } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    // 解题请求（系统提示里有「解题专家」）：按题号回答案，全部选 B
    const sysMsg = msgs.find((m) => m.role === 'system');
    const sysText = (sysMsg && sysMsg.content) || '';
    if (/解题专家/.test(String(sysText))) {
      let list = [];
      try {
        const um = String(user.content).match(/\[[\s\S]*\]/);
        list = JSON.parse(um[0]);
      } catch (_) {}
      const answers = list.map((x) => ({ index: x.index, answer: 'B', reasoning: 'stub 解题', confidence: 0.9 }));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answers }) } }] }), { status: 200 });
    }
    calls.text++;
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"questions":[]}' } }] }), { status: 200 });
  };

  const server = createServer({ config: cfg });
  await new Promise((r) => server.listen(SRV_PORT, '127.0.0.1', r));

  const web = http.createServer((req, res) => {
    fs.readFile(FIXTURE, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buf);
    });
  });
  await new Promise((r) => web.listen(WEB_PORT, '127.0.0.1', r));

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
    '--headless=new', '--window-size=1280,800',
    `http://127.0.0.1:${WEB_PORT}/`,
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  let browser = null;
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await origFetch(`http://127.0.0.1:${CDP_PORT}/json/version`); if (r.ok) { up = true; break; } } catch (_) {}
      await new Promise((r) => setTimeout(r, 300));
    }
    check('浏览器就绪', up);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find((p) => p.url().includes(`:${WEB_PORT}`)) || ctx.pages()[0];
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(500);

    // 桩截图 + 桩 chrome.runtime（content script 的 fetch 被 LNA 拦，这里直接交给 Node 侧发请求）
    await page.exposeFunction('__testShot', async () => (await page.screenshot({ type: 'png' })).toString('base64'));
    await page.exposeFunction('__testPost', async (serverUrl, payload) => {
      const r = await origFetch(serverUrl + '/api/watch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      return await r.json();
    });
    await page.evaluate(() => {
      window.__scrollLog = [];
      window.addEventListener('scroll', () => window.__scrollLog.push(window.scrollY));
      window.chrome = {
        runtime: {
          sendMessage(msg, cb) {
            if (msg && msg.type === 'watch-shot') {
              window.__testShot().then((b) => cb({ base64: b })).catch(() => cb(null));
            } else if (msg && msg.type === 'watch-post') {
              window.__testPost(msg.server, msg.payload).then((d) => cb({ ok: true, data: d })).catch((e) => cb({ ok: false, error: String(e) }));
            } else cb(null);
          },
        },
      };
    });

    await page.addScriptTag({ path: path.join(EXT, 'page-actions.js') });
    await page.addScriptTag({ path: path.join(EXT, 'watcher.js') });

    await page.evaluate(
      (serverUrl) => globalThis.__quizWatcher.start({ server: serverUrl, withShot: true, intervalMs: 9000, recognizeMode: 'auto' }),
      `http://127.0.0.1:${SRV_PORT}`
    );
    await page.waitForFunction(
      () => {
        const b = document.getElementById('qw-body');
        return b && /答案\s*[A-H]/.test(b.innerText);
      },
      null,
      { timeout: 90000 }
    );

    const bodyText = await page.$eval('#qw-body', (el) => el.innerText);
    const answerCount = (bodyText.match(/答案\s*[A-H]/g) || []).length;
    check('服务端把多张截图都识别了（多题合并）', answerCount >= 2, 'answers=' + answerCount + ' | ' + bodyText.slice(0, 200));
    check('多张图各自调用了一次视觉识别', calls.image >= 2, 'imageCalls=' + calls.image);
    // auto 模式下，截图只认出 4 题而页面文本有 8 题 → 会触发文本交叉校验补全，这是预期行为
    check('截图题数不足时触发了文本交叉校验', calls.text >= 1, 'textCalls=' + calls.text);
    const after = await page.evaluate(() => ({ y: window.scrollY, checked: document.querySelectorAll('input:checked').length }));
    check('拍完回到原位置', after.y === 0, 'y=' + after.y);
    check('没有点选项', after.checked === 0, String(after.checked));

    await page.evaluate(() => globalThis.__quizWatcher.stop());
    await page.waitForTimeout(300);
    console.log(`\n长页真实服务链路测试：${pass} 项通过`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    killOwn();
    await new Promise((r) => setTimeout(r, 1000));
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) {}
    web.close();
    await new Promise((r) => server.close(r));
  }
  process.exit(0);
})().catch((e) => {
  console.error('✗ ' + (e.stack || e));
  killOwn();
  process.exit(1);
});
