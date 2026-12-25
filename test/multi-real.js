'use strict';
/**
 * 用真实模型跑多选页：CLI 网址模式（headless）+ 校验 DOM 选中状态。
 * 需要 config.json 里有可用密钥；没有就跳过。
 */
const path = require('path');
const { pathToFileURL } = require('url');
const { loadConfig } = require('../src/config');
const { LLM } = require('../src/llm');
const { run } = require('../src/pipeline');

(async () => {
  const cfg = loadConfig();
  const llm = new LLM(cfg);
  if (!llm.enabled || llm.isMock) {
    console.log('跳过：未配置真实模型密钥');
    return;
  }
  const url = pathToFileURL(path.join(__dirname, 'fixture-multi.html')).href;
  const r = await run({
    url,
    cfg,
    llm,
    overrides: { autoClick: true, headless: true },
    onEvent: (e) => { if (e.stage === 'warn') console.log('  ⚠', e.message); },
  });
  console.log('ok:', r.ok, '题数:', r.questions.length, '用时:', (r.elapsedMs / 1000).toFixed(1) + 's');
  r.questions.forEach((q) => console.log(`  ${q.index}. ${q.multi ? '[多选]' : '[单选]'} 答案 ${q.answer} · ${q.answerText}`));
  console.log('点选:', r.clicked.map((c) => `${c.index}:${c.labels.join('') || '-'}(${c.how})`).join(' '));
  if (r.error) console.log('error:', r.error);
  if (r.warnings.length) console.log('warnings:', r.warnings);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
