'use strict';
/**
 * 自绘选项（无原生 radio/checkbox）点选测试：
 *   好课平台/知途把单选题选项做成纯 div（.quiz-select-item），点选靠 @click。
 *   验证 clickInPage 在找不到原生 radio/checkbox 时能收集这些「伪选项」并点中。
 */
const assert = require('assert');
const { launchBrowser, closeBrowser, ensureActions } = require('../src/browser');

let passed = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  passed++;
  console.log('  ✓ ' + name);
};

function cfg() {
  return {
    baseURL: 'http://127.0.0.1:1/v1', apiKey: 'mock', model: 'mock', visionModel: '',
    temperature: 0.2, maxTokens: 800, timeoutMs: 5000, headless: true,
    browserChannel: 'msedge', userDataDir: '', autoClick: true, autoSubmit: false,
    waitAfterLoadMs: 200, maxScreenshotHeight: 6000, port: 0,
  };
}

(async () => {
  const handle = await launchBrowser(cfg());
  try {
    const page = handle.context.pages()[0] || (await handle.context.newPage());

    await page.setContent(
      '<div class="quiz-select"><div class="quiz-select-list">'
      + '<div class="quiz-select-item-wrap"><div class="quiz-select-item" data-opt="A"><div class="select-wrap"><div class="select-az">A.</div><div class="md-wrap">北京</div></div></div></div>'
      + '<div class="quiz-select-item-wrap"><div class="quiz-select-item" data-opt="B"><div class="select-wrap"><div class="select-az">B.</div><div class="md-wrap">上海</div></div></div></div>'
      + '<div class="quiz-select-item-wrap"><div class="quiz-select-item" data-opt="C"><div class="select-wrap"><div class="select-az">C.</div><div class="md-wrap">广州</div></div></div></div>'
      + '<div class="quiz-select-item-wrap"><div class="quiz-select-item" data-opt="D"><div class="select-wrap"><div class="select-az">D.</div><div class="md-wrap">深圳</div></div></div></div>'
      + '</div></div>'
      + '<script>'
      + 'document.querySelectorAll(".quiz-select-item").forEach(function(el){'
      + '  el.addEventListener("click", function(){'
      + '    document.querySelectorAll(".quiz-select-item").forEach(function(x){x.classList.remove("selected")});'
      + '    el.classList.add("selected");'
      + '  });'
      + '});'
      + '<\/script>',
      { waitUntil: 'domcontentloaded' }
    );
    await page.waitForTimeout(200);
    await ensureActions(page);

    const res = await page.evaluate(
      (list) => globalThis.__quizActions.clickInPage(list),
      [{ index: 1, type: 'choice', multi: false, answer: 'B', answerText: '上海', options: [] }]
    );
    const sel = await page.evaluate(() => {
      const s = document.querySelector('.quiz-select-item.selected');
      return s ? s.getAttribute('data-opt') : null;
    });

    check('伪选项点选 how=label-prefix', res[0].how === 'label-prefix', JSON.stringify(res[0]));
    check('伪选项点中了 B', sel === 'B', String(sel));
    check('伪选项 clicked=true', res[0].clicked === true, JSON.stringify(res[0]));
  } finally {
    await closeBrowser(handle);
  }

  console.log(`\n自绘选项测试：${passed} 通过，0 失败\n`);
})().catch((e) => {
  console.error('\n✗ 测试失败：', e.message);
  process.exit(1);
});
