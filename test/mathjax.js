'use strict';
/**
 * 慕课优化回归测试（v1.5.7）：
 *   1. 公式还原：MathJax 3（mjx-container + annotation）与 KaTeX 渲染后的
 *      乱码/空文本，被还原成 $tex$（frame-reader / page-actions / browser 三处同一逻辑）。
 *   2. 站点配置：rootSel 只抽题目区域，排除公告/页脚。
 *   3. 监测截图不再把浮层拍进去（以前 → 截图哈希每轮都变 → 缓存永不命中 →
 *      每 2.5 秒重识别一遍，且浮层文字被当题目喂给模型）。
 *   4. 站点配置存到 chrome.storage.local.siteRules（按域名），popup 能读回。
 *
 * 用真实扩展（--load-extension）加载，跑生产代码 frame-reader.js 与 watcher.js。
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execSync } = require('child_process');
const { chromium } = require('playwright-core');
const { readFrame, mergeFrames } = require('../extension/frame-reader');
const { createServer } = require('../server');
const { loadConfig } = require('../src/config');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const EXT = path.join(__dirname, '..', 'extension');
const PROFILE = path.join(__dirname, '..', '.test-mathjax');
const CDP_PORT = 9435;
const WEB_PORT = 7841;
const SRV_PORT = 7842;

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
  process.env.QUIZ_API_KEY = 'mock';
  const cfg = loadConfig();
  const server = createServer({ config: cfg });
  await new Promise((r) => server.listen(SRV_PORT, '127.0.0.1', r));

  // 静态服务：只服务 fixture-mathjax.html
  const html = fs.readFileSync(path.join(__dirname, 'fixture-mathjax.html'));
  const web = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => web.listen(WEB_PORT, '127.0.0.1', r));

  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; } catch (_) { await new Promise((r) => setTimeout(r, 400)); }
  }

  // 优先 Edge：Chrome 158 起 --load-extension 静默失效（见 test/extension.js 的实测说明），
  // 装了 Edge 就先用 Edge。
  const exe = fs.existsSync(EDGE) ? EDGE : CHROME;
  const child = spawn(exe, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE}`,
    `--load-extension=${EXT}`,
    `--disable-extensions-except=${EXT}`,
    '--no-first-run', '--no-default-browser-check',
    '--headless=new',
    `http://127.0.0.1:${WEB_PORT}/fixture-mathjax.html`,
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  let browser = null;
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).ok) { up = true; break; } } catch (_) {}
      await new Promise((r) => setTimeout(r, 300));
    }
    check('浏览器就绪', up);

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find((p) => p.url().includes('fixture-mathjax')) || ctx.pages()[0];
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(500);

    // ---------- 1. 公式还原（frame-reader 生产函数） ----------
    await page.addScriptTag({ path: path.join(EXT, 'frame-reader.js') });
    const runReadFrame = (rootSel) =>
      page.evaluate((sel) => globalThis.__quizFrameReader.readFrame(15000, sel), rootSel);
    const plain = await runReadFrame('');
    check('MathJax 3 公式还原成 LaTeX', plain.text.includes('A=\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}'), plain.text.slice(0, 200));
    check('KaTeX 选项还原成 LaTeX', /-2/.test(plain.text) && /-1/.test(plain.text), plain.text.slice(0, 200));
    check('渲染后的乱码不再出现', !/乱码/.test(plain.text), plain.text.slice(0, 200));
    check('公式带 $ 定界符', plain.text.includes('$A=') || plain.text.includes('$-2$'), plain.text.slice(0, 160));

    // ---------- 2. rootSel 只抽题目区域 ----------
    const scoped = await runReadFrame('.u-questionItem');
    check('rootSel 后仍能读到题干', scoped.text.includes('行列式'), scoped.text.slice(0, 120));
    check('rootSel 排除了课程公告', !/课程公告/.test(scoped.text), scoped.text.slice(0, 120));
    check('rootSel 排除了页脚', !/版权所有/.test(scoped.text), scoped.text.slice(0, 120));
    check('不配 rootSel 时公告仍在（对照）', /课程公告/.test(plain.text), plain.text.slice(0, 80));
    check('rootSel 后选项还在', /B\./.test(scoped.text) && /-1/.test(scoped.text), scoped.text.slice(0, 200));

    // ---------- 3. page-actions.js 的 readDocText 也有同样的还原 ----------
    await page.addScriptTag({ path: path.join(EXT, 'page-actions.js') });
    const viaActions = await page.evaluate(() => globalThis.__quizActions.grabPage(15000, '.u-questionItem').text);
    check('page-actions.grabPage 还原公式', viaActions.includes('A=\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}'), viaActions.slice(0, 200));
    const viaActionsAll = await page.evaluate(() => globalThis.__quizActions.grabPage(15000).text);
    check('grabPage 不配 rootSel 时自动选择仍正常', /行列式/.test(viaActionsAll), viaActionsAll.slice(0, 120));

    // ---------- 4. 浮层不进截图：截图哈希稳定 ----------
    // 注意：withShot 走 chrome.runtime（background 的 captureVisibleTab），
    // 只有 content script 世界才有。所以这里按生产路径从 popup 页面用
    // chrome.scripting.executeScript 注入，而不是 page.addScriptTag。
    const extId = (() => {
      // 解压扩展的 ID 由绝对路径派生（Chrome 规则）：sha256(utf16le 路径) 前 32 位 hex，
      // 每个 hex 数字 0-9a-f 映射到 a-p。与 service worker 里那个内置扩展无关。
      const crypto = require('crypto');
      const hex = crypto.createHash('sha256').update(Buffer.from(EXT.replace(/\//g, '\\'), 'utf16le')).digest('hex').slice(0, 32);
      return hex.replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
    })();
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`, { timeout: 15000 });
    await popup.waitForTimeout(800);
    const tabId = await popup.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url && x.url.includes('fixture-mathjax'));
      if (!t) return null;
      await chrome.tabs.update(t.id, { active: true });
      return t.id;
    });
    check('找到 fixture 标签页并激活', !!tabId);

    const started = await popup.evaluate(
      async ({ tid, port }) => {
        await chrome.scripting.executeScript({ target: { tabId: tid }, files: ['page-actions.js'] });
        await chrome.scripting.executeScript({ target: { tabId: tid }, files: ['watcher.js'] });
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tid },
          func: (o) => (globalThis.__quizWatcher ? globalThis.__quizWatcher.start(o) : { ok: false, error: '注入失败' }),
          args: [{ server: 'http://127.0.0.1:' + port, withShot: true, intervalMs: 1200, recognizeMode: 'image', rootSel: '.u-questionItem' }],
        });
        return result || { ok: false };
      },
      { tid: tabId, port: SRV_PORT }
    );
    check('watcher 启动成功（content script 世界）', started && started.ok, JSON.stringify(started));

    const readState = () =>
      popup.evaluate(async (tid) => {
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tid },
          func: () => {
            const w = globalThis.__quizWatcher;
            if (!w) return null;
            return {
              busy: w.state.busy,
              lastKey: w.state.lastKey,
              lastSig: w.state.lastSig,
              hiddenSeen: w.state._hiddenSeen,
              hiddenRestored: w.state._hiddenRestored,
              hiddenShots: w.state._hiddenShots || 0,
              last: w.state.lastResult
                ? { ok: w.state.lastResult.ok, error: w.state.lastResult.error, q: (w.state.lastResult.questions || []).length }
                : null,
            };
          },
        });
        return result;
      }, tabId);

    await page.waitForSelector('#__quiz_watch_panel__', { timeout: 15000 });
    await page.waitForFunction(
      () => {
        const b = document.getElementById('qw-body');
        return b && /答案\s*[A-H]/.test(b.innerText);
      },
      null,
      { timeout: 90000 }
    );
    check('浮层显示答案', true);

    // 页面刚加载完的头一两帧（字体/排版落定）画面还会变一次，这是正常的；
    // 每次识别要花一点时间（截图 + 发模型），所以「稳定」要按时间算：
    // 同一个指纹连续保持 4.5 秒以上才认为真的稳定了。
    let prevKey = '';
    let prevSince = Date.now();
    let stable = null;
    for (let i = 0; i < 80; i++) {
      const s = await readState();
      if (s && s.lastKey && s.lastKey !== prevKey) { prevKey = s.lastKey; prevSince = Date.now(); }
      if (s && s.lastKey && s.lastKey === prevKey && Date.now() - prevSince >= 4500) { stable = s; break; }
      await page.waitForTimeout(700);
    }
    check('指纹已稳定（同一指纹保持 4.5 秒以上）', !!stable, JSON.stringify(stable));
    const st1 = stable || (await readState());
    check('已记录第一轮指纹', !!(st1 && st1.lastKey && st1.lastSig), JSON.stringify(st1));
    const key1 = st1.lastKey;
    const shot1 = st1.lastSig;
    const hidden1 = st1.hiddenShots || 0;

    // 等 4 个轮询周期：画面没变 → 指纹不变 → 不重发请求；期间浮层不该被隐藏过（会闪）
    await page.waitForTimeout(5200);
    const st2 = await readState();
    const splitSig = (s) => { const a = String(s || '').split('|'); return { text: a[1] || '', shot: a[2] || '' }; };
    check('4 轮后指纹不变（画面稳定，缓存命中）', key1 === st2.lastKey && shot1 === st2.lastSig,
      key1 + ' → ' + st2.lastKey + ' | text ' + splitSig(shot1).text + ' → ' + splitSig(st2.lastSig).text + ' | shot ' + splitSig(shot1).shot + ' → ' + splitSig(st2.lastSig).shot);
    check('监测轮次不再隐藏浮层（不闪）', st2 && (st2.hiddenShots || 0) === hidden1, 'hiddenShots=' + hidden1 + ' → ' + (st2 && st2.hiddenShots));
    await page.waitForSelector('#__quiz_watch_panel__', { state: 'visible', timeout: 5000 });
    check('浮层仍在（没被截图动作删掉）', await page.isVisible('#__quiz_watch_panel__'));

    // 画面指纹与「浮层显不显示」无关：显示浮层时截的图 vs 隐藏浮层时截的图，
    // shotVisual 把浮层矩形抹白后两者应该完全一样（浮层文字不会被当成画面变化）
    const visCmp = await popup.evaluate(async (tid) => {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tid },
        func: async () => {
          const w = globalThis.__quizWatcher;
          const panel = document.getElementById('__quiz_watch_panel__');
          const s1 = await w.askShot();
          const v1 = await w.shotVisual(s1);
          panel.style.visibility = 'hidden';
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const s2 = await w.askShot();
          panel.style.visibility = '';
          const v2 = await w.shotVisual(s2);
          return { diff: w.visualDiff(v1, v2), cells: v1 ? v1.gray.length : 0, h1: v1 && v1.h };
        },
      });
      return result;
    }, tabId);
    check('画面指纹忽略浮层（显示/隐藏两帧差 0 格）', visCmp && visCmp.diff === 0, JSON.stringify(visCmp));

    // 容差：真实站点的两帧「同一道题」有 100~250 格差 1~17 个灰度值（抗锯齿/光标），
    // 哈希相等判断会把它们当成新画面。visualDiff 要求 ≥6 格差 >24 才算换了画面。
    const noiseCmp = await popup.evaluate(async (tid) => {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tid },
        func: async () => {
          const w = globalThis.__quizWatcher;
          const v = await w.shotVisual(await w.askShot());
          if (!v) return { ok: false };
          // 模拟渲染噪声：200 格各差 12 个灰度值
          const noisy = { w: v.w, h: v.h, gray: Uint8Array.from(v.gray) };
          for (let i = 0; i < 200; i++) { const k = (i * 7) % noisy.gray.length; noisy.gray[k] = v.gray[k] >= 128 ? v.gray[k] - 12 : v.gray[k] + 12; }
          // 模拟真换题：20 格差 40
          const changed = { w: v.w, h: v.h, gray: Uint8Array.from(v.gray) };
          for (let i = 0; i < 20; i++) { const k = (i * 13) % changed.gray.length; changed.gray[k] = v.gray[k] >= 128 ? v.gray[k] - 40 : v.gray[k] + 40; }
          return { ok: true, noiseDiff: w.visualDiff(v, noisy), changedDiff: w.visualDiff(v, changed), sameDiff: w.visualDiff(v, v) };
        },
      });
      return result;
    }, tabId);
    check('画面指纹带容差：噪声帧不算变化（<6 格）', noiseCmp && noiseCmp.ok && noiseCmp.noiseDiff < 6, JSON.stringify(noiseCmp));
    check('画面指纹带容差：真换题仍能识别（≥6 格）', noiseCmp && noiseCmp.ok && noiseCmp.changedDiff >= 6, JSON.stringify(noiseCmp));

    // maskShot：送模型的图里浮层区域被涂白，浮层本身没被隐藏
    const maskedInfo = await popup.evaluate(async (tid) => {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tid },
        func: async () => {
          const w = globalThis.__quizWatcher;
          const panel = document.getElementById('__quiz_watch_panel__');
          const s = await w.askShot();
          const m = await w.maskShot(s);
          if (!m) return { ok: false };
          const img = new Image();
          img.src = 'data:image/png;base64,' + m;
          await img.decode();
          const cv = document.createElement('canvas');
          cv.width = img.naturalWidth; cv.height = img.naturalHeight;
          const ctx = cv.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const r = panel.getBoundingClientRect();
          const kx = img.naturalWidth / window.innerWidth, ky = img.naturalHeight / window.innerHeight;
          const d = ctx.getImageData(Math.round((r.left + r.width / 2) * kx), Math.round((r.top + r.height / 2) * ky), 1, 1).data;
          return { ok: true, r: d[0], g: d[1], b: d[2], visible: getComputedStyle(panel).visibility !== 'hidden', sameSize: img.naturalWidth > 0 };
        },
      });
      return result;
    }, tabId);
    check('送模型的截图把浮层涂白（模型看不到面板文字）', maskedInfo && maskedInfo.ok && maskedInfo.r >= 250 && maskedInfo.g >= 250 && maskedInfo.b >= 250, JSON.stringify(maskedInfo));
    check('maskShot 后浮层依然可见', maskedInfo && maskedInfo.visible === true, JSON.stringify(maskedInfo));

    await popup.evaluate(async (tid) => {
      await chrome.scripting.executeScript({ target: { tabId: tid }, func: () => globalThis.__quizWatcher.stop() });
    }, tabId);
    await page.waitForTimeout(300);

    // ---------- 5. 站点配置存到 storage（popup 生产代码） ----------
    // 让 fixture 标签页成为 active，再重新 init，模拟用户点扩展图标
    await popup.evaluate(async (tid) => {
      await chrome.tabs.update(tid, { active: true });
    }, tabId);
    await popup.evaluate(() => init());
    await popup.waitForTimeout(500);

    const siteHost = await popup.textContent('#siteHost');
    check('popup 显示当前站点域名', siteHost.includes('127.0.0.1'), siteHost);
    await popup.evaluate(() => { document.querySelector('#siteBox').open = true; });
    await popup.fill('#rootSel', '.u-questionItem');
    await popup.selectOption('#siteMode', 'image');
    await popup.fill('#siteInterval', '1800');
    await popup.click('#siteSave');
    await popup.waitForTimeout(300);

    const stored = await popup.evaluate(async () => (await chrome.storage.local.get('siteRules')).siteRules || {});
    const rule = stored['127.0.0.1'] || {};
    check('站点配置写入 storage', rule.rootSel === '.u-questionItem' && rule.recognizeMode === 'image' && rule.intervalMs === 1800, JSON.stringify(rule));
    check('保存后提示已保存', /已保存/.test(await popup.textContent('#siteHint')));

    // 重新打开 popup 能读回
    await popup.reload({ waitUntil: 'domcontentloaded' });
    await popup.waitForTimeout(600);
    const back = await popup.evaluate(() => ({
      rootSel: document.querySelector('#rootSel').value,
      mode: document.querySelector('#siteMode').value,
      interval: document.querySelector('#siteInterval').value,
    }));
    check('重新打开后站点配置能读回', back.rootSel === '.u-questionItem' && back.mode === 'image' && back.interval === '1800', JSON.stringify(back));

    // 清除（reload 后 details 会合上，先展开）
    await popup.evaluate(() => { document.querySelector('#siteBox').open = true; });
    await popup.click('#siteReset');
    await popup.waitForTimeout(300);
    const after = await popup.evaluate(async () => (await chrome.storage.local.get('siteRules')).siteRules || {});
    check('清除后站点配置删除', !after['127.0.0.1'], JSON.stringify(after));
  } finally {
    if (browser) await browser.close().catch(() => {});
    killOwn();
    await new Promise((r) => setTimeout(r, 1000));
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) {}
    await new Promise((r) => server.close(r));
    web.close();
  }

  console.log(`\n慕课优化测试：${pass} 项通过\n`);
  process.exit(0);
})().catch((e) => {
  killOwn();
  console.error('\n✗ 慕课优化测试失败：', e.stack || e);
  process.exit(1);
});
