'use strict';
// Anthropic 接口格式验证：不真正联网，用 mock fetch 捕获请求，核对 URL / header / body 结构。
const { LLM } = require('../src/llm');

async function main() {
  const requests = [];
  const mk = (resp) => async (url, opts) => {
    requests.push({ url, opts });
    return { ok: true, status: 200, text: async () => JSON.stringify(resp) };
  };

  // 1) 纯文本：验证 system 分离、max_tokens 必填、x-api-key / anthropic-version 头、URL
  let llm = new LLM(
    { baseURL: 'https://api.anthropic.com', apiKey: 'sk-ant-api03-test', model: 'claude-3-5-sonnet', temperature: 0.2, maxTokens: 6000, timeoutMs: 5000 },
    { fetchImpl: mk({ content: [{ type: 'text', text: '{"answer":"B"}' }], stop_reason: 'end_turn' }) }
  );
  await llm.chat([{ role: 'system', content: '你是助手' }, { role: 'user', content: '你好' }], { json: false });
  const r1 = requests[0];
  console.log('PASS URL        ', r1.url === 'https://api.anthropic.com/v1/messages');
  console.log('PASS auth header', r1.opts.headers['x-api-key'] === 'sk-ant-api03-test');
  console.log('PASS version    ', r1.opts.headers['anthropic-version'] === '2023-06-01');
  console.log('PASS no bearer  ', !r1.opts.headers.Authorization);
  const b1 = JSON.parse(r1.opts.body);
  console.log('PASS system 独立', b1.system === '你是助手');
  console.log('PASS 无 system role', b1.messages.every((m) => m.role !== 'system'));
  console.log('PASS max_tokens', b1.max_tokens === 6000);
  console.log('PASS 无 response_format', b1.response_format === undefined);

  // 2) 图片：验证 image_url → Anthropic image source 转换
  llm = new LLM(
    { baseURL: 'https://api.anthropic.com/v1', apiKey: 'sk-ant-api03-test', model: 'claude-3-5-sonnet', temperature: 0, maxTokens: 6000, timeoutMs: 5000 },
    { fetchImpl: mk({ content: [{ type: 'text', text: '{"questions":[]}' }], stop_reason: 'end_turn' }) }
  );
  const img = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
  await llm.chat([{ role: 'user', content: [{ type: 'text', text: '看这张图' }, img] }], { json: true });
  const r2 = requests[1];
  console.log('PASS /v1 去重   ', r2.url === 'https://api.anthropic.com/v1/messages');
  const b2 = JSON.parse(r2.opts.body);
  const imgPart = b2.messages[0].content[1];
  console.log('PASS 图片转换   ', imgPart.type === 'image' && imgPart.source.type === 'base64' && imgPart.source.data === 'AAAA' && imgPart.source.media_type === 'image/png');

  // 3) 截断重试：stop_reason=max_tokens 且输出不可用 → 自动翻倍 max_tokens 重试
  let calls = 0;
  llm = new LLM(
    { baseURL: 'https://api.anthropic.com', apiKey: 'sk-ant-api03-test', model: 'claude-3-5-sonnet', temperature: 0, maxTokens: 1000, timeoutMs: 5000 },
    { fetchImpl: async (url, opts) => {
        calls++;
        const body = JSON.parse(opts.body);
        const truncated = calls === 1;
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify({
            content: truncated ? [] : [{ type: 'text', text: '{"answer":"B"}' }],
            stop_reason: truncated ? 'max_tokens' : 'end_turn',
          }),
        };
      } }
  );
  const out = await llm.chat([{ role: 'user', content: '题' }], { json: true });
  console.log('PASS 截断重试   ', calls === 2 && out === '{"answer":"B"}');
}

main().then(() => console.log('anthropic 接口格式测试完成')).catch((e) => { console.error('FAIL', e); process.exit(1); });
