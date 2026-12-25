'use strict';
/**
 * 好课平台「简答题/大题」Vditor 富文本编辑器填写复现测试。
 * 结构：.quiz-simple-answer-input > #fill-in-question-content<uuid>.zt-veditor.vditor
 *        > .vditor-content > .vditor-wysiwyg(显示) > pre.vditor-reset[contenteditable=true]
 *        + .vditor-sv(display:none) pre + .vditor-ir(display:none) pre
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

const VDI_HTML = `
<div data-v-7ab3ec55="" questiondata="[object Object]">
  <div class="quiz-simple-answer" questiondata="[object Object]" ischildend="true">
    <div class="quiz-simple-answer-input">
      <div class="quiz-simple-answer-label">作答</div>
      <div id="fill-in-question-contentbe32f72c-d6ab-4f3e-9b96-8ae2d6ded9bd" class="zt-veditor vditor" style="height: auto; min-height: 200px; width: 100%;">
        <div class="vditor-toolbar"><span class="vditor-counter">0/10000</span></div>
        <div class="vditor-content">
          <div class="vditor-wysiwyg" style="display: block;">
            <pre class="vditor-reset" placeholder="请输入" contenteditable="true" spellcheck="false" style="padding: 10px 275px;"></pre>
          </div>
          <pre class="vditor-sv vditor-reset" contenteditable="true" style="display: none;"></pre>
          <div class="vditor-ir" style="display: none;">
            <pre class="vditor-reset" contenteditable="true"></pre>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>`;

(async () => {
  const handle = await launchBrowser(cfg());
  try {
    const page = handle.context.pages()[0] || (await handle.context.newPage());
    await page.setContent('<div class="question_text">（10分）求微分方程 y\'\'+y=0 的通解。</div>' + VDI_HTML, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(200);
    await ensureActions(page);

    const solution = '特征方程 r²+1=0，r=±i\n通解 y = C₁cos x + C₂sin x';
    const res = await page.evaluate(
      (list) => globalThis.__quizActions.clickInPage(list),
      [{ index: 1, type: 'essay', answer: solution, answerText: solution, options: [] }]
    );

    const visiblePre = await page.evaluate(() => {
      const p = document.querySelector('.vditor-wysiwyg pre[contenteditable]');
      return p ? p.innerHTML : null;
    });
    const hiddenSv = await page.evaluate(() => {
      const p = document.querySelector('.vditor-sv');
      return p ? p.innerHTML : null;
    });

    console.log('  result =', JSON.stringify(res));
    console.log('  visiblePre.innerHTML =', JSON.stringify(visiblePre));

    check('essay 结果 how=essay-filled', res[0].how === 'essay-filled', JSON.stringify(res[0]));
    check('可见 pre 被填入解题过程', visiblePre && visiblePre.includes('C₁cos x') && visiblePre.includes('<br>'), JSON.stringify(visiblePre));
    check('隐藏 .vditor-sv 未被改动', !hiddenSv || hiddenSv === '', JSON.stringify(hiddenSv));
  } finally {
    await closeBrowser(handle);
  }
  console.log(`\nVditor 大题填写测试：${passed} 通过，0 失败\n`);
})().catch((e) => {
  console.error('\n✗ 测试失败：', e.message);
  process.exit(1);
});
