'use strict';
/**
 * 选页测试：附加到已打开的浏览器时，怎么判断「哪个标签页才是题目页」。
 *
 * 背景（真实的 Edge 坑）：
 *   Edge 的新标签页地址是 https://ntp.msn.cn/edge/ntp?locale=zh-CN&...，
 *   看着像个正常网站。早先的实现「没给 match 就取第一个 http 页」，
 *   于是在 Edge 上直接选中了这个新闻页，截图里全是资讯和 Cookie 弹窗，
 *   报「没有识别到选择题」。用户则会以为程序连不上 Edge。
 *
 * 这个测试同时覆盖纯函数判定与真实浏览器两条路径。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { createServer } = require('../server');
const { loadConfig } = require('../src/config');
const { isJunkPage, pickPage, attachBrowser, closeBrowser } = require('../src/browser');

const PORT = 7813;
const CDP_PORT = 9345;
const PROFILE = path.join(__dirname, '..', '.test-pick-profile');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-quiz.html')).href;

/** 造一个假 handle，只提供 context.pages() */
function fakeHandle(urls) {
  return { context: { pages: () => urls.map((u) => ({ url: () => u })) } };
}

async function waitPort(port, timeoutMs = 25000) {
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

  console.log('\n[选页] 1. 浏览器自带页识别');

  // Edge 的新标签页伪装成 https，这是最容易误判的一种
  check('Edge 新标签页算自带页', isJunkPage('https://ntp.msn.cn/edge/ntp?locale=zh-CN&title=x') === true);
  check('chrome:// 算自带页', isJunkPage('chrome://newtab/') === true);
  check('edge:// 算自带页', isJunkPage('edge://newtab/') === true);
  check('about:blank 算自带页', isJunkPage('about:blank') === true);
  check('空地址算自带页', isJunkPage('') === true);
  check('普通网页不算自带页', isJunkPage('https://exam.chaoxing.com/quiz?id=1') === false);
  check('file:// 不算自带页', isJunkPage(FIXTURE) === false);

  console.log('\n[选页] 2. pickPage 决策');

  const onlyJunk = pickPage(fakeHandle(['https://ntp.msn.cn/edge/ntp?x=1']));
  check('只有新标签页时选不出页面', onlyJunk.page === null && onlyJunk.reason === 'all-junk', onlyJunk.reason);

  const mixed = pickPage(fakeHandle(['https://ntp.msn.cn/edge/ntp?x=1', 'https://exam.chaoxing.com/q/1']));
  check('跳过新标签页选到题目页', !!mixed.page && mixed.page.url().includes('chaoxing'), mixed.reason);

  const twoQuiz = pickPage(fakeHandle(['https://a.com/1', 'https://b.com/2']));
  check('无 match 时取最后一个正常页', !!twoQuiz.page && twoQuiz.page.url().includes('b.com'), twoQuiz.reason);

  const matched = pickPage(fakeHandle(['https://a.com/1', 'https://b.com/quiz']), { match: 'quiz' });
  check('match 命中指定页', !!matched.page && matched.page.url().includes('b.com/quiz'), matched.reason);

  const missed = pickPage(fakeHandle(['https://a.com/1']), { match: 'quiz' });
  check('match 未命中时不静默兜底', missed.page === null && missed.reason === 'match-miss', missed.reason);

  const matchOnJunk = pickPage(fakeHandle(['https://ntp.msn.cn/edge/ntp?title=quiz']), { match: 'quiz' });
  check('match 不会命中浏览器自带页', matchOnJunk.page === null, matchOnJunk.reason);

  const empty = pickPage(fakeHandle([]));
  check('没有任何页面时返回 all-junk', empty.page === null && empty.reason === 'all-junk', empty.reason);

  console.log('\n[选页] 3. 真实浏览器');

  fs.rmSync(PROFILE, { recursive: true, force: true });
  const exe = fs.existsSync(CHROME) ? CHROME : EDGE;
  const child = spawn(
    exe,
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

  const up = await waitPort(CDP_PORT);
  if (!up) {
    console.log('  ✗ 浏览器调试端口未就绪，跳过真实浏览器部分');
    process.exit(1);
  }
  check('调试端口就绪', true);

  process.env.QUIZ_API_KEY = 'mock';
  const cfg = loadConfig();
  cfg.attachURL = `http://127.0.0.1:${CDP_PORT}`;
  const server = createServer({ config: cfg });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

  try {
    // 真实浏览器里应该只有 fixture 这一个正常页
    const handle = await attachBrowser(cfg, `http://127.0.0.1:${CDP_PORT}`);
    const picked = pickPage(handle, {});
    check('真实浏览器里选到 fixture 页', !!picked.page && picked.page.url().includes('fixture-quiz'), picked.reason);

    const tabsRes = await fetch(`http://127.0.0.1:${PORT}/api/tabs`).then((r) => r.json());
    check('/api/tabs 返回 picked 字段', typeof tabsRes.picked === 'string' && tabsRes.picked.includes('fixture-quiz'), tabsRes.picked);
    check('/api/tabs 每项带 junk 标记', (tabsRes.tabs || []).every((t) => typeof t.junk === 'boolean'));
    check('/api/tabs 的 fixture 页不是 junk', (tabsRes.tabs || []).some((t) => t.url.includes('fixture-quiz') && t.junk === false));

    // match 打错时，必须报错而不是默默去读别的页面
    const badMatch = await fetch(`http://127.0.0.1:${PORT}/api/solve-json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attach: `http://127.0.0.1:${CDP_PORT}`, pageMatch: 'this-page-does-not-exist' }),
    }).then((r) => r.json());
    check('match 打错时明确报错', badMatch.ok === false && /没有找到网址包含/.test(badMatch.error || ''), badMatch.error || '');
    check('报错里列出当前标签页', /fixture-quiz/.test(badMatch.error || ''), (badMatch.error || '').slice(0, 200));

    await closeBrowser(handle);
  } finally {
    server.close();
    require('./kill-own').killOwnBrowser(PROFILE);
    await new Promise((r) => setTimeout(r, 1500));
    for (let i = 0; i < 8; i++) {
      try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; }
      catch (_) { await new Promise((r) => setTimeout(r, 700)); }
    }
  }

  console.log(`\n选页测试：${pass} 通过，${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常：', e.message);
  process.exit(1);
});
