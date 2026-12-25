'use strict';
/**
 * 多选题端到端测试：真实浏览器打开 fixture-multi.html
 *   1) 单选 + 多选混合页面能正确点选
 *   2) 多选答案 "ABC" / "AC" 全部选中，且不会残留旧选择
 *   3) 再次作答会先清空不该选的项
 */
const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const { launchBrowser, closeBrowser, clickAnswers, extractPageText } = require('../src/browser');
const { normalizeQuestions, toLabelList } = require('../src/llm');

const FIXTURE = pathToFileURL(path.join(__dirname, 'fixture-multi.html')).href;
let passed = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  passed++;
  console.log('  ✓ ' + name);
};

function cfg() {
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
    waitAfterLoadMs: 200,
    maxScreenshotHeight: 6000,
    port: 0,
  };
}

(async () => {
  const handle = await launchBrowser(cfg());
  try {
    const page = handle.context.pages()[0] || (await handle.context.newPage());
    await page.goto(FIXTURE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(300);

    const text = await extractPageText(page);
    check('页面文本含多选标记', /多选/.test(text));

    // 题型识别
    const qs = normalizeQuestions({
      questions: [
        { stem: '1. 下列哪一项是 HTTP 协议默认使用的端口号？', options: ['A. 21', 'B. 80', 'C. 443', 'D. 3306'] },
        { stem: '2.（多选）下列哪些属于 HTTP 请求方法？', options: ['A. GET', 'B. POST', 'C. PUT', 'D. FTP'] },
        { stem: '3. 多选题：下列哪些是关系型数据库？', options: ['A. MySQL', 'B. Redis', 'C. Oracle', 'D. HTML'] },
        { stem: '4. 若 x + 3 = 10，则 x 的值为？', options: ['A. 5', 'B. 6', 'C. 7', 'D. 8'] },
      ],
    });
    check('4 题都识别到', qs.length === 4, String(qs.length));
    check('多选标记正确', JSON.stringify(qs.map((q) => q.multi)) === '[false,true,true,false]', JSON.stringify(qs.map((q) => q.multi)));

    // 点选：第 2 题 ABC，第 3 题 AC
    const answers = [
      { index: 1, answer: 'B', answerText: '80' },
      { index: 2, answer: 'ABC', answerText: 'GET / POST / PUT' },
      { index: 3, answer: 'AC', answerText: 'MySQL / Oracle' },
      { index: 4, answer: 'C', answerText: '7' },
    ];
    const clicks = await clickAnswers(page, answers);
    check('4 题全部点选成功', clicks.every((c) => c.clicked), JSON.stringify(clicks.map((c) => c.clicked)));

    const dom = await page.evaluate(() =>
      Array.from(document.querySelectorAll('input:checked')).map((i) => i.name + '=' + i.value)
    );
    check('第 1 题单选 B', dom.includes('q1=B'), dom.join(' '));
    check('第 2 题多选 ABC', dom.includes('q2=A') && dom.includes('q2=B') && dom.includes('q2=C'), dom.join(' '));
    check('第 3 题多选 AC', dom.includes('q3a=A') && dom.includes('q3c=C'), dom.join(' '));
    check('第 3 题未选 B/D', !dom.includes('q3b=B') && !dom.includes('q3d=D'), dom.join(' '));
    check('第 4 题单选 C', dom.includes('q4=C'), dom.join(' '));

    // 回读的 labels 与期望一致
    check('第 2 题回读 labels=ABC', JSON.stringify(clicks[1].labels) === '["A","B","C"]', JSON.stringify(clicks[1].labels));
    check('第 3 题回读 labels=AC', JSON.stringify(clicks[2].labels) === '["A","C"]', JSON.stringify(clicks[2].labels));

    // 改成只选 A，应清掉 B/C
    await clickAnswers(page, [
      { index: 1, answer: 'B' },
      { index: 2, answer: 'A' },
      { index: 3, answer: 'A' },
      { index: 4, answer: 'C' },
    ]);
    const dom2 = await page.evaluate(() =>
      Array.from(document.querySelectorAll('input:checked')).map((i) => i.name + '=' + i.value)
    );
    check('改答案后第 2 题只剩 A', dom2.filter((s) => s.startsWith('q2=')).join(',') === 'q2=A', dom2.join(' '));
    check('改答案后第 3 题只剩 A', dom2.filter((s) => s.startsWith('q3')).join(',') === 'q3a=A', dom2.join(' '));

    // 提交按钮读到正确结果
    await clickAnswers(page, [
      { index: 1, answer: 'B' },
      { index: 2, answer: 'ABC' },
      { index: 3, answer: 'AC' },
      { index: 4, answer: 'C' },
    ]);
    await page.click('#submit');
    await page.waitForTimeout(200);
    const submitted = await page.textContent('#result');
    check('提交结果显示 ABC 与 AC', submitted.includes('q2=ABC') && submitted.includes('q3=AC'), submitted);
  } finally {
    await closeBrowser(handle);
  }

  // 解析层：常见多选写法
  const opts = [{ label: 'A', text: 'GET' }, { label: 'B', text: 'POST' }, { label: 'C', text: 'PUT' }, { label: 'D', text: 'FTP' }];
  check('toLabelList("AC")', JSON.stringify(toLabelList('AC', opts)) === '["A","C"]');
  check('toLabelList("A、C")', JSON.stringify(toLabelList('A、C', opts)) === '["A","C"]');
  check('toLabelList("A,C,D")', JSON.stringify(toLabelList('A,C,D', opts)) === '["A","C","D"]');
  check('toLabelList("GET、PUT")', JSON.stringify(toLabelList('GET、PUT', opts)) === '["A","C"]');

  console.log(`\n多选测试：${passed} 通过，0 失败\n`);
})().catch((e) => {
  console.error('\n✗ 测试失败：', e.message);
  process.exit(1);
});
