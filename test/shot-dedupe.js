'use strict';
/**
 * v1.6.3 测试：同一次调用里内容相同的截图只识别一次 + 「只认截图」模式的报错文案。
 *
 * 真实事故：慕课长页滚动失效，9 张截图完全一样（MD5 相同），旧代码把 9 张全送
 * 视觉模型 → 73.5 秒只识别出 4 题。现在同图只调 1 次，其余复用结果。
 */
const assert = require('assert');
const { runPageContent } = require('../src/pipeline');

function makeStub() {
  const calls = { image: 0, inflight: 0, maxInflight: 0, texts: [] };
  return {
    calls,
    enabled: true,
    hasVision: true,
    isMock: true,
    visionProvider() {
      return { model: 'stub-vl' };
    },
    async extractQuestionsFromImage(base64) {
      calls.image++;
      calls.texts.push(base64);
      calls.inflight++;
      calls.maxInflight = Math.max(calls.maxInflight, calls.inflight);
      await new Promise((r) => setTimeout(r, 30));
      calls.inflight--;
      // 同一张图返回同一道题（题目-<base64>）
      return [
        {
          stem: `题目-${base64}`,
          multi: false,
          options: [
            { label: 'A', text: '甲' },
            { label: 'B', text: '乙' },
            { label: 'C', text: '丙' },
            { label: 'D', text: '丁' },
          ],
        },
      ];
    },
    async extractQuestionsFromText() {
      return [];
    },
    async solveQuestions(qs) {
      return qs.map((q, i) => ({
        ...q,
        index: i + 1,
        answer: 'B',
        answerText: '乙',
        reasoning: 'stub',
        confidence: 0.9,
      }));
    },
  };
}

let passed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.log('  ✗ ' + name + '\n      ' + e.message);
    process.exitCode = 1;
  }
};

(async () => {
  console.log('相同截图去重 + image 模式报错文案测试：');

  // 1) 9 张完全相同的图，不传缓存 → 只调 1 次模型
  const nine = Array.from({ length: 9 }, () => ({ base64: 'same', mime: 'image/png' }));
  const llm1 = makeStub();
  const r1 = await runPageContent({
    url: 'https://example.com/same',
    title: 'same',
    text: '',
    images: nine,
    cfg: { recognizeMode: 'image' },
    llm: llm1,
  });
  check('9 张相同截图：只调用 1 次视觉模型', () => assert.strictEqual(llm1.calls.image, 1));
  check('9 张相同截图：结果合并为 1 道题', () => assert.strictEqual(r1.questions.length, 1));
  check('9 张相同截图：题目内容正确', () => assert.strictEqual(r1.questions[0].stem, '题目-same'));
  check('9 张相同截图：仍有答案', () => assert.strictEqual(r1.questions[0].answer, 'B'));

  // 2) 混合：3 张相同 + 2 张不同的 → 3 次调用，题数 3
  const mixed = [
    { base64: 'a', mime: 'image/png' },
    { base64: 'a', mime: 'image/png' },
    { base64: 'b', mime: 'image/png' },
    { base64: 'a', mime: 'image/png' },
    { base64: 'c', mime: 'image/png' },
  ];
  const llm2 = makeStub();
  const r2 = await runPageContent({
    url: 'https://example.com/mixed',
    title: 'mixed',
    text: '',
    images: mixed,
    cfg: { recognizeMode: 'image' },
    llm: llm2,
  });
  check('混合截图：3 种不同内容 → 3 次调用', () => assert.strictEqual(llm2.calls.image, 3));
  check('混合截图：结果为 3 道题', () => assert.strictEqual(r2.questions.length, 3));
  check('混合截图：题干顺序与首次出现一致', () => {
    assert.deepStrictEqual(r2.questions.map((q) => q.stem), ['题目-a', '题目-b', '题目-c']);
  });

  // 3) 带缓存：第一次 5 张相同只 1 次调用并写 1 条缓存；第二次 0 次调用
  const cache = new Map();
  const five = Array.from({ length: 5 }, () => ({ base64: 'x', mime: 'image/png' }));
  const llm3 = makeStub();
  const r3 = await runPageContent({
    url: 'https://example.com/cache',
    title: 'cache',
    text: '',
    images: five,
    cfg: { recognizeMode: 'image' },
    llm: llm3,
    shotCache: cache,
  });
  check('带缓存：5 张相同只调用 1 次', () => assert.strictEqual(llm3.calls.image, 1));
  check('带缓存：只写入 1 条缓存', () => assert.strictEqual(cache.size, 1));
  check('带缓存：结果 1 道题', () => assert.strictEqual(r3.questions.length, 1));

  const llm4 = makeStub();
  await runPageContent({
    url: 'https://example.com/cache',
    title: 'cache',
    text: '',
    images: five,
    cfg: { recognizeMode: 'image' },
    llm: llm4,
    shotCache: cache,
  });
  check('带缓存：第二次完全相同 → 0 次调用', () => assert.strictEqual(llm4.calls.image, 0));

  // 4) 模型抛错时，同组截图都要报错（不能有静默的空结果）
  const llm5 = makeStub();
  llm5.extractQuestionsFromImage = async () => {
    throw new Error('boom');
  };
  const events5 = [];
  const r5 = await runPageContent({
    url: 'https://example.com/err',
    title: 'err',
    text: '',
    images: [{ base64: 'e', mime: 'image/png' }, { base64: 'e', mime: 'image/png' }],
    cfg: { recognizeMode: 'image' },
    llm: llm5,
    onEvent: (e) => events5.push(e),
  });
  check('同组失败：两条警告都带 boom', () => {
    assert.strictEqual(r5.ok, false);
    const ws = events5.filter((e) => e.stage === 'warn' && /boom/.test(e.message || ''));
    assert.ok(ws.length >= 2, JSON.stringify(events5));
  });

  // 5) image 模式识别不出题时，错误文案不应叫用户「改用图片模式」
  const llm6 = makeStub();
  llm6.extractQuestionsFromImage = async () => { llm6.calls.image++; return []; };
  const r6 = await runPageContent({
    url: 'https://example.com/none',
    title: 'none',
    text: '1. 这是网页文本里的题 A. 甲 B. 乙',
    images: [{ base64: 'z', mime: 'image/png' }],
    cfg: { recognizeMode: 'image' },
    llm: llm6,
  });
  check('image 模式 0 题：ok=false', () => assert.strictEqual(r6.ok, false));
  check('image 模式 0 题：文案不误导（不再说改用图片模式）', () => {
    assert.ok(!/改用「图片模式」/.test(r6.error), r6.error);
    assert.ok(/只认截图/.test(r6.error), r6.error);
  });
  check('image 模式 0 题：确实没调用文本识别', () => assert.strictEqual(llm6.calls.image, 1));

  // 6) auto 模式 0 题：保留原来的提示
  const llm7 = makeStub();
  llm7.extractQuestionsFromImage = async () => [];
  llm7.extractQuestionsFromText = async () => [];
  const r7 = await runPageContent({
    url: 'https://example.com/none-auto',
    title: 'none',
    text: 'nothing here',
    images: [{ base64: 'z', mime: 'image/png' }],
    cfg: { recognizeMode: 'auto' },
    llm: llm7,
  });
  check('auto 模式 0 题：仍提示改用图片模式', () => {
    assert.ok(/图片模式/.test(r7.error), r7.error);
  });

  console.log(`\n相同截图去重 + image 模式报错文案测试：${passed} 项通过`);
  if (process.exitCode) process.exit(1);
})().catch((e) => {
  console.error('✗ ' + (e.stack || e));
  process.exit(1);
});
