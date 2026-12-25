#!/usr/bin/env node
'use strict';
/**
 * 一键启动「可被本工具读取」的浏览器。
 *
 * 为什么需要它：Chromium 从 136 版起，禁止用默认用户目录开启远程调试端口
 * （--remote-debugging-port 会被忽略，端口根本不监听）。所以要复用登录态，
 * 必须指定一个独立的 user-data-dir。
 *
 * 这个脚本会：
 *   1. 用独立配置目录启动 Chrome/Edge，并打开调试端口
 *   2. 自动打开你指定的网址（默认是上次用的，或空白页）
 *   3. 保持后台运行，之后在网页界面点「刷新标签页」即可看到它们
 *
 * 用法：
 *   node open-browser.js                      # 用默认配置打开
 *   node open-browser.js https://xxx/quiz     # 顺便打开题目页
 *   node open-browser.js --channel msedge     # 用 Edge
 *   node open-browser.js --headful            # 显示窗口（默认就是显示）
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { loadConfig } = require('./src/config');

const CHANNELS = {
  chrome: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
  msedge: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
};

function findExe(channel) {
  const list = CHANNELS[channel] || CHANNELS.chrome;
  for (const p of list) if (fs.existsSync(p)) return p;
  return '';
}

function parseArgs(argv) {
  const out = { channel: '', url: '', port: 0, profile: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--channel') out.channel = argv[++i];
    else if (a === '--port') out.port = Number(argv[++i]) || 0;
    else if (a === '--profile') out.profile = argv[++i];
    else if (a === '--headful') out.headful = true;
    else if (!a.startsWith('--')) out.url = a;
  }
  return out;
}

/** 每个浏览器默认用自己的端口，避免两个浏览器抢同一个端口 */
const DEFAULT_PORT = { chrome: 9222, msedge: 9223 };

function normalizeChannel(ch) {
  const s = String(ch || '').toLowerCase();
  if (s === 'edge' || s === 'msedge') return 'msedge';
  if (s === 'chrome' || s === 'chromium') return 'chrome';
  return s || 'chrome';
}

async function portAlive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch (_) {
    return false;
  }
}

/**
 * 找出「已经用这个配置目录在跑」的浏览器进程。
 *
 * 这是启动失败最常见的原因：同款浏览器 + 同一个 --user-data-dir 时，
 * 新进程会把命令行转交给已有实例然后自己退出，调试端口永远不监听。
 * 光说「请先退出浏览器」没用——用户不知道该退哪个，所以把 PID 和进程名报出来。
 */
function findHolders(profile) {
  const { execFileSync } = require('child_process');
  const ps = [
    '-NoProfile',
    '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' OR Name='msedge.exe'\" | " +
      "Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress",
  ];
  let out = '';
  try {
    out = execFileSync('powershell', ps, { encoding: 'utf8', timeout: 15000 });
  } catch (_) {
    return [];
  }
  let list = [];
  try {
    const parsed = JSON.parse(out.trim() || '[]');
    list = Array.isArray(parsed) ? parsed : [parsed];
  } catch (_) {
    return [];
  }
  const needle = String(profile).toLowerCase();
  return list
    .filter((p) => p && p.CommandLine && String(p.CommandLine).toLowerCase().includes(needle))
    .map((p) => ({ pid: p.ProcessId, name: p.Name }));
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();

  const channel = normalizeChannel(args.channel || cfg.browserChannel || 'chrome');
  const exe = findExe(channel);
  if (!exe) {
    console.error(`找不到 ${channel}，请用 --channel chrome 或 --channel msedge 指定。`);
    process.exit(1);
  }

  // 端口优先级：命令行 > 该浏览器的默认端口。
  // 不要从 cfg.attachURL 里取：那里是给「附加模式」用的默认值（9222），
  // 若拿它当 Edge 的端口，就会和 Chrome 抢同一个端口。
  const port = args.port || DEFAULT_PORT[channel] || 9222;

  if (await portAlive(port)) {
    console.log(`\n  调试端口 ${port} 已经在监听，浏览器已就绪，直接去网页界面点「刷新标签页」即可。\n`);
    process.exit(0);
  }

  // 独立配置目录：这是能开调试端口的前提。
  //
  // 必须按 channel 分开：Chrome 和 Edge 若共用同一个 --user-data-dir，
  // 第二个启动的会「复用已有实例」直接退出，调试端口根本不监听。
  // （实测：先开 chrome --user-data-dir=~/.quiz-solver-profile，
  //   再开 msedge --user-data-dir=同一个目录 --remote-debugging-port=9223 → 12 秒后仍无端口。）
  //
  // 注意不要直接用 cfg.userDataDir：那个配置是给「用 Playwright 自己启动浏览器」
  // 准备的（src/browser.js 的 launchPersistentContext），共用它会又踩回上面那个坑。
  const profile = args.profile || path.join(os.homedir(), `.quiz-solver-profile-${channel}`);
  fs.mkdirSync(profile, { recursive: true });

  const holders = findHolders(profile);
  if (holders.length) {
    console.error(`\n  这个配置目录已经有 ${channel} 在用了，调试端口不会起来。\n`);
    console.error(`  配置目录：${profile}`);
    for (const h of holders.slice(0, 6)) console.error(`    PID ${h.pid}  ${h.name}`);
    console.error('\n  处理办法（任选其一）：');
    console.error('    1) 关掉上面这些进程后重跑本命令；');
    console.error('    2) 直接在那个已经开着的窗口里用（它没有调试端口，用不了附加模式）；');
    console.error('    3) 换一个目录：node open-browser.js --profile "C:\\some\\other\\dir"\n');
    process.exit(1);
  }

  const browserArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
  ];
  if (args.url) browserArgs.push(args.url);

  console.log(`\n  启动 ${channel}：${exe}`);
  console.log(`  调试端口：http://127.0.0.1:${port}`);
  console.log(`  配置目录：${profile}`);
  console.log(`\n  提示：这个配置目录是独立的，第一次需要重新登录站点；`);
  console.log(`       登录一次之后，下次直接运行本命令即可复用登录态。\n`);

  const child = spawn(exe, browserArgs, { detached: true, stdio: 'ignore' });
  child.unref();

  // 等端口起来
  for (let i = 0; i < 40; i++) {
    if (await portAlive(port)) {
      console.log(`  就绪。现在去 http://127.0.0.1:${cfg.port} 点「刷新标签页」。\n`);
      process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  console.error('  端口未在 12 秒内就绪。最常见的原因是「复用已有实例」：');
  const now = findHolders(profile);
  if (now.length) {
    console.error(`  这个配置目录已经被下面这些进程占着：`);
    for (const h of now.slice(0, 6)) console.error(`    PID ${h.pid}  ${h.name}`);
  } else {
    console.error('  这个配置目录已经有一个同款浏览器在跑，新启动的会把命令行交给它然后自己退出，');
  }
  console.error('  调试端口自然不监听。请先完全退出那个浏览器，或换一个 --profile 目录。');
  process.exit(1);
})();
