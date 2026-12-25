'use strict';
/**
 * 识别方式测试：「只认截图」（recognizeMode: 'image'）是否真的不走文本。
 *
 * 用一个会记账的桩模型：
 *   - extractQuestionsFromImage 返回 1 道题（模拟「截图只认出部分题目」）
 *   - extractQuestionsFromText  返回 3 道题（模拟「网页文本里有全部题目」）
 *   - solveQuestions 原样记录收到的题数
 *
 * auto  模式：截图 1 题 < 文本 3 题 → 应该调用文本补全，最终 3 题
 * image 模式：只认截图 → 不应该调用文本，最终 1 题
 */
const assert = require('assert');
const { runPageContent } = require('../src/pipeline');

function makeStub() {
  const calls = { image: 0, text: 0, solve: [] };
  return {
    calls,
    enabled: true,
    hasVision: true,
    isMock: true,
    async extractQuestionsFromImage() {
      calls.image++;
      return [
        {
          stem: '1. HTTP 协议默认使用的端口号是?',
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
    async extractQuestionsFromText() {
      calls.text++;
      return [
        { stem: '1. HTTP 协议默认使用的端口号是?', options: [{ label: 'A', text: '21' }, { label: 'B', text: '80' }], multi: false },
        { stem: '2. 若 x + 3 = 10，则 x 等于?', options: [{ label: 'A', text: '3' }, { label: 'B', text: '7' }], multi: false },
        { stem: '3. 光合作用的场所是?', options: [{ label: 'A', text: '线粒体' }, { label: 'B', text: '叶绿体' }], multi: false },
      ];
    },
    async solveQuestions(qs) {
      calls.solve.push(qs.length);
      return qs.map((q, i) => ({ ...q, answer: 'B', answerText: q.options?.[1]?.text || '', reasoning: 'stub', confidence: 1, index: i + 1 }));
    },
  };
}

const PAGE_TEXT = [
  '1. HTTP 协议默认使用的端口号是?',
  'A. 21',
  'B. 80',
  'C. 443',
  'D. 3306',
  '2. 若 x + 3 = 10，则 x 等于?',
  'A. 3',
  'B. 7',
  '3. 光合作用的场所是?',
  'A. 线粒体',
  'B. 叶绿体',
].join('\n');

const SHOTS = [{ base64: 'AAAA', mime: 'image/png' }];

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ ok: true, name });
    console.log(`  \u2713 ${name}`);
  } catch (e) {
    results.push({ ok: false, name, error: e.message });
    console.log(`  \u2717 ${name}\n      ${e.message}`);
  }
}

(async () => {
  console.log('识别方式测试（只认截图 vs 截图+文本）');

  // ---- auto 模式 ----
  const autoLLM = makeStub();
  const autoRes = await runPageContent({
    url: 'https://example.com/q',
    title: 'auto',
    text: PAGE_TEXT,
    images: SHOTS,
    cfg: { recognizeMode: 'auto' },
    llm: autoLLM,
  });

  check('auto 模式：调用了截图识别', () => assert.strictEqual(autoLLM.calls.image, 1));
  check('auto 模式：调用了文本补全（截图只 1 题 < 文本 3 题）', () => assert.strictEqual(autoLLM.calls.text, 1));
  check('auto 模式：最终 3 道题', () => assert.strictEqual(autoRes.questions.length, 3));
  check('auto 模式：有「已用文本补全」提示', () =>
    assert.ok(autoRes.warnings.some((w) => /文本补全/.test(w)), JSON.stringify(autoRes.warnings)));
  check('auto 模式：结果 ok', () => assert.strictEqual(autoRes.ok, true));

  // ---- image 模式 ----
  const imgLLM = makeStub();
  const imgRes = await runPageContent({
    url: 'https://example.com/q',
    title: 'image',
    text: PAGE_TEXT,
    images: SHOTS,
    cfg: { recognizeMode: 'image' },
    llm: imgLLM,
  });

  check('image 模式：调用了截图识别', () => assert.strictEqual(imgLLM.calls.image, 1));
  check('image 模式：完全没有调用文本识别', () => assert.strictEqual(imgLLM.calls.text, 0));
  check('image 模式：最终只有截图识别出的 1 道题', () => assert.strictEqual(imgRes.questions.length, 1));
  check('image 模式：没有「文本补全」提示', () =>
    assert.ok(!imgRes.warnings.some((w) => /文本补全/.test(w)), JSON.stringify(imgRes.warnings)));
  check('image 模式：结果 ok', () => assert.strictEqual(imgRes.ok, true));

  // ---- image 模式但没截图 → 退回文本 ----
  const noShotLLM = makeStub();
  const noShotRes = await runPageContent({
    url: 'https://example.com/q',
    title: 'image-noshot',
    text: PAGE_TEXT,
    images: [],
    cfg: { recognizeMode: 'image' },
    llm: noShotLLM,
  });

  check('image 模式无截图：退回了文本识别', () => assert.strictEqual(noShotLLM.calls.text, 1));
  check('image 模式无截图：有明确的降级提示', () =>
    assert.ok(noShotRes.warnings.some((w) => /没拿到截图/.test(w)), JSON.stringify(noShotRes.warnings)));
  check('image 模式无截图：仍然得到 3 道题', () => assert.strictEqual(noShotRes.questions.length, 3));

  // ---- 默认值（不传 recognizeMode）应为 auto ----
  const defLLM = makeStub();
  const defRes = await runPageContent({
    url: 'https://example.com/q',
    title: 'default',
    text: PAGE_TEXT,
    images: SHOTS,
    cfg: {},
    llm: defLLM,
  });
  check('默认走 auto：调用了文本补全', () => assert.strictEqual(defLLM.calls.text, 1));
  check('默认走 auto：最终 3 道题', () => assert.strictEqual(defRes.questions.length, 3));

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\n识别方式测试：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();
