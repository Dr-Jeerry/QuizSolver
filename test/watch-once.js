'use strict';
/**
 * 「识别一次就停」（watchOnce / once）测试：
 *   A. 扩展 watcher：start({ once:true }) → 识别出答案后自动停轮询/观察，
 *      浮层保留答案、状态显示「已识别一次 · 已停止」、不再请求服务端；
 *      之后用户翻页也不再触发识别（确实停了）。
 *   B. 服务端 runWatch：overrides.watchOnce=true → 识别出题目后循环退出，
 *      只调用一次推理，result.mode === 'watch'，无任何点击。
 *
 * 全部走本地桩服务（不调模型）。
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright-core');
const { killOwnBrowser } = require('./kill-own');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const EXT = path.join(__dirname, '..', 'extension');
const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-watch.html')).href;
const PROFILE = path.join(__dirname, '..', '.test-watch-once');
const CDP_PORT = 9447;
const STUB_PORT = 7847;

let pass = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  pass++;
  console.log('  ✓ ' + name);
};

/** 桩服务端：/api/watch 永远返回同一道题，并统计调用次数 */
function startStub() {
  const state = { calls: 0 };
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (req.method !== 'POST' || !req.url.startsWith('/api/watch')) return res.writeHead(404).end('no');
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      state.calls++;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          ok: true,
          questions: [
            {
              stem: '1. HTTP 协议默认使用的端口号是？',
              multi: false,
              options: [
                { label: 'A', text: '21' },
                { label: 'B', text: '80' },
                { label: 'C', text: '443' },
                { label: 'D', text: '3306' },
              ],
              answer: 'B',
              answerText: '80',
              reasoning: 'HTTP 默认端口 80。',
              confidence: 0.95,
            },
          ],
        })
      );
    });
  });
  return new Promise((resolve) => server.listen(STUB_PORT, '127.0.0.1', () => resolve({ server, state })));
}

async function waitPort(port, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return true;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/** ---------- A. 扩展 watcher 的 once 行为 ---------- */
async function testWatcher() {
  console.log('A. 扩展 watcher：识别一次就停');
  const stub = await startStub();

  // 上次若异常退出，浏览器可能还占着 9447 与 profile（connectOverCDP 的 close 只断开不关浏览器）。
  // 先清掉本测试自己的浏览器实例，保证从第 1 题开始。
  killOwnBrowser(PROFILE);
  await new Promise((r) => setTimeout(r, 800));
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; }
    catch (_) { await new Promise((r) => setTimeout(r, 400)); }
  }

  const child = spawn(
    fs.existsSync(CHROME) ? CHROME : EDGE,
    [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--headless=new',
      FIXTURE,
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();
  check('浏览器就绪', await waitPort(CDP_PORT));

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find((p) => p.url().includes('fixture-watch')) || ctx.pages()[0];
  await page.waitForLoadState('domcontentloaded');

  await page.addScriptTag({ path: path.join(EXT, 'page-actions.js') });
  await page.addScriptTag({ path: path.join(EXT, 'watcher.js') });

  const started = await page.evaluate(
    (port) => globalThis.__quizWatcher.start({ server: `http://127.0.0.1:${port}`, withShot: false, intervalMs: 1200, once: true }),
    STUB_PORT
  );
  check('start({once:true}) 返回成功', started && started.ok);

  // 等答案出现
  await page.waitForFunction(
    () => {
      const b = document.getElementById('qw-body');
      return b && /答案\s*B/.test(b.innerText);
    },
    null,
    { timeout: 30000 }
  );
  check('浮层显示了答案', true);

  // 等状态切到「已识别一次 · 已停止」
  await page.waitForFunction(
    () => {
      const s = document.getElementById('qw-state');
      return s && /已识别一次/.test(s.textContent || '');
    },
    null,
    { timeout: 10000 }
  );
  const st = await page.$eval('#qw-state', (el) => el.textContent);
  check('状态显示「已识别一次 · 已停止」', /已识别一次/.test(st) && /已停止/.test(st), st);
  const timeTxt = await page.$eval('#qw-time', (el) => el.textContent);
  check('时间栏注明「识别一次就停」', /识别一次就停/.test(timeTxt), timeTxt);

  const running = await page.evaluate(() => globalThis.__quizWatcher.running);
  check('watcher 已停止（running=false）', running === false, String(running));

  const callsAtStop = stub.state.calls;
  check('只请求了 1 次服务端', callsAtStop === 1, 'calls=' + callsAtStop);

  // 浮层保留（不消失）
  check('停止后浮层仍保留在页面上', (await page.$('#__quiz_watch_panel__')) !== null);

  // 等 4 秒：不再轮询、不再请求
  await page.waitForTimeout(4000);
  check('停止后 4 秒内不再请求服务端', stub.state.calls === callsAtStop, `${callsAtStop} → ${stub.state.calls}`);
  check('停止后浮层仍在且答案还在', /答案\s*B/.test(await page.$eval('#qw-body', (el) => el.innerText)));

  // 用户翻页：不应再触发识别
  await page.click('#next');
  await page.waitForTimeout(3000);
  check('停止后用户翻页也不再识别', stub.state.calls === callsAtStop, 'calls=' + stub.state.calls);

  // 没点任何选项
  const checked = await page.evaluate(
    () => document.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length
  );
  check('全程没有点选任何选项', checked === 0, String(checked));

  // 手动 stop 后浮层消失
  await page.evaluate(() => globalThis.__quizWatcher.stop());
  await page.waitForTimeout(300);
  check('手动 stop 后浮层消失', (await page.$('#__quiz_watch_panel__')) === null);

  await browser.close().catch(() => {});
  // connectOverCDP 的 close() 只断开连接、不关浏览器；不主动杀，下一次运行会复用旧实例停在最后一题。
  killOwnBrowser(PROFILE);
  await new Promise((r) => setTimeout(r, 800));
  stub.server.close();
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; }
    catch (_) { await new Promise((r) => setTimeout(r, 400)); }
  }
}

