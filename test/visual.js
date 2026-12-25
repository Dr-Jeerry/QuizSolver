/**
 * 视觉模式测试（MAA 式：截图 → 定位 → 坐标点击）。
 *
 * 用 Canvas 试卷做验证 —— 题目全画在 <canvas> 上，DOM 里一个字都没有，
 * 所以 DOM 模式必然失败，只有视觉模式能处理。
 *
 * 这个测试**不需要真实模型**：用一个桩 LLM 模拟「看图返回归一化坐标框」，
 * 验证坐标换算、点击落点、翻页是否正确。
 */
const path = require('path');
const { pathToFileURL } = require('url');
const { launchBrowser, closeBrowser } = require('../src/browser');
const { visualSolvePage, visualNext, normToCss, readPngSize } = require('../src/visual');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? '  → ' + extra : ''}`); }
}

/** 桩模型：把已知的 canvas 坐标换算成 0~1000 归一化值返回 */
function makeStubLLM(viewport, canvasW, canvasH) {
  // fixture 里选项/按钮的 canvas 坐标是固定的，这里按 1000 归一化
  const n = (v, total) => Math.round((v / total) * 1000);

  const OPT_X = 120;
  const OPT_W = 760;
  const OPT_Y0 = 200;
  const OPT_H = 62;
  const optBox = (i) => {
    const y = OPT_Y0 + i * OPT_H;
    return [n(OPT_X, canvasW), n(y, canvasH), n(OPT_X + OPT_W, canvasW), n(y + OPT_H - 12, canvasH)];
  };

  const BANK = [
    { stem: '1. HTTP 协议默认使用的端口号是？', opts: [['A', '21'], ['B', '80'], ['C', '443'], ['D', '3306']], answer: 'B' },
    { stem: '2. 若 x + 3 = 10，则 x 等于？', opts: [['A', '5'], ['B', '6'], ['C', '7'], ['D', '8']], answer: 'C' },
    { stem: '3. 植物进行光合作用的主要场所是？', opts: [['A', '线粒体'], ['B', '叶绿体'], ['C', '细胞核'], ['D', '核糖体']], answer: 'B' },
  ];

  return {
    pageNo: 0,
    async visionJSON() {
      const q = BANK[this.pageNo] || BANK[0];
      return {
        questions: [{
          stem: q.stem,
          multi: false,
          options: q.opts.map(([label, text], i) => ({ label, text, box: optBox(i) })),
        }],
        next: {
          text: '下一题',
          box: [n(300, canvasW), n(700, canvasH), n(450, canvasW), n(752, canvasH)],
        },
        submit: {
          text: '提交答案',
          box: [n(120, canvasW), n(700, canvasH), n(260, canvasW), n(752, canvasH)],
        },
      };
    },
    async solveQuestions(qs) {
      const q = BANK[this.pageNo] || BANK[0];
      return qs.map((x, i) => ({
        index: i + 1,
        stem: x.stem,
        multi: false,
        options: x.options,
        answer: q.answer,
        answerText: x.options.find((o) => o.label === q.answer)?.text || '',
        confidence: 0.95,
        reason: '测试桩',
      }));
    },
  };
}

(async () => {
  const file = path.join(__dirname, 'fixture-canvas.html');
  const url = pathToFileURL(file).href;

  const handle = await launchBrowser({ headless: true, browserChannel: 'chrome', waitAfterLoadMs: 300 });
  const page = await handle.context.newPage();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);

  console.log('\n[视觉模式测试] Canvas 试卷（DOM 里没有题目）');

  // 0) 先确认 DOM 里真的读不到题目
  const domText = await page.evaluate(() => document.body.innerText.trim());
  check('页面 DOM 里没有题目文字', domText.length === 0 || !/HTTP 协议默认/.test(domText), `len=${domText.length}`);

  // 1) 截图与尺寸
  const { viewportShot } = require('../src/visual');
  const shot = await viewportShot(page);
  check('截到视口图', !!shot.base64 && shot.base64.length > 1000, `len=${shot.base64.length}`);
  check('读到图片真实尺寸', shot.imgWidth > 0 && shot.imgHeight > 0, `${shot.imgWidth}x${shot.imgHeight}`);
  check('视口尺寸正确', shot.cssWidth === 1280 && shot.cssHeight === 900, `${shot.cssWidth}x${shot.cssHeight}`);

  // 2) 坐标换算
  const pt = normToCss([0, 0, 1000, 1000], shot);
  check('归一化 (0,0)-(1000,1000) 覆盖整屏', pt.x === 640 && pt.y === 450, JSON.stringify(pt));
  const mid = normToCss([500, 500, 500, 500], shot);
  check('中心点换算正确', Math.abs(mid.x - 640) < 2 && Math.abs(mid.y - 450) < 2, JSON.stringify(mid));

  // 3) 视觉作答：第 1 题
  const llm = makeStubLLM({ w: 1280, h: 900 }, 1280, 900);
  const r1 = await visualSolvePage(page, { llm, autoClick: true });
  check('视觉识别出 1 题', r1.questions.length === 1, `n=${r1.questions.length}`);
  check('题目文字正确', /HTTP 协议默认/.test(r1.questions[0].stem), r1.questions[0].stem);
  check('答案正确（B）', r1.questions[0].answer === 'B', r1.questions[0].answer);
  check('选项都带坐标', r1.questions[0].options.every((o) => o.point && o.point.x > 0));
  check('点选成功', r1.clicked.length === 1 && r1.clicked[0].clicked === true, JSON.stringify(r1.clicked));
  check('点选方式是按坐标', r1.clicked[0].how === 'visual-point', r1.clicked[0].how);
  check('定位到「下一题」', !!r1.nav.next && !!r1.nav.next.point, JSON.stringify(r1.nav.next));
  check('定位到「提交」', !!r1.nav.submit && !!r1.nav.submit.point);

  const picked1 = await page.evaluate(() => window.__picked);
  check('canvas 记录到选中第 2 个选项', picked1 === 1, `picked=${picked1}`);

  // 4) 视觉翻页
  const step = await visualNext(page, r1.nav, { allowSubmit: false });
  check('视觉翻页成功', step.clicked === true && step.kind === 'next', JSON.stringify(step));
  await page.waitForTimeout(400);
  const idx1 = await page.evaluate(() => window.__idx);
  check('页面翻到第 2 题', idx1 === 1, `idx=${idx1}`);

  // 5) 第 2 题
  llm.pageNo = 1;
  const r2 = await visualSolvePage(page, { llm, autoClick: true });
  check('第 2 题答案正确（C）', r2.questions[0]?.answer === 'C', r2.questions[0]?.answer);
  const picked2 = await page.evaluate(() => window.__picked);
  check('第 2 题点选第 3 个选项', picked2 === 2, `picked=${picked2}`);

  // 6) 第 3 题 + 完成
  await visualNext(page, r2.nav, { allowSubmit: false });
  await page.waitForTimeout(400);
  llm.pageNo = 2;
  const r3 = await visualSolvePage(page, { llm, autoClick: true });
  check('第 3 题答案正确（B）', r3.questions[0]?.answer === 'B', r3.questions[0]?.answer);

  const step3 = await visualNext(page, r3.nav, { allowSubmit: false });
  check('最后一页点「完成」', step3.clicked === true, JSON.stringify(step3));
  await page.waitForTimeout(400);
  const done = await page.evaluate(() => window.__done === true);
  check('页面显示已完成', done === true);

  await closeBrowser(handle);

  console.log(`\n视觉模式测试：\x1b[32m${pass} 通过\x1b[0m，${fail ? `\x1b[31m${fail} 失败\x1b[0m` : '0 失败'}\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
