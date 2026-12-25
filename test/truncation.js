'use strict';
/**
 * 「输出被截断 → 静默全选 A」回归测试。
 *
 * 现场：DeepSeek-V4.1-Flash 是推理模型，思考 token 也计入 max_tokens。
 * config.json 的 maxTokens=1600 时，一次发 14 道线代题 → finish_reason=length、
 * content=""；旧代码把空串解析成 []，solveQuestions 对每题兜底成选项 A，
 * 于是整页 14 题全答 A（看起来像「模型不会做线代」）。
 *
 * 这里用假 OpenAI 服务锁定修复后的行为：
 *   1) finish_reason=length 且 content 为空 → 自动把 max_tokens 翻倍重试，第二次成功
 *   2) 一直 length → 抛可读错误（OUTPUT_TRUNCATED），不再静默返回空串
 *   3) length 但 content 已经能解析 → 直接用，不重试
 *   4) 模型漏答某题 → 只对漏的题补问一次
 *   5) 补问后仍没有答案 → answer 留空、confidence 0，绝不默认成 A
 *   6) 点选层遇到空答案 → how='no-answer'、clicked=false，绝不默认点 A
 *   7) 解题提示词包含线性代数检查清单
 */
const assert = require('assert');
const http = require('http');
const { LLM, normalizeQuestions } = require('../src/llm');
const { launchBrowser, closeBrowser, ensureActions } = require('../src/browser');

let passed = 0;
const ok = (n) => { passed++; console.log('  ✓ ' + n); };

/** 一个可编程的假 OpenAI 服务：handler(body, n) 返回 choices[0] 的部分字段 */
function makeServer(handler) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      calls++;
      const out = handler(body, calls);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [out] }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server,
    base: `http://127.0.0.1:${server.address().port}/v1`,
    calls: () => calls,
  })));
}

const baseCfg = (base) => ({
  baseURL: base,
  apiKey: 'sk-test',
  model: 'reasoner-x',
  visionModel: '',
  vision: null,
  solver: null,
  temperature: 0.2,
  maxTokens: 1600,
  timeoutMs: 8000,
});

const QS = [
  { index: 1, stem: '设 α=(1,2,3)，则 2α=?', options: [{ label: 'A', text: '(1,2,3)' }, { label: 'B', text: '(2,4,6)' }] },
  { index: 2, stem: '若 x+3=10，则 x=?', options: [{ label: 'A', text: '5' }, { label: 'B', text: '6' }, { label: 'C', text: '7' }] },
];

