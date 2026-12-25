'use strict';
/**
 * 协议层测试：起一个假的 OpenAI 兼容服务，验证
 *   - 请求路径 / 鉴权头 / 模型名
 *   - 图片是否按 data URL 放在 image_url 里
 *   - response_format 不被支持时的自动降级重试
 *   - 4xx 错误能转成可读错误
 */
const assert = require('assert');
const http = require('http');
const { LLM } = require('../src/llm');

const seen = [];

function makeFakeServer() {
  return http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ url: req.url, auth: req.headers.authorization, body });

      // 模拟“不支持 response_format”的服务
      if (body.response_format && body.model === 'no-json-model') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'response_format is not supported' } }));
      }
      if (body.model === 'boom') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'internal error' } }));
      }

      const isVision = JSON.stringify(body.messages).includes('image_url');
      const content = isVision
        ? JSON.stringify({ questions: [{ stem: '识图题干', options: [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }] }] })
        : JSON.stringify({ answers: [{ index: 1, answer: 'B', reasoning: '因为乙正确', confidence: 0.88 }] });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
    });
  });
}

(async () => {
  const server = makeFakeServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;

  const cfg = {
    baseURL: base,
    apiKey: 'sk-test',
    model: 'solver-x',
    visionModel: '',
    vision: { baseURL: base, apiKey: 'sk-vision', model: 'vision-y' },
    solver: { baseURL: base, apiKey: 'sk-solver', model: 'solver-z' },
    temperature: 0.1,
    maxTokens: 100,
    timeoutMs: 5000,
  };
  const llm = new LLM(cfg);
  let passed = 0;
  const ok = (n) => { passed++; console.log('  ✓ ' + n); };

  // 1) 视觉识别：走 vision provider（独立 baseURL/key/model），图片按 data URL 传
  const qs = await llm.extractQuestionsFromImage('QUJD', 'image/jpeg');
  const vreq = seen.at(-1);
  assert.strictEqual(vreq.url, '/v1/chat/completions');
  assert.strictEqual(vreq.auth, 'Bearer sk-vision');
  assert.strictEqual(vreq.body.model, 'vision-y');
  const imgPart = vreq.body.messages.at(-1).content.find((c) => c.type === 'image_url');
  assert.strictEqual(imgPart.image_url.url, 'data:image/jpeg;base64,QUJD');
  assert.strictEqual(qs.length, 1);
  assert.deepStrictEqual(qs[0].options.map((o) => o.label), ['A', 'B']);
  ok('视觉请求：独立 provider + data URL 图片 + 结果归一化');

  // 2) 解题：走 solver provider
  const solved = await llm.solveQuestions(qs);
  const sreq = seen.at(-1);
  assert.strictEqual(sreq.auth, 'Bearer sk-solver');
  assert.strictEqual(sreq.body.model, 'solver-z');
  assert.deepStrictEqual(sreq.body.response_format, { type: 'json_object' });
  assert.strictEqual(solved[0].answer, 'B');
  assert.strictEqual(solved[0].reasoning, '因为乙正确');
  assert.ok(Math.abs(solved[0].confidence - 0.88) < 1e-9);
  ok('解题请求：独立 provider + response_format + 答案解析');

  // 3) response_format 不被支持 → 自动去掉重试
  const before = seen.length;
  const out = await llm.chat([{ role: 'user', content: 'hi' }], { model: 'no-json-model' });
  assert.ok(seen.length === before + 2, '应重试一次');
  assert.strictEqual(seen.at(-1).body.response_format, undefined, '重试时不应带 response_format');
  assert.ok(typeof out === 'string');
  ok('response_format 不支持时自动降级重试');

  // 4) 服务端 500 → 可读错误
  await assert.rejects(
    () => llm.chat([{ role: 'user', content: 'hi' }], { model: 'boom' }),
    /模型返回 500/
  );
  ok('5xx 错误转成可读异常');

  // 5) 超时
  const slow = http.createServer(() => {});
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  const llm2 = new LLM({ ...cfg, baseURL: `http://127.0.0.1:${slow.address().port}/v1`, timeoutMs: 300, solver: null, vision: null });
  await assert.rejects(() => llm2.chat([{ role: 'user', content: 'hi' }]), /超时/);
  ok('请求超时抛出明确错误');
  slow.close();

  // 6) 模型返回带代码块 / 前后缀的 JSON 也能解析
  const noisy = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '好的，结果如下：\n```json\n{"answers":[{"index":1,"answer":"C","reasoning":"r","confidence":0.5}]}\n```\n以上。' } }],
      }));
    });
  });
  await new Promise((r) => noisy.listen(0, '127.0.0.1', r));
  const llm3 = new LLM({ ...cfg, baseURL: `http://127.0.0.1:${noisy.address().port}/v1`, solver: null, vision: null });
  const s3 = await llm3.solveQuestions([{ index: 1, stem: 's', options: [{ label: 'A', text: '1' }, { label: 'C', text: '3' }] }]);
  assert.strictEqual(s3[0].answer, 'C');
  ok('模型输出夹带解释/代码块时仍能解析');
  noisy.close();

  // 7) 429 / 并发限制 → 自动退避重试（慕课监测时模型服务常返回这个）
  let flaky = 0;
  const flakySrv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      flaky++;
      if (flaky === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: '并发限制，请稍后再试' } }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '重试成功' } }] }));
    });
  });
  await new Promise((r) => flakySrv.listen(0, '127.0.0.1', r));
  const llm4 = new LLM({ ...cfg, baseURL: `http://127.0.0.1:${flakySrv.address().port}/v1`, solver: null, vision: null });
  const out4 = await llm4.chat([{ role: 'user', content: 'hi' }]);
  assert.strictEqual(flaky, 2, '429 后应重试一次');
  assert.strictEqual(out4, '重试成功');
  ok('429 并发限制自动重试');
  flakySrv.close();

  // 8) 一直 429 → 三次后抛可读错误（不能无限重试）
  let always = 0;
  const limitSrv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      always++;
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '并发限制，请稍后再试' } }));
    });
  });
  await new Promise((r) => limitSrv.listen(0, '127.0.0.1', r));
  const llm5 = new LLM({ ...cfg, baseURL: `http://127.0.0.1:${limitSrv.address().port}/v1`, solver: null, vision: null });
  await assert.rejects(() => llm5.chat([{ role: 'user', content: 'hi' }]), /429|并发/);
  assert.strictEqual(always, 3, '最多重试 3 次');
  ok('持续 429 重试 3 次后报错');
  limitSrv.close();

  server.close();
  console.log(`\n协议层测试全部通过：${passed} 项\n`);
  process.exit(0);
})().catch((e) => {
  console.error('\n✗ 协议层测试失败：', e.stack || e);
  process.exit(1);
});
