'use strict';
/**
 * 附加模式测试：启动一个带调试端口的浏览器 → 用 /api/tabs 列出标签页
 * → 用 /api/solve-json 附加到那个页面并真实点选。
 * 不依赖外部网址，全部用本地 fixture。
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { createServer } = require('../server');
const { loadConfig } = require('../src/config');

const PORT = 7811;
const CDP_PORT = 9333;
const PROFILE = path.join(__dirname, '..', '.test-attach-profile');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const fixture = 'file:///' + path.join(__dirname, 'fixture-quiz.html').replace(/\\/g, '/');

function launchBrowser() {
  const exe = fs.existsSync(CHROME) ? CHROME : EDGE;
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--headless=new',
    fixture,
  ];
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

async function waitPort(port, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return true;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

(async () => {
  let pass = 0;
  let fail = 0;
  const check = (name, cond, extra = '') => {
    if (cond) { pass++; console.log('  ✓', name); }
    else { fail++; console.log('  ✗', name, extra); }
  };

  fs.rmSync(PROFILE, { recursive: true, force: true });
  console.log('\n[附加模式] 启动带调试端口的浏览器…');
  launchBrowser();
  const up = await waitPort(CDP_PORT);
  if (!up) {
    console.log('  ✗ 浏览器调试端口未就绪，跳过');
    process.exit(1);
  }
  console.log('  ✓ 调试端口就绪', `http://127.0.0.1:${CDP_PORT}`);

  process.env.QUIZ_API_KEY = 'mock';
  const cfg = loadConfig();
  cfg.attachURL = `http://127.0.0.1:${CDP_PORT}`;
  const server = createServer({ config: cfg });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

  try {
    // 1) 列出标签页
    const r1 = await fetch(`http://127.0.0.1:${PORT}/api/tabs`);
    const t1 = await r1.json();
    check('/api/tabs 返回 ok', t1.ok === true, JSON.stringify(t1).slice(0, 200));
    check('/api/tabs 找到页面', (t1.tabs || []).length > 0, JSON.stringify(t1.tabs));
    const fixtureTab = (t1.tabs || []).find((t) => t.url.includes('fixture-quiz'));
    check('/api/tabs 包含题库页', !!fixtureTab, JSON.stringify(t1.tabs));

    // 2) 附加到该页面并作答
    const r2 = await fetch(`http://127.0.0.1:${PORT}/api/solve-json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attach: `http://127.0.0.1:${CDP_PORT}`, pageMatch: 'fixture-quiz', autoClick: true }),
    });
    const t2 = await r2.json();
    check('附加模式识别出 3 题', t2.questions?.length === 3, JSON.stringify(t2).slice(0, 300));
    check('答案 BCB', (t2.questions || []).map((q) => q.answer).join('') === 'BCB', JSON.stringify((t2.questions || []).map((q) => q.answer)));
    check('点选 3 题', (t2.clicked || []).filter((c) => c.clicked).length === 3, JSON.stringify(t2.clicked));
    check('无报错', t2.ok === true, t2.error || '');

    // 3) 截图：附加模式下 page.screenshot 会卡死，必须走 grabPng（CDP fromSurface:false）
    //    这是「读取已打开的网页」的核心路径，单独钉一条断言防止回退。
    const { attachBrowser, listPages, grabPng } = require('../src/browser');
    const h = await attachBrowser(cfg, `http://127.0.0.1:${CDP_PORT}`);
    const pg = listPages(h).find((p) => p.url().includes('fixture-quiz')) || listPages(h)[0];
    const t0 = Date.now();
    const png = await grabPng(pg);
    const shotMs = Date.now() - t0;
    check('附加模式截图 5 秒内返回', shotMs < 5000, `${shotMs}ms`);
    // PNG 头 8 字节固定为 89 50 4E 47 0D 0A 1A 0A，紧随其后 IHDR 给出宽高。
    // 白底页面压缩后可能只有 2~3KB，所以不能按体积判断，按头部与尺寸判断。
    const isPng = Buffer.isBuffer(png) && png.slice(1, 4).toString('latin1') === 'PNG';
    const w = isPng ? png.readUInt32BE(16) : 0;
    const hgt = isPng ? png.readUInt32BE(20) : 0;
    check('截图是合法 PNG 且尺寸合理', isPng && w > 200 && hgt > 200, `len=${png && png.length} ${w}x${hgt}`);
    // 截图不该把用户的窗口抢到前台：attachBrowser 的 browser.close 只断开连接
    await h.browser.close();

    // 4) 浏览器仍然活着（browser.close 只断开）
    const alive = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.ok).catch(() => false);
    check('作答后浏览器未被关闭', alive === true);

    // 5) 端口连不上时给出可操作提示
    const r4 = await fetch(`http://127.0.0.1:${PORT}/api/tabs?endpoint=http://127.0.0.1:9399`);
    const t4 = await r4.json();
    check('连不上时返回明确错误', t4.ok === false && /调试端口/.test(t4.error || ''), t4.error || '');
  } finally {
    server.close();
    // 杀掉测试浏览器
    require('./kill-own').killOwnBrowser(PROFILE);
    await new Promise((r) => setTimeout(r, 1500));
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(PROFILE, { recursive: true, force: true });
        break;
      } catch (_) {
        await new Promise((r) => setTimeout(r, 700));
      }
    }
  }

  console.log(`\n附加模式测试：${pass} 通过，${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常：', e.message);
  process.exit(1);
});
