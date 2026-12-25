'use strict';
/**
 * 浏览器扩展测试。
 *
 * 重要背景（实测更正）：`--load-extension` 的可用性两个浏览器不一样。
 *   - Chrome 158.0.8127.109：开关已失效，加载静默失败，只剩浏览器内置扩展。
 *   - Edge   159.0.4402.55 ：仍然可用，headless=new / old headless / 有头三种模式都能加载。
 * 所以本测试**优先用 Edge**；没装 Edge 才退回 Chrome，并把「扩展已加载」标为跳过。
 *
 * 因此这个测试分两部分：
 *   A. **静态检查**（始终跑）：manifest 合法性、文件齐全、ID 可推导。
 *   B. **运行检查**（始终跑）：把扩展里的生产脚本注入真实页面，验证
 *      grabPage / clickInPage / frame-reader 在真实 DOM 上工作。
 *   C. **真实加载检查**（能加载才跑）：如果浏览器真的加载了扩展，
 *      额外验证 service worker 注册与 /api/solve-page 协议；加载不了就
 *      明确标为「跳过」并说明原因 —— 绝不把浏览器自带扩展当成自己的。
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createServer } = require('../server');
const { loadConfig } = require('../src/config');

const PORT = 7812;
const CDP_PORT = 9334;
const PROFILE = path.join(__dirname, '..', '.test-ext-profile');
const EXT = path.join(__dirname, '..', 'extension');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const fixture = 'file:///' + path.join(__dirname, 'fixture-quiz.html').replace(/\\/g, '/');

/**
 * 未打包扩展的确定性 ID：把绝对路径转成反斜杠形式、按 **UTF-16LE** 编码，
 * 取 SHA-256 前 16 字节，每个 nibble 0-f 映射到 a-p。
 *
 * 编码必须是 UTF-16LE —— 用 UTF-8 会算出另一个 ID（实测与 Edge 实际注册的
 * ckgfkofhemmgngienfplhneenmddcoei 不符），这条路走过弯路。
 */
