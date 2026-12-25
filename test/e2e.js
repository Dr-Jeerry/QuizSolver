'use strict';
/**
 * 离线端到端测试：
 *   1) LLM 层：JSON 抽取容错、题目归一化、mock 推理
 *   2) 浏览器层：打开本地题库页 → 截图 → 点选答案（校验真实 radio 被选中）
 *   3) 服务层：/api/solve-json 全链路（mock 模型）
 * 不访问外网，不需要 API Key。
 */
const assert = require('assert');
const path = require('path');
const http = require('http');
const fs = require('fs');
const { pathToFileURL } = require('url');

const { LLM, extractJSON, normalizeQuestions, toLabelList, MOCK_BANK } = require('../src/llm');
const { launchBrowser, closeBrowser, captureScreenshots, clickAnswers, extractPageText } = require('../src/browser');
const { createServer } = require('../server');

const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-quiz.html')).href;
let passed = 0;
const ok = (name) => { passed++; console.log('  ✓ ' + name); };

function mockCfg() {
  return {
    baseURL: 'http://127.0.0.1:1/v1',
    apiKey: 'mock',
    model: 'mock',
    visionModel: '',
    temperature: 0.2,
    maxTokens: 800,
    timeoutMs: 5000,
    headless: true,
    browserChannel: 'chrome',
    userDataDir: '',
    autoClick: true,
    autoSubmit: false,
    waitAfterLoadMs: 300,
    maxScreenshotHeight: 6000,
    port: 0,
  };
}

