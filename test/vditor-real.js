'use strict';
const { launchBrowser, closeBrowser } = require('../src/browser');
(async () => {
  const h = await launchBrowser({
    baseURL: 'x', apiKey: 'mock', model: 'mock', visionModel: '',
    headless: true, browserChannel: 'msedge', userDataDir: '',
    autoClick: true, autoSubmit: false, waitAfterLoadMs: 200,
    maxScreenshotHeight: 6000, port: 0,
  });
  const p = h.context.pages()[0] || (await h.context.newPage());
  await p.setContent(`<!doctype html><html><head>
<link rel="stylesheet" href="https://unpkg.com/vditor@3.11.1/dist/index.css">
<script src="https://unpkg.com/vditor@3.11.1/dist/index.min.js"></script>
</head><body><div id="vditor"></div></body></html>`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(3000);
  const r = await p.evaluate(() => {
    if (typeof window.Vditor !== 'function') return { error: 'Vditor not loaded', has: typeof window.Vditor };
    return new Promise((resolve) => {
      let vd;
      vd = new window.Vditor('vditor', {
        mode: 'wysiwyg', height: 300, cache: { enable: false },
        after: () => {
          // 编辑器就绪后执行 execCommand 填充
          setTimeout(() => {
            const el = document.querySelector('.vditor-wysiwyg [contenteditable]') || document.querySelector('.vditor-wysiwyg');
            if (!el) { resolve({ error: 'no contenteditable' }); return; }
            const info = { tag: el.tagName, cls: el.className, isCE: el.isContentEditable };
            el.focus();
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(el);
            sel.removeAllRanges();
            sel.addRange(range);
            const lines = ['特征方程 r²+1=0', '通解 y = C₁cos x'];
            let ok = true;
            for (let i = 0; i < lines.length; i++) {
              if (i > 0) { try { document.execCommand('insertParagraph', false); } catch (e) { ok = false; } }
              try { document.execCommand('insertText', false, lines[i]); } catch (e) { ok = false; } }
            setTimeout(() => {
              resolve({ ...info, ok, markdown: vd.getValue(), ceText: el.textContent, ceHtml: el.innerHTML });
            }, 800);
          }, 500);
        },
      });
    });
  });
  console.log(JSON.stringify(r, null, 2));
  await closeBrowser(h);
})().catch((e) => { console.error(e.message); process.exit(1); });