function unpackedId(absPath) {
  const p = absPath.replace(/\//g, '\\');
  const hex = crypto.createHash('sha256').update(Buffer.from(p, 'utf16le')).digest('hex').slice(0, 32);
  return hex.replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
}

(async () => {
  let pass = 0;
  let fail = 0;
  let skip = 0;
  const check = (n, c, x = '') => {
    if (c) {
      pass++;
      console.log('  ✓', n);
    } else {
      fail++;
      console.log('  ✗', n, x);
    }
  };
  const skipped = (n, why) => {
    skip++;
    console.log('  –', n, '（跳过：' + why + '）');
  };

  /* ---------- A. 静态检查 ---------- */
  console.log('\n[扩展] 检查 manifest…');
  const mf = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  check('manifest_version = 3', mf.manifest_version === 3);
  check('声明了 activeTab/scripting', ['activeTab', 'scripting'].every((p) => mf.permissions.includes(p)));
  check('声明了 <all_urls> 主机权限', (mf.host_permissions || []).includes('<all_urls>'));
  check('popup 存在', fs.existsSync(path.join(EXT, mf.action.default_popup)));
  check('background 存在', fs.existsSync(path.join(EXT, mf.background.service_worker)));
  check('page-actions.js 存在', fs.existsSync(path.join(EXT, 'page-actions.js')));
  check('frame-reader.js 存在', fs.existsSync(path.join(EXT, 'frame-reader.js')));
  check('watcher.js 存在', fs.existsSync(path.join(EXT, 'watcher.js')));

  // background 必须把两个依赖都 importScripts 进来，否则 SW 里 __quizFrameReader 未定义
  const bgSrc = fs.readFileSync(path.join(EXT, 'background.js'), 'utf8');
  check('background 载入 page-actions.js', /importScripts\(\s*['"]page-actions\.js['"]/.test(bgSrc));
  check('background 载入 frame-reader.js', /importScripts\(\s*['"]frame-reader\.js['"]/.test(bgSrc));

  const extId = unpackedId(EXT);
  check('扩展 ID 可推导（32 位 a-p）', /^[a-p]{32}$/.test(extId), extId);
  // 与 Edge 里实际注册的 ID 对照，确保算法没跑偏
  check('扩展 ID 与 Edge 注册值一致', extId === 'ckgfkofhemmgngienfplhneenmddcoei', extId);

  // frame-reader 的两个函数必须自包含：序列化后仍能独立执行
  const { readFrame, mergeFrames } = require('../extension/frame-reader');
  // readFrame(n, rootSel)：rootSel 是可选第二参数（站点配置里的题目区域选择器），
  // 所以这里只要求「签名包含 n」而不是长度恒为 1。
  check('readFrame 可序列化（注入不依赖外部变量）', typeof readFrame === 'function' && readFrame.length >= 1 && readFrame.length <= 2, String(readFrame.length));
  check('mergeFrames 可独立调用', typeof mergeFrames === 'function');

  // BUILD_VERSION 只作为「打包标记」，改扩展时要跟 manifest 一起改，便于人工核对
  const buildMatch = bgSrc.match(/const\s+BUILD_VERSION\s*=\s*['"]([^'"]+)['"]/);
  check('background 里有 BUILD_VERSION', !!buildMatch, buildMatch ? buildMatch[1] : '没找到');
  check(
    'BUILD_VERSION 与 manifest.version 一致',
    !!buildMatch && buildMatch[1] === mf.version,
    buildMatch ? 'build=' + buildMatch[1] + ' manifest=' + mf.version : ''
  );

  // popup 必须能显示版本并识别「文件已更新但浏览器没重载」。
  // 判定依据必须是「浏览器加载的版本」vs「磁盘上的版本」，后者只能问本机服务：
  // 曾经拿 BUILD_VERSION 当磁盘版本，实测行不通——浏览器把脚本也缓存了，
  // 改磁盘并重启 worker 后返回的仍是旧值，两者永远相等，警告永不触发。
  const popupSrc = fs.readFileSync(path.join(EXT, 'popup.js'), 'utf8');
  check('popup 显示扩展版本', /getManifest\(\)\.version/.test(popupSrc));
  check('popup 向本机服务查询磁盘版本', /\/api\/ext-version/.test(popupSrc));
  check('popup 发现磁盘更新时提示重新加载', /verWarn/.test(popupSrc) && /磁盘/.test(popupSrc));
  check('popup 不再用 BUILD_VERSION 当磁盘版本（那招无效）', !/type:\s*['"]build-version['"]/.test(popupSrc));
  const popupHtml = fs.readFileSync(path.join(EXT, 'popup.html'), 'utf8');
  check('popup.html 有版本占位元素', /id="ver"/.test(popupHtml) && /id="verWarn"/.test(popupHtml));

  // 版本检查工具必须能跑通（它读浏览器 Preferences，是排查「装了旧版」的唯一入口）
  const checkerSrc = fs.readFileSync(path.join(__dirname, '..', 'tools', 'check-ext.js'), 'utf8');
  check('版本检查工具存在且用 UTF-16LE 推导 ID', /utf16le/.test(checkerSrc) && /quiz-solver/.test(checkerSrc));

  /* ---------- B. 运行检查：注入真实页面 ---------- */
  process.env.QUIZ_API_KEY = 'mock';
  const cfg = loadConfig();
  const server = createServer({ config: cfg });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

  fs.rmSync(PROFILE, { recursive: true, force: true });
  // 优先 Edge：实测 Edge 159 仍然支持 --load-extension，
  // 而 Chrome 158 已经把它去掉了（加载会静默失败，只剩内置扩展）。
  const exe = fs.existsSync(EDGE) ? EDGE : CHROME;
  const child = spawn(exe, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE}`,
    `--load-extension=${EXT}`,
    '--disable-extensions-except=' + EXT,
    '--no-first-run',
    '--no-default-browser-check',
    '--headless=new',
    fixture,
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  let up = false;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).ok) { up = true; break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }

  try {
    check('浏览器启动', up);
    if (!up) throw new Error('浏览器未就绪');

    /* ---------- C. 真实加载检查（诚实判定） ---------- */
    // 只看**我们自己的** ID，绝不把浏览器内置扩展（Hangouts / Gemini 等）算进来。
    let loaded = false;
    let list = [];
    for (let i = 0; i < 25; i++) {
      list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      loaded = list.some((t) => t.type === 'service_worker' && t.url.includes(extId));
      if (loaded) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    // 兜底：配置目录里是否登记了我们的路径
    if (!loaded) {
      try {
        const pref = JSON.parse(fs.readFileSync(path.join(PROFILE, 'Default', 'Preferences'), 'utf8'));
        loaded = Object.values(pref?.extensions?.settings || {}).some(
          (s) => String(s?.path || '').replace(/\//g, '\\').toLowerCase() === EXT.toLowerCase()
        );
      } catch (_) {}
    }

    if (loaded) {
      check('扩展已加载（service worker 或配置目录）', true);
    } else {
      // 这是浏览器的已知限制，不是产品缺陷。如实跳过，不再假通过。
      skipped(
        '扩展已加载',
        '当前浏览器（' + (exe === CHROME ? 'Chrome' : 'Edge') + '）拒绝加载未打包扩展。' +
          '实测 Chrome 158 起 --load-extension 已失效；Edge 159 仍可用，装了 Edge 时会自动优先用它。' +
          '请手工在浏览器里「加载解压缩的扩展」'
      );
      const others = list.filter((t) => t.type === 'service_worker' && /^chrome-extension:/.test(t.url));
      check(
        '未把浏览器内置扩展误判为自己的（ID 精确匹配）',
        others.every((t) => !t.url.includes(extId)),
        others.map((t) => t.url).join(', ')
      );
    }

    /* ---------- B. 注入生产脚本验证真实 DOM ---------- */
    const { chromium } = require('playwright-core');
    const b = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const page = b.contexts()[0].pages().find((p) => p.url().includes('fixture-quiz'));
    check('找到题库页', !!page);
    if (page) {
      const { grabPage } = require('../extension/page-actions');
      const got = await page.evaluate(grabPage, 15000);
      check('grabPage 读到 3 个题号', /1\./.test(got.text) && /2\./.test(got.text) && /3\./.test(got.text), got.text.slice(0, 120));
      check('grabPage 统计到 12 个选项输入', got.hasInputs === 12, String(got.hasInputs));

      // clickInPage 跨 iframe 后引用了模块级函数，必须像生产代码那样整包注入
      await page.addScriptTag({ path: require.resolve('../extension/page-actions.js') });
      const clicked = await page.evaluate((answers) =>
        globalThis.__quizActions.clickInPage(answers), [
        { answer: 'B' }, { answer: 'C' }, { answer: 'B' },
      ]);
      check('clickInPage 点选 3 题', clicked.filter((c) => c.clicked).length === 3, JSON.stringify(clicked));
      const checked = await page.evaluate(() => Array.from(document.querySelectorAll('input:checked')).map((i) => i.value));
      check('DOM 真实选中 BCB', checked.join('') === 'BCB', JSON.stringify(checked));

      // frame-reader 在无 iframe 的页面上也要能工作
      const frameData = await page.evaluate(readFrame, 15000);
      check('readFrame 读到题干', /HTTP 协议默认使用的端口号/.test(frameData.text), frameData.text.slice(0, 100));
      check('readFrame 统计 12 个输入框', frameData.inputs === 12, String(frameData.inputs));
    }
    await b.close();

    /* ---------- /api/solve-page 协议 ---------- */
    const r = await fetch(`http://127.0.0.1:${PORT}/api/solve-page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: fixture,
        title: '离线测试：选择题',
        text: '1. 下列哪一项是 HTTP 协议默认使用的端口号？\nA. 21\nB. 80\nC. 443\nD. 8080\n2. 若 x + 3 = 10，则 x 等于？\nA. 5\nB. 6\nC. 7\nD. 13\n3. 光合作用主要发生在植物细胞的哪个结构中？\nA. 线粒体\nB. 叶绿体\nC. 细胞核\nD. 液泡',
        images: [],
      }),
    });
    const out = await r.json();
    check('/api/solve-page 识别 3 题', out.questions?.length === 3, JSON.stringify(out).slice(0, 250));
    check('/api/solve-page 答案 BCB', (out.questions || []).map((q) => q.answer).join('') === 'BCB');

    const opt = await fetch(`http://127.0.0.1:${PORT}/api/solve-page`, { method: 'OPTIONS' });
    check('CORS 预检通过', opt.status === 204 && opt.headers.get('access-control-allow-origin') === '*');
  } finally {
    server.close();
    require('./kill-own').killOwnBrowser(PROFILE);
    await new Promise((r) => setTimeout(r, 1200));
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(PROFILE, { recursive: true, force: true }); break; } catch (_) { await new Promise((r) => setTimeout(r, 600)); }
    }
  }

  console.log(`\n扩展测试：${pass} 通过，${fail} 失败，${skip} 跳过\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常：', e.message); process.exit(1); });