(async () => {
  // 1) 第一次 length 空串，第二次（max_tokens 翻倍）成功
  {
    const srv = await makeServer((body, n) => {
      if (n === 1) return { finish_reason: 'length', message: { role: 'assistant', content: '', reasoning: '思考中…' } };
      return {
        finish_reason: 'stop',
        message: {
          role: 'assistant',
          content: JSON.stringify({ answers: [{ index: 1, answer: 'B', reasoning: '2α=(2,4,6)', confidence: 0.9 }] }),
        },
      };
    });
    const llm = new LLM(baseCfg(srv.base));
    const out = await llm.chat([{ role: 'user', content: 'hi' }], { maxTokens: 1600 });
    assert.ok(out.includes('answers'), '应拿到第二次的 JSON');
    assert.strictEqual(srv.calls(), 2, '应重试一次');
    assert.ok(srv.calls() >= 2);
    ok('finish_reason=length 且 content 为空 → 自动翻倍 max_tokens 重试成功');
    srv.server.close();
  }

  // 2) 一直 length → 抛 OUTPUT_TRUNCATED 可读错误
  {
    const srv = await makeServer(() => ({ finish_reason: 'length', message: { role: 'assistant', content: '', reasoning: '很长很长的思考' } }));
    const llm = new LLM(baseCfg(srv.base));
    await assert.rejects(
      () => llm.chat([{ role: 'user', content: 'hi' }], { maxTokens: 1600 }),
      (e) => e.code === 'OUTPUT_TRUNCATED' && /maxTokens|max_tokens/.test(e.message) && /截断/.test(e.message)
    );
    assert.ok(srv.calls() >= 3, '应翻倍重试两次后放弃，实际调用 ' + srv.calls());
    ok('一直截断 → 抛可读错误（不再返回空串）');
    srv.server.close();
  }

  // 3) length 但 content 已能解析 → 直接返回，不重试
  {
    const srv = await makeServer(() => ({
      finish_reason: 'length',
      message: { role: 'assistant', content: JSON.stringify({ answers: [{ index: 1, answer: 'B' }] }) },
    }));
    const llm = new LLM(baseCfg(srv.base));
    const out = await llm.chat([{ role: 'user', content: 'hi' }], { maxTokens: 1600 });
    assert.ok(out.includes('"B"'));
    assert.strictEqual(srv.calls(), 1, '内容可用就不该重试');
    ok('finish_reason=length 但 content 完整可解析 → 直接采用');
    srv.server.close();
  }

  // 4) 模型漏答第 2 题 → 只对漏的题补问一次
  {
    let seenRetry = null;
    const srv = await makeServer((body) => {
      const user = body.messages.find((m) => m.role === 'user').content;
      if (user.includes('"index": 2') && !user.includes('"index": 1')) {
        seenRetry = user;
        return { finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ answers: [{ index: 2, answer: 'C', reasoning: 'x=7', confidence: 1 }] }) } };
      }
      return { finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ answers: [{ index: 1, answer: 'B', reasoning: '2α', confidence: 0.9 }] }) } };
    });
    const llm = new LLM(baseCfg(srv.base));
    const solved = await llm.solveQuestions(QS.map((q) => ({ ...q, multi: false })));
    assert.strictEqual(srv.calls(), 2, '应补问一次');
    assert.ok(seenRetry && /x\s*\+\s*3\s*=\s*10/.test(seenRetry), '补问内容应包含漏答的第 2 题');
    assert.ok(seenRetry && !/2α/.test(seenRetry), '补问不应重复已答对的第 1 题');
    assert.deepStrictEqual(solved.map((q) => q.answer), ['B', 'C']);
    ok('模型漏答某题 → 只对漏的题补问一次并合并答案');
    srv.server.close();
  }

  // 5) 补问后仍没有答案 → answer 留空，绝不默认 A
  {
    const srv = await makeServer(() => ({
      finish_reason: 'stop',
      message: { role: 'assistant', content: JSON.stringify({ answers: [] }) },
    }));
    const llm = new LLM(baseCfg(srv.base));
    const solved = await llm.solveQuestions(QS.map((q) => ({ ...q, multi: false })));
    assert.deepStrictEqual(solved.map((q) => q.answer), ['', ''], '无答案不能兜底成 A');
    assert.ok(solved.every((q) => q.confidence === 0), '无答案置信度应为 0');
    assert.ok(solved.every((q) => /未返回有效答案/.test(q.reasoning)));
    ok('补问后仍无答案 → answer 留空、confidence 0（不再静默选 A）');
    srv.server.close();
  }

  // 6) 点选层（真实 DOM）：空答案 → how='no-answer'，不会点 A
  {
    const cfg = { ...baseCfg('http://127.0.0.1:1/v1'), apiKey: 'mock', headless: true, browserChannel: 'chrome', userDataDir: '' };
    const handle = await launchBrowser(cfg);
    try {
      const page = handle.context.pages()[0] || (await handle.context.newPage());
      await page.setContent(
        '<div class="q"><div>1. 题</div>' +
          '<label><input type="radio" name="q1" value="A">A. 甲</label>' +
          '<label><input type="radio" name="q1" value="B">B. 乙</label></div>',
        { waitUntil: 'domcontentloaded' }
      );
      await ensureActions(page);
      const res = await page.evaluate(() => globalThis.__quizActions.clickInPage([{ index: 1, answer: '' }]));
      assert.strictEqual(res[0].how, 'no-answer', JSON.stringify(res[0]));
      assert.strictEqual(res[0].clicked, false);
      const checked = await page.evaluate(() => document.querySelectorAll('input:checked').length);
      assert.strictEqual(checked, 0, '空答案不应点任何选项');
      ok('空答案点选 → how=no-answer，绝不默认点 A');
    } finally {
      await closeBrowser(handle);
    }
  }

  // 7) 提示词含线性代数检查清单
  {
    let sysText = '';
    const srv = await makeServer((body) => {
      sysText = body.messages.find((m) => m.role === 'system').content;
      return { finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ answers: [{ index: 1, answer: 'B' }] }) } };
    });
    const llm = new LLM(baseCfg(srv.base));
    await llm.solveQuestions(QS.slice(0, 1).map((q) => ({ ...q, multi: false })));
    assert.ok(/线性代数/.test(sysText), '应含线性代数提示');
    assert.ok(/Ax\s*=\s*β|列向量组/.test(sysText), '应含 Ax=β 判据');
    assert.ok(/代回原式|验证/.test(sysText), '应要求回代验证');
    ok('解题提示词包含线性代数检查清单');
    srv.server.close();
  }

  // 8) 真实问题形态复现：14 题一次发 → 旧代码会 14 个 A；现在得到正常答案
  {
    const srv = await makeServer(() => ({
      finish_reason: 'stop',
      message: {
        role: 'assistant',
        content: JSON.stringify({
          answers: Array.from({ length: 14 }, (_, i) => ({ index: i + 1, answer: i % 2 ? 'B' : 'C', reasoning: 'r', confidence: 0.8 })),
        }),
      },
    }));
    const llm = new LLM(baseCfg(srv.base));
    const qs14 = Array.from({ length: 14 }, (_, i) => ({ index: i + 1, stem: `题 ${i + 1}`, multi: false, options: [{ label: 'A', text: 'a' }, { label: 'B', text: 'b' }, { label: 'C', text: 'c' }] }));
    const solved = await llm.solveQuestions(qs14);
    assert.strictEqual(solved.filter((q) => q.answer === 'A').length, 0, '不应出现默认 A');
    assert.strictEqual(solved.length, 14);
    ok('14 题整批求解不再退化为全 A');
    srv.server.close();
  }

  console.log(`\n截断/兜底回归测试全部通过：${passed} 项\n`);
  process.exit(0);
})().catch((e) => {
  console.error('\n✗ 截断回归测试失败：', e.stack || e);
  process.exit(1);
});
