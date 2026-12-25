'use strict';
/**
 * 跨域 iframe 读取测试。
 *
 * 背景：考试站（超星、学习通等）把题目放在**跨域** iframe 里。页面内脚本受
 * 同源策略限制读不到（contentDocument 为 null），只有扩展后台能用
 * chrome.scripting.executeScript({ allFrames: true }) 注入进去。这是「经常
 * 识别不到题目」的主因。
 *
 * 验证方式：直接使用扩展里的生产代码 `extension/frame-reader.js`
 *   - readFrame  → 逐 frame 读取（与 background 注入的是同一个函数）
 *   - mergeFrames → 合并去重（与 background 调用的是同一个函数）
 * 用 Playwright 的 frame.evaluate 对每个 frame 跑 readFrame，等价于
 * chrome.scripting 的 allFrames:true，只是换了注入通道。
 *
 * 为什么不加载真扩展：Chrome 137+ / Edge 159 已移除 --load-extension 开关，
 * 无头模式无法再加载未打包扩展（实测四种参数组合全部失败）。扩展的真实加载
 * 只能在用户手工「加载解压缩的扩展」后验证，见 README。
 */
const path = require('path');
const { chromium } = require('playwright-core');
const { serve } = require('./serve-fixture');
const { readFrame, mergeFrames } = require('../extension/frame-reader');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CDP_PORT = 9391;
const WEB_PORT = 7796;

let pass = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  pass++;
  console.log('  ✓ ' + name);
};

(async () => {
  const web = await serve(WEB_PORT);

  const browser = await chromium.launch({
    executablePath: require('fs').existsSync(CHROME) ? CHROME : EDGE,
    headless: true,
    args: ['--no-sandbox', '--disable-crash-reporter', '--disable-breakpad'],
  });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${WEB_PORT}/fixture-iframe-cross.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);

  // 前提：iframe 确实跨域
  const crossDomain = await page.evaluate(() => {
    const f = document.getElementById('qframe');
    try {
      return f.contentDocument === null;
    } catch (_) {
      return true;
    }
  });
  check('iframe 是跨域的（contentDocument 为 null）', crossDomain);

  const topOnly = await page.evaluate(() => document.body.innerText);
  check('顶层文字里没有题干', !/HTTP 协议默认/.test(topOnly), topOnly.slice(0, 80));

  // 生产逻辑：逐 frame 跑 readFrame，再 mergeFrames 合并
  const frames = page.frames();
  check('拿到多个 frame', frames.length >= 2, String(frames.length));

  const results = [];
  for (const f of frames) {
    try {
      results.push(await f.evaluate(readFrame, 15000));
    } catch (_) {
      // 被浏览器内部页面等跳过
    }
  }
  const merged = mergeFrames(results, 15000);

  check('读到跨域 iframe 里的题干', /HTTP 协议默认使用的端口号/.test(merged.text), merged.text.slice(0, 120));
  check('读到选项文字', /80/.test(merged.text) && /443/.test(merged.text), merged.text.slice(0, 120));
  check('读到 iframe 里的输入框', Number(merged.hasInputs) >= 4, String(merged.hasInputs));
  check('读到至少 2 个 frame', Number(merged.framesRead) >= 2, String(merged.framesRead));
  check('识别到「下一题」按钮', merged.hasNext === true, String(merged.nextText));
  check('保留了顶层文字（考试须知）', /考试须知|限时/.test(merged.text), merged.text.slice(0, 120));
  check('文本保留换行（题目没糊成一行）', /\n/.test(merged.text));

  // 用户翻页（跨域 iframe 内），再读一次必须看到第 2 题
  const frame = frames.find((f) => f.url().includes('fixture-quiz-steps-inner'));
  check('Playwright 能拿到跨域 frame', !!frame);
  await frame.click('#next');
  await page.waitForTimeout(400);

  const results2 = [];
  for (const f of page.frames()) {
    try {
      results2.push(await f.evaluate(readFrame, 15000));
    } catch (_) {}
  }
  const merged2 = mergeFrames(results2, 15000);
  check('翻页后读到第 2 题', /x \+ 3/.test(merged2.text), merged2.text.slice(0, 120));
  check('翻页后不再有第 1 题', !/HTTP 协议默认/.test(merged2.text), merged2.text.slice(0, 120));

  // 程序绝不点选项
  const checked = await frame.evaluate(
    () => document.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length
  );
  check('程序没点任何选项（checked=0）', checked === 0, String(checked));

  // mergeFrames 去重：同一段文字出现在两个 frame 里只保留一份
  const dup = mergeFrames(
    [
      { url: 'a', text: '同样的题目文字', inputs: 2, hasNext: false, hasSubmit: false },
      { url: 'b', text: '同样的题目文字', inputs: 2, hasNext: false, hasSubmit: false },
    ],
    15000
  );
  check('mergeFrames 按文字去重', dup.text === '同样的题目文字', dup.text);
  check('mergeFrames 累加输入框数', dup.hasInputs === 4, String(dup.hasInputs));

  await page.screenshot({ path: path.join(__dirname, 'iframe-cross-read.png') }).catch(() => {});
  await browser.close();
  web.close();

  console.log(`\n跨域 iframe 读取测试：${pass} 项通过`);
  process.exit(0);
})().catch((e) => {
  console.error('✗ ' + e.message);
  process.exit(1);
});