(async () => {
  console.log('\n[1] LLM 层');

  assert.deepStrictEqual(extractJSON('{"a":1}'), { a: 1 });
  assert.deepStrictEqual(extractJSON('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepStrictEqual(extractJSON('前缀说明 {"a":{"b":[1,2]}} 后缀'), { a: { b: [1, 2] } });
  assert.strictEqual(extractJSON('没有 json'), null);
  ok('extractJSON 能处理裸 JSON / 代码块 / 夹杂文本');

  // 真实模型（Qwen3.8-Flash-Next）偶发吐出的畸形 JSON：键后面给的是 tab+逗号而不是冒号
  const broken = '{"questions":[],"next"\t,{"text":"下一题","box":[1,2,3,4]},"submit"\t,{"text":"提交","box":[5,6,7,8]}}';
  const fixedObj = extractJSON(broken);
  assert.ok(fixedObj, '缺冒号的畸形 JSON 应能修复');
  assert.strictEqual(fixedObj.next.text, '下一题');
  assert.strictEqual(fixedObj.submit.text, '提交');
  assert.deepStrictEqual(extractJSON('{"a":1,}'), { a: 1 }, '尾随逗号应能修复');
  assert.deepStrictEqual(extractJSON('{"a"\u0001:1}'), { a: 1 }, '裸控制字符应能修复');
  assert.deepStrictEqual(extractJSON('{“a”:1}'), { a: 1 }, '全角引号与冒号应能修复');
  ok('extractJSON 能修复模型吐出的畸形 JSON');

  const nq = normalizeQuestions({
    questions: [
      { stem: '题干一', options: ['A. 甲', 'B. 乙', 'C. 丙'] },
      { stem: '题干二', options: [{ label: 'a', text: '一' }, { label: 'b', text: '二' }] },
      { stem: '', options: ['A. x', 'B. y'] },
      { stem: '只有一项', options: ['A. x'] },
    ],
  });
  assert.strictEqual(nq.length, 2, '应过滤空题干与选项不足的题');
  assert.deepStrictEqual(nq[0].options.map((o) => o.label), ['A', 'B', 'C']);
  assert.deepStrictEqual(nq[1].options.map((o) => o.label), ['A', 'B']);
  ok('normalizeQuestions 归一化选项并过滤脏数据');

  const llm = new LLM(mockCfg());
  assert.ok(llm.enabled && llm.isMock);
  const extracted = await llm.extractQuestionsFromImage('ZmFrZQ==', 'image/png');
  assert.ok(extracted.length === 2, '图片模式 mock 返回 2 题');
  const solved = await llm.solveQuestions(MOCK_BANK.map((q, i) => ({ index: i + 1, stem: q.stem, options: q.options })));
  assert.deepStrictEqual(solved.map((q) => q.answer), ['B', 'C', 'B']);
  assert.ok(solved.every((q) => q.reasoning && q.confidence > 0));
  ok('mock 识别 + 推理给出正确答案与解析');

  // ---- 多选题 ----
  const opts = [{ label: 'A', text: 'GET' }, { label: 'B', text: 'POST' }, { label: 'C', text: 'PUT' }, { label: 'D', text: 'FTP' }];
  assert.deepStrictEqual(toLabelList('AC', opts), ['A', 'C']);
  assert.deepStrictEqual(toLabelList('A、C', opts), ['A', 'C']);
  assert.deepStrictEqual(toLabelList('a,c', opts), ['A', 'C']);
  assert.deepStrictEqual(toLabelList('选项A和C', opts), ['A', 'C']);
  assert.deepStrictEqual(toLabelList(['A', 'C'], opts), ['A', 'C']);
  assert.deepStrictEqual(toLabelList('POST、PUT', opts), ['B', 'C']);
  assert.deepStrictEqual(toLabelList('B', opts), ['B']);
  ok('toLabelList 兼容 AC / A、C / 数组 / 选项原文');

  const multiNq = normalizeQuestions({
    questions: [
      { stem: '（多选）下列哪些是 HTTP 方法？', options: ['A. GET', 'B. POST', 'C. FTP'] },
      { stem: '普通单选题', options: ['A. 1', 'B. 2'] },
      { stem: '标记题', multi: true, options: ['A. 1', 'B. 2'] },
    ],
  });
  assert.deepStrictEqual(multiNq.map((q) => q.multi), [true, false, true], '题干含“多选”或显式 multi 应识别为多选');
  ok('normalizeQuestions 能识别多选题');

  // 多选答案不应被截成单个字母
  const fakeLLM = new LLM(mockCfg());
  fakeLLM.chat = async () => JSON.stringify({
    answers: [
      { index: 1, answer: 'AC', reasoning: 'r1' },
      { index: 2, answer: 'B', reasoning: 'r2' },
    ],
  });
  const multiSolved = await fakeLLM.solveQuestions([
    { index: 1, stem: '（多选）题一', multi: true, options: opts },
    { index: 2, stem: '单选二', multi: false, options: opts },
  ]);
  assert.strictEqual(multiSolved[0].answer, 'AC', '多选答案应保留全部字母');
  assert.strictEqual(multiSolved[0].answerText, 'GET / PUT');
  assert.strictEqual(multiSolved[1].answer, 'B');
  ok('多选答案完整保留、单选答案仍是单字母');

  console.log('\n[2] 浏览器层');
  const cfg = mockCfg();
  const handle = await launchBrowser(cfg);
  let page;
  try {
    page = handle.context.pages()[0] || (await handle.context.newPage());
    await page.goto(FIXTURE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(200);

    const shots = await captureScreenshots(page, cfg);
    assert.ok(shots.length >= 1 && shots[0].buffer.length > 1000, '应产生截图');
    assert.ok(Buffer.isBuffer(Buffer.from(shots[0].base64, 'base64')));
    ok(`截图成功（${shots.length} 张，${Math.round(shots[0].buffer.length / 1024)} KB）`);

    const text = await extractPageText(page);
    assert.ok(text.includes('HTTP') && text.includes('光合作用'));
    ok('页面文本抽取正常');

    const answers = [
      { index: 1, answer: 'B', answerText: '80' },
      { index: 2, answer: 'C', answerText: '7' },
      { index: 3, answer: 'B', answerText: '叶绿体' },
    ];
    const clicks = await clickAnswers(page, answers);
    assert.deepStrictEqual(clicks.map((c) => c.clicked), [true, true, true], '三题都应点选成功');
    const checked = await page.evaluate(() =>
      ['q1', 'q2', 'q3'].map((n) => document.querySelector(`input[name="${n}"]:checked`)?.value || null)
    );
    assert.deepStrictEqual(checked, ['B', 'C', 'B'], '真实 radio 应被选中');
    ok('自动点选命中正确答案（校验 DOM checked 状态）');

    // 题量超出页面时应优雅失败而不是抛错
    const none = await clickAnswers(page, [
      { index: 1, answer: 'A' },
      { index: 2, answer: 'A' },
      { index: 3, answer: 'A' },
      { index: 4, answer: 'A' },
      { index: 5, answer: 'A' },
    ]);
    assert.strictEqual(none[3].clicked, false, '超出页面题量应返回未点选');
    assert.strictEqual(none[4].how, 'no-option-input');
    ok('题量超出页面时安全返回未点选');
  } finally {
    await closeBrowser(handle);
  }

  console.log('\n[3] 服务层（/api/solve-json 全链路）');
  const cfg2 = mockCfg();
  const server = createServer({ config: cfg2 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/solve-json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: FIXTURE, autoClick: true, autoSubmit: false, headless: true }),
    });
    const data = await res.json();
    assert.strictEqual(data.ok, true, '接口应成功: ' + (data.error || ''));
    assert.strictEqual(data.questions.length, 3, '应识别出 3 题（视觉分片 + 文本回退合并）');
    assert.deepStrictEqual(data.questions.map((q) => q.answer), ['B', 'C', 'B']);
    assert.ok(data.screenshots.length >= 1);
    assert.ok(data.clicked.filter((c) => c.clicked).length >= 3, '应至少点选 3 题');
    ok(`全链路：${data.questions.length} 题、答案 ${data.questions.map((q) => q.answer).join('')}、点选 ${data.clicked.filter((c) => c.clicked).length} 题`);

    // 静态资源
    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.strictEqual(home.status, 200);
    const html = await home.text();
    assert.ok(html.includes('QuizSolver'));
    ok('首页可访问');

    const shotUrl = '/shots/' + data.screenshots[0].split(/[\\/]/).pop();
    const shotRes = await fetch(`http://127.0.0.1:${port}${shotUrl}`);
    assert.strictEqual(shotRes.status, 200);
    assert.ok((await shotRes.arrayBuffer()).byteLength > 1000);
    ok('截图可通过 /shots/ 访问');

    const bad = await fetch(`http://127.0.0.1:${port}/api/solve-json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const badData = await bad.json();
    assert.strictEqual(badData.ok, false);
    assert.ok(/缺少输入/.test(badData.error));
    ok('空输入返回明确错误');
  } finally {
    server.close();
  }

  console.log(`\n全部通过：${passed} 项\n`);
  process.exit(0);
})().catch((e) => {
  console.error('\n✗ 测试失败：', e && e.stack || e);
  process.exit(1);
});
