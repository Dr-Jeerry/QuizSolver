#!/usr/bin/env node
'use strict';
/**
 * 命令行用法：
 *   node cli.js --url "https://example.com/quiz"
 *   node cli.js --img a.png b.jpg
 *   node cli.js --url ... --show --no-click       # 显示浏览器、不自动点选
 *   node cli.js --url ... --json                  # 只输出 JSON（便于二次处理）
 */
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('./src/config');
const { LLM } = require('./src/llm');
const { run } = require('./src/pipeline');

function parseArgs(argv) {
  const out = { images: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--url': out.url = next(); break;
      case '--attach': out.attach = next(); break;
      case '--match': out.pageMatch = next(); break;
      case '--img': case '--image':
        while (argv[i + 1] && !argv[i + 1].startsWith('--')) out.images.push(argv[++i]);
        break;
      case '--show': out.headless = false; break;
      case '--no-click': out.autoClick = false; break;
      case '--submit': out.autoSubmit = true; break;
      case '--loop': out.autoAdvance = true; break;
      case '--max-pages': out.maxPages = Number(next()); break;
      case '--page-delay': out.pageDelayMs = Number(next()); break;
      case '--diagnose': out.diagnose = true; break;
      case '--visual': out.clickMode = 'visual'; break;
      case '--dom': out.clickMode = 'dom'; break;
  case '--image-only': out.recognizeMode = 'image'; break;
      case '--watch': out.watch = true; break;
      case '--watch-once': out.watchOnce = true; break;
      case '--watch-interval': out.watchInterval = Number(next()); break;
      case '--json': out.json = true; break;
      case '-h': case '--help': out.help = true; break;
      default:
        if (!a.startsWith('--') && !out.url) out.url = a;
    }
  }
  return out;
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp' };

