'use strict';
/**
 * 识别方式「只认截图」的端到端实测（真实模型）。
 *
 * 用的 fixture 是 fixture-canvas-decoy.html：
 *   - 真实题目只画在 canvas 上（DOM 里没有）
 *   - DOM 里藏着一段干扰文本（display:none），内容是另外两道无关的题
 *
 * auto 模式会拿 DOM 文本去补全，于是把干扰题也当成本页题目（错的）；
 * image 模式只看截图，结果应该与 canvas 上画的一致（对的）。
 */
const path = require('path');
const { run } = require('../src/pipeline');
const { loadConfig } = require('../src/config');
const { LLM } = require('../src/llm');

const fixture = 'file:///' + path.join(__dirname, 'fixture-canvas-decoy.html').replace(/\\/g, '/');

(async () => {
  const cfg = loadConfig();
  if (!cfg.apiKey || cfg.apiKey === 'mock') {
    console.log('跳过：未配置真实密钥');
    process.exit(0);
  }
  const llm = new LLM(cfg);

  for (const mode of ['image', 'auto']) {
    const t0 = Date.now();
    const result = await run({
      url: fixture,
      cfg,
      llm,
      overrides: {
        recognizeMode: mode,
        autoClick: false,
        headless: true,
        clickMode: 'dom',
      },
      onEvent: () => {},
    });
    console.log(`\n=== recognizeMode=${mode} ===`);
    console.log(`ok=${result.ok} 题数=${result.questions.length} 用时=${((Date.now() - t0) / 1000).toFixed(1)}s`);
    for (const q of result.questions) {
      console.log(`  ${q.index}. ${String(q.stem).slice(0, 60)} -> ${q.answer} (${q.answerText})`);
    }
    if (result.warnings.length) console.log('  warnings: ' + result.warnings.join(' | '));
  }
})().catch((e) => {
  console.error('异常：' + e.message);
  process.exit(1);
});
