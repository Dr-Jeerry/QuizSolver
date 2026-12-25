'use strict';
/**
 * 监测模式：失败后重试 + 倒计时指纹归一化（watch-retry）。
 *
 * 复现用户报的「一会失败一会在识别」：
 *   1. 服务端偶尔返回 ok:false（或网络错误）→ 面板显示「识别失败」。
 *      旧代码把 lastSig 也写了进去，下一轮指纹相同 → 直接 return →
 *      面板永远停在失败态，直到页面文本再变。
 *   2. 倒计时写法不止 25:36 一种（26分54秒 / 26 : 54 / 数字拆在多个 span 里），
 *      旧正则只认 \d{1,2}:\d{2}，其它写法每过一秒文本就变 → 每轮都重识别 →
 *      面板在「识别中…」和「识别失败」之间来回闪。
 *
 * 这里用桩服务端（不调模型）：第一次返回失败，之后返回成功，
 * 验证面板会自己恢复；成功后不再重复请求。
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright-core');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EXT = path.join(__dirname, '..', 'extension');
const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-watch.html')).href;
const CDP_PORT = 9421;
const STUB_PORT = 7831;
const PROFILE = path.join(__dirname, '..', '.test-watch-retry');

let pass = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  pass++;
  console.log('  ✓ ' + name);
};

/** 桩服务端：前 N 次 /api/watch 返回失败，之后返回成功 */
function startStub(failTimes) {
  const state = { calls: 0, hints: [] };
  const server = http.createServer((req, res) => {
    // 页面是 file:// 来源，跨域 fetch 需要 CORS 头（真实扩展靠 host_permissions 豁免）
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'POST' || !req.url.startsWith('/api/watch')) {
      res.writeHead(404).end('no');
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      state.calls++;
      try {
        const j = JSON.parse(body);
        if (j.changeHint) state.hints.push(j.changeHint);
      } catch (_) {}
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (state.calls <= failTimes) {
        res.end(JSON.stringify({ ok: false, error: '模拟的一次失败', questions: [] }));
        return;
      }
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

/** 杀掉用同一个 profile 的残留 Chrome（上次跑挂了会留在后台，端口被占 → 连到旧页面旧状态） */
function killOwn() {
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -like '*test-watch-retry*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
      { encoding: 'utf8', windowsHide: true }
    );
    return out;
  } catch (_) {
    return '';
  }
}

(async () => {
  killOwn();
  await new Promise((r) => setTimeout(r, 800));
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true });
      break;
    } catch (_) {
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  // 先用 Node 直接验证 normalizeText（watcher.js 加载时只挂全局，不碰 document）
  delete globalThis.__quizWatcher;
  require(path.join(EXT, 'watcher.js'));
  const W = globalThis.__quizWatcher;
  check('watcher.js 在 Node 里可加载', !!W && typeof W.normalizeText === 'function');
  const n = W.normalizeText;
  check('25:36 与 25:35 归一化后相同', n('剩余 25:36 结束') === n('剩余 25:35 结束'));
  check('26分54秒 与 26分53秒 归一化后相同', n('倒计时 26分54秒') === n('倒计时 26分53秒'));
  check('26 分 54 秒（带空格）也归一化', n('26 分 54 秒') === n('26 分 53 秒'));
  check('数字被拆开「2 6 : 5 4」也归一化', n('2 6 : 5 4') === n('2 6 : 5 3'));
  check('不同题目文本归一化后仍不同', n('1. HTTP 端口号') !== n('2. 若 x + 3 = 10'));
  check('diffHint 能指出第一处差异', /HTTP/.test(W.diffHint('1. HTTP 端口号', '1. HTTPS 端口号')));

  const stub = await startStub(1);

  const child = spawn(
    CHROME,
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

  await page.addScriptTag({ path: path.join(EXT, 'page-actions.js') });
  await page.addScriptTag({ path: path.join(EXT, 'watcher.js') });

  const started = await page.evaluate(
    (port) => globalThis.__quizWatcher.start({ server: `http://127.0.0.1:${port}`, withShot: false, intervalMs: 1200 }),
    STUB_PORT
  );
  check('start 返回成功', started && started.ok);

  // 等第一次失败显示出来
  await page.waitForFunction(
    () => {
      const s = document.getElementById('qw-state');
      return s && s.textContent === '识别失败';
    },
    null,
    { timeout: 15000 }
  );
  check('第一次失败后面板显示「识别失败」', stub.state.calls === 1, 'calls=' + stub.state.calls);

  // 旧代码在这里就卡死了；新代码退避后自动重试并恢复
  await page.waitForFunction(
    () => {
      const b = document.getElementById('qw-body');
      return b && /答案\s*B/.test(b.innerText);
    },
    null,
    { timeout: 20000 }
  );
  const st = await page.$eval('#qw-state', (el) => el.textContent);
  check('失败后自动重试并恢复成功', stub.state.calls >= 2 && st === '监测中', `calls=${stub.state.calls} state=${st}`);
  const callsAfterOk = stub.state.calls;

  // 成功后同一页不应再请求
  await page.waitForTimeout(4000);
  check('成功后同一页不再重复请求', stub.state.calls === callsAfterOk, `calls=${stub.state.calls}`);

  // 浮层文字不能被读回页面文本（否则指纹会自己变）
  const grabbed = await page.evaluate(() => globalThis.__quizActions.grabPage(15000));
  check('grabPage 文本不含监测浮层', !/选择题监测/.test(grabbed.text || ''), (grabbed.text || '').slice(-80));

  await page.evaluate(() => globalThis.__quizWatcher.stop());
  await page.waitForTimeout(300);
  check('stop 后浮层消失', (await page.$('#__quiz_watch_panel__')) === null);

  await browser.close();
  stub.server.close();
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) {}

  console.log(`\nwatch-retry 测试：${pass} 项通过`);
  process.exit(0);
})().catch((e) => {
  console.error('✗ ' + e.message);
  process.exit(1);
});