/** ---------- B. 服务端 runWatch 的 watchOnce ---------- */
async function testServer() {
  console.log('\nB. 服务端 runWatch：watchOnce 识别出题目后退出');
  const { run } = require('../src/pipeline');
  const { loadConfig } = require('../src/config');

  const stub = await startStub();
  // 直接复用 file:// fixture（watch 的 url 分支会自己起浏览器）
  const cfg = { ...loadConfig(), headless: true, browserChannel: 'chrome', maxScreenshotHeight: 4000 };
  const llm = {
    enabled: true,
    isMock: true,
    hasVision: false,
    calls: 0,
    async extractQuestionsFromImage() { return []; },
    async extractQuestionsFromText() {
      return [
        {
          stem: '1. HTTP 协议默认使用的端口号是？',
          options: [
            { label: 'A', text: '21' },
            { label: 'B', text: '80' },
            { label: 'C', text: '443' },
            { label: 'D', text: '3306' },
          ],
          multi: false,
        },
      ];
    },
    async solveQuestions(qs) {
      this.calls++;
      return qs.map((q) => ({ ...q, answer: 'B', answerText: '80', reasoning: 'stub', confidence: 0.9 }));
    },
  };

  const events = [];
  const t0 = Date.now();
  const res = await run({
    url: FIXTURE,
    watch: true,
    cfg,
    llm,
    overrides: { headless: true, watchIntervalMs: 800, maxWatchMs: 60000, watchOnce: true },
    onEvent: (e) => events.push(e),
  });
  const took = Date.now() - t0;

  check('返回 watch 模式', res.mode === 'watch', res.mode);
  check('识别到题目', (res.questions || []).length >= 1, String((res.questions || []).length));
  check('推理只调用了 1 次', llm.calls === 1, 'calls=' + llm.calls);
  check('识别出题目后很快结束（< 40s）', took < 40000, took + 'ms');
  check('没有点击记录', (res.clicked || []).length === 0, JSON.stringify(res.clicked));
  check('没有提交', !res.submit);
  check('推过 watch 事件', events.some((e) => e.stage === 'watch' && e.questions && e.questions.length > 0));

  stub.server.close();
}

(async () => {
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; }
    catch (_) { await new Promise((r) => setTimeout(r, 400)); }
  }
  try {
    await testWatcher();
    await testServer();
  } catch (e) {
    console.error('✗ ' + e.message);
    try { require('./kill-own').killOwnBrowser(PROFILE); } catch (_) {}
    process.exit(1);
  }
  console.log(`\nwatch-once 测试：${pass} 项通过`);
  process.exit(0);
})();