/** 监测模式：识别出新的一页就打印一次 */
function printQuestions(questions) {
  if (!questions || !questions.length) return;
  console.log('\n' + '='.repeat(56));
  console.log(`识别到 ${questions.length} 道题（${new Date().toLocaleTimeString('zh-CN', { hour12: false })}）`);
  questions.forEach((q, i) => {
    const conf = Math.round((q.confidence || 0) * 100);
    console.log(`\n第 ${i + 1} 题  →  答案 ${q.answer}${q.answerText ? '  (' + q.answerText + ')' : ''}${q.multi ? '  [多选]' : ''}   [置信度 ${conf}%]`);
    console.log(q.stem);
    const picked = String(q.answer || '').toUpperCase();
    q.options.forEach((o) => console.log(`   ${picked.includes(o.label) ? '✓' : ' '} ${o.label}. ${o.text}`));
    if (q.reasoning) console.log('   解析：' + q.reasoning);
  });
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.url && !args.attach && !args.images.length)) {
    console.log(`用法:
  node cli.js --url <网址> [--show] [--no-click] [--loop] [--submit] [--json]
  node cli.js --attach <调试端口地址> [--match <网址片段>] [--loop] [--no-click] [--json]
  node cli.js --img <图片1> [图片2 ...] [--json]

选项:
  --attach     附加到已开调试端口的浏览器，如 http://127.0.0.1:9222
  --match      附加模式下挑选哪个标签页（网址里包含该片段）
  --loop       逐题作答：做完当前页自动点「下一题」，直到最后一题
  --max-pages  逐题模式最多翻多少页（默认 60，防止死循环）
  --page-delay 每次翻页后等待毫秒数（默认 1200，慢站点可调大）
  --show       显示浏览器窗口（默认为无头）
  --no-click   只给答案，不自动点选
  --submit     点选后自动提交（逐题模式下表示最后一页点提交）
  --diagnose   只诊断页面：列出能点的「下一题/提交」按钮、canvas、iframe，不识别不点击
  --visual     视觉模式：截图后让模型标出每个选项的坐标，按坐标点击（MAA 式，不读 DOM）
  --dom        强制用 DOM 模式（默认），按页面结构点选
  --image-only 识别只认截图（等同图片模式）：不再用网页文本补全，适合 Canvas / iframe 站点
  --watch      监测模式：只看答案，绝不点击页面。你自己点选项、翻页，程序跟着变
  --watch-interval  监测刷新间隔毫秒数（默认 2500）
  --watch-once 监测只识别一次：识别出当前页题目后结束，不再等翻页
  --json       仅输出 JSON 结果`);
    process.exit(args.help ? 0 : 1);
  }

  const cfg = loadConfig();
  const overrides = {};
  if (args.headless === false) overrides.headless = false;
  if (args.autoClick === false) overrides.autoClick = false;
  if (args.autoSubmit === true) overrides.autoSubmit = true;
  if (args.autoAdvance === true) overrides.autoAdvance = true;
  if (Number.isFinite(args.maxPages) && args.maxPages > 0) overrides.maxPages = args.maxPages;
  if (Number.isFinite(args.pageDelayMs) && args.pageDelayMs > 0) overrides.pageDelayMs = args.pageDelayMs;
  if (args.clickMode) overrides.clickMode = args.clickMode;
  if (args.recognizeMode) overrides.recognizeMode = args.recognizeMode;
  if (args.watch) {
    overrides.autoClick = false;
    overrides.autoAdvance = false;
    if (Number.isFinite(args.watchInterval) && args.watchInterval > 0) overrides.watchIntervalMs = args.watchInterval;
    if (args.watchOnce) overrides.watchOnce = true;
  }

  // --diagnose：只看看页面结构，不识别不点击
  if (args.diagnose) {
    const { launchBrowser, attachBrowser, closeBrowser, diagnose, listPages } = require('./src/browser');
    let handle = null;
    try {
      handle = args.attach ? await attachBrowser(cfg, args.attach) : await launchBrowser(cfg);
      const pages = listPages(handle);
      let page = pages[0];
      if (args.pageMatch) {
        const hit = pages.find((p) => p.url().includes(args.pageMatch));
        if (hit) page = hit;
      }
      if (!page) page = await handle.context.newPage();
      if (args.url) {
        await page.goto(args.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForTimeout(cfg.waitAfterLoadMs || 1200);
      }
      const info = await diagnose(page);
      console.log(JSON.stringify(info, null, 2));
      if (!info.buttons.length) {
        console.log('\n没找到任何「下一题 / 提交」按钮。可能原因：');
        console.log('  · 按钮文字不在内置词表里（可编辑 extension/page-actions.js 的 NEXT_TEXT_RE）');
        console.log('  · 按钮在 iframe 里（上面的 iframes 字段）');
        console.log('  · 题目画在 canvas 上（上面的 canvases 字段）');
      }
    } finally {
      if (handle) await closeBrowser(handle);
    }
    return;
  }

  const images = args.images.map((f) => {
    const abs = path.resolve(f);
    const mime = MIME[path.extname(abs).toLowerCase()] || 'image/png';
    return { name: path.basename(abs), mime, base64: fs.readFileSync(abs).toString('base64') };
  });

  const llm = new LLM(cfg);
  const result = await run({
    url: args.url || '',
    attach: args.attach || '',
    pageMatch: args.pageMatch || '',
    images,
    watch: !!args.watch,
    cfg,
    llm,
    overrides,
    onEvent: (e) => {
      if (args.json) return;
      if (e.stage === 'watch' && e.questions) {
        // 监测模式：每识别出新的一页就打印出来，用户跟着看
        printQuestions(e.questions);
        return;
      }
      if (e.message && e.stage !== 'ping') process.stderr.write(`· ${e.message}\n`);
    },
  });

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!result.ok) {
    console.error('\n失败：' + result.error);
    process.exitCode = 1;
  } else if (result.pages && result.pages.length) {
    // 逐题模式：按页打印
    console.log('\n' + '='.repeat(56));
    result.pages.forEach((p) => {
      console.log(`\n—— 第 ${p.page} 题 ——`);
      p.questions.forEach((q) => {
        console.log(`答案 ${q.answer}${q.answerText ? '  (' + q.answerText + ')' : ''}${q.multi ? '  [多选]' : ''}   [置信度 ${Math.round((q.confidence || 0) * 100)}%]`);
        console.log(q.stem);
        q.options.forEach((o) => console.log(`   ${o.label === q.answer || String(q.answer).includes(o.label) ? '✓' : ' '} ${o.label}. ${o.text}`));
        if (q.reasoning) console.log('   解析：' + q.reasoning);
      });
      const hit = p.clicked.filter((c) => c.clicked).length;
      if (p.clicked.length) console.log(`   点选：${hit}/${p.clicked.length}`);
      if (p.advanced) {
        console.log(
          p.advanced.clicked
            ? `   翻页：点「${p.advanced.text}」`
            : `   翻页：停止（${p.advanced.reason}）`
        );
      }
    });
    const totalHit = result.clicked.filter((c) => c.clicked).length;
    console.log(`\n共 ${result.pages.length} 题 / ${result.questions.length} 道小题，点选 ${totalHit}/${result.clicked.length}`);
    if (result.submit?.clicked) console.log(`已点击「${result.submit.text}」提交`);
    if (result.warnings.length) console.log('提示：\n  - ' + result.warnings.join('\n  - '));
    console.log(`\n用时 ${(result.elapsedMs / 1000).toFixed(1)}s`);
  } else {
    console.log('\n' + '='.repeat(56));
    result.questions.forEach((q) => {
      console.log(`\n第 ${q.index} 题  →  答案 ${q.answer}${q.answerText ? '  (' + q.answerText + ')' : ''}   [置信度 ${Math.round((q.confidence || 0) * 100)}%]`);
      console.log(q.stem);
      q.options.forEach((o) => console.log(`   ${o.label === q.answer ? '✓' : ' '} ${o.label}. ${o.text}`));
      if (q.reasoning) console.log('   解析：' + q.reasoning);
    });
    if (result.clicked.length) {
      const n = result.clicked.filter((c) => c.clicked).length;
      console.log(`\n自动点选：${n}/${result.clicked.length}`);
    }
    if (result.warnings.length) console.log('提示：\n  - ' + result.warnings.join('\n  - '));
    console.log(`\n用时 ${(result.elapsedMs / 1000).toFixed(1)}s`);
  }
  process.exit(result.ok ? 0 : 1);
})().catch((e) => {
  console.error('出错：' + e.message);
  process.exit(1);
});
