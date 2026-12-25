'use strict';
/**
 * 长页识别优化测试（单屏缓存 + 有限并发）。
 *
 * 长页会切成 N 屏，用户滚动时整页指纹会变，但大部分屏没变：
 *   - 第 1 次：5 屏全部调视觉模型，并发不超过 3；
 *   - 第 2 次：完全相同的 5 屏 → 0 次模型调用（全部命中单屏缓存）；
 *   - 第 3 次：只改了第 3 屏 → 只调 1 次模型，结果仍然 5 道题且顺序正确。
 * 同时验证不传缓存时（普通图片模式）行为不变。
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

const SHOTS = ['s1', 's2', 's3', 's4', 's5'].map((s) => ({ base64: s, mime: 'image/png' }));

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
  console.log('长页单屏缓存 + 并发测试：');

  // 一个简单的 Map 缓存，接口与服务端一致
  const cache = new Map();

  const llm1 = makeStub();
  const r1 = await runPageContent({
    url: 'https://example.com/long',
    title: 'long',
    text: '',
    images: SHOTS,
    cfg: { recognizeMode: 'image' },
    llm: llm1,
    shotCache: cache,
  });

  check('第 1 次：5 屏都调用了视觉模型', () => assert.strictEqual(llm1.calls.image, 5));
  check('第 1 次：并发有上限且真的并发（2~3）', () => {
    assert.ok(llm1.calls.maxInflight >= 2, 'max=' + llm1.calls.maxInflight);
    assert.ok(llm1.calls.maxInflight <= 3, 'max=' + llm1.calls.maxInflight);
  });
  check('第 1 次：5 道题且顺序与截图一致', () => {
    assert.strictEqual(r1.questions.length, 5);
    assert.deepStrictEqual(r1.questions.map((q) => q.stem), ['题目-s1', '题目-s2', '题目-s3', '题目-s4', '题目-s5']);
  });
  check('第 1 次：缓存写入了 5 条', () => assert.strictEqual(cache.size, 5));

  const llm2 = makeStub();
  const r2 = await runPageContent({
    url: 'https://example.com/long',
    title: 'long',
    text: '',
    images: SHOTS,
    cfg: { recognizeMode: 'image' },
    llm: llm2,
    shotCache: cache,
  });
  check('第 2 次：完全相同 → 0 次模型调用', () => assert.strictEqual(llm2.calls.image, 0));
  check('第 2 次：结果仍为 5 道题', () => assert.strictEqual(r2.questions.length, 5));
  check('第 2 次：答案仍正确', () => assert.deepStrictEqual(r2.questions.map((q) => q.answer), ['B', 'B', 'B', 'B', 'B']));

  // 只改第 3 屏（模拟滚动后中间一屏变了）
  const shots3 = SHOTS.map((s, i) => (i === 2 ? { base64: 's3-changed', mime: 'image/png' } : s));
  const llm3 = makeStub();
  const r3 = await runPageContent({
    url: 'https://example.com/long',
    title: 'long',
    text: '',
    images: shots3,
    cfg: { recognizeMode: 'image' },
    llm: llm3,
    shotCache: cache,
  });
  check('第 3 次：只重识别变动的那 1 屏', () => assert.strictEqual(llm3.calls.image, 1));
  check('第 3 次：只调用了变动的 s3-changed', () => assert.deepStrictEqual(llm3.calls.texts, ['s3-changed']));
  check('第 3 次：结果仍为 5 道题且第 3 题更新', () => {
    assert.strictEqual(r3.questions.length, 5);
    assert.strictEqual(r3.questions[2].stem, '题目-s3-changed');
    assert.strictEqual(r3.questions[0].stem, '题目-s1');
  });

  // 不传缓存：普通图片模式每次都应重识别（不能被全局缓存悄悄影响）
  const llm4 = makeStub();
  const r4 = await runPageContent({
    url: 'https://example.com/img',
    title: 'img',
    text: '',
    images: SHOTS,
    cfg: { recognizeMode: 'auto' },
    llm: llm4,
  });
  check('不传缓存时：照常调用 5 次视觉模型', () => assert.strictEqual(llm4.calls.image, 5));
  check('不传缓存时：结果 5 道题', () => assert.strictEqual(r4.questions.length, 5));

  console.log(`\n长页单屏缓存 + 并发测试：${passed} 项通过`);
  if (process.exitCode) process.exit(1);
})().catch((e) => {
  console.error('✗ ' + (e.stack || e));
  process.exit(1);
});
