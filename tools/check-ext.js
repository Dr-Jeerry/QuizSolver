'use strict';
/**
 * 检查浏览器里装的扩展是不是最新的。
 *
 * 为什么需要它：扩展是「加载解压缩的扩展」装的，改了磁盘上的文件**不会**自动生效，
 * 必须去扩展页点「重新加载」。忘了点就会一直跑几天前的旧代码，
 * 现象是「功能明明写了却没反应」——极难排查。
 *
 * 用法：
 *   node tools/check-ext.js            # 检查所有能找到的浏览器
 *   node tools/check-ext.js --edge     # 只看 Edge
 *
 * 重要：注册信息来自 `Secure Preferences` 文件，**浏览器运行期间不会刷新**。
 * 所以浏览器开着时读到的可能是几小时前的旧快照，会误报「旧版本」。
 * 真正的版本以扩展弹窗底部那行 `vX.Y.Z` 为准（它读的是当前加载的 manifest）。
 * 本工具在检测到浏览器正在运行时会把结论降级为「无法确定」。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

const EXT_DIR = path.resolve(__dirname, '..', 'extension');

const BROWSERS = [
  {
    name: 'Edge',
    key: 'edge',
    exe: 'msedge.exe',
    prefs: path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data'),
  },
  {
    name: 'Chrome',
    key: 'chrome',
    exe: 'chrome.exe',
    prefs: path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'User Data'),
  },
];

/** 浏览器是否正在运行（运行中时 Preferences 文件是旧快照） */
function isRunning(exe) {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq ' + exe + '" /NH', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return out.toLowerCase().includes(exe.toLowerCase());
  } catch (_) {
    return false;
  }
}

/** 未打包扩展的 ID = 路径转 UTF-16LE 的 SHA-256 前 32 位，每个 nibble 映射 a-p */
function unpackedId(dir) {
  const crypto = require('crypto');
  const buf = Buffer.from(path.resolve(dir), 'utf16le');
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
  return hash.replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
}

function readJson(p) {
  try {
    // Secure Preferences 带 BOM 时 JSON.parse 会失败，先去掉
    return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    return null;
  }
}

/** 从某个浏览器 profile 目录里找出指向我们扩展的注册信息 */
function findInProfile(profileDir) {
  const out = [];
  for (const fname of ['Secure Preferences', 'Preferences']) {
    const j = readJson(path.join(profileDir, fname));
    const settings = j && j.extensions && j.extensions.settings;
    if (!settings) continue;
    for (const [id, v] of Object.entries(settings)) {
      if (!v || !v.path) continue;
      const p = String(v.path).toLowerCase();
      if (!p.includes('quiz-solver')) continue;
      out.push({
        id,
        path: v.path,
        file: fname,
        state: v.state,
        // 注意：manifest / service_worker_registration_info.version 都是**陈旧缓存**，
        // 重新加载扩展后不会更新（实测 Edge 重启后仍显示旧的 1.1.0）。
        // 判断版本只能看 active_permissions —— 它会跟着新 manifest 的 permissions 变。
        manifestVersion: (v.manifest && v.manifest.version) || '',
        swVersion: (v.service_worker_registration_info && v.service_worker_registration_info.version) || '',
        api: (v.active_permissions && v.active_permissions.api) || [],
        grantedApi: (v.granted_permissions && v.granted_permissions.api) || [],
        commands: Object.keys(v.commands || {}),
        location: v.location,
      });
    }
  }
  return out;
}

function main() {
  const only = process.argv.includes('--edge') ? 'edge' : process.argv.includes('--chrome') ? 'chrome' : '';
  const local = readJson(path.join(EXT_DIR, 'manifest.json')) || {};
  const localVer = local.version || '?';
  const localId = unpackedId(EXT_DIR);

  console.log('本地扩展目录 : ' + EXT_DIR);
  console.log('本地版本     : v' + localVer);
  console.log('预期扩展 ID  : ' + localId);
  console.log('权限         : ' + (local.permissions || []).join(', '));
  console.log('');

  let found = 0;
  let stale = 0;
  let unknown = 0;

  for (const b of BROWSERS) {
    if (only && b.key !== only) continue;
    if (!fs.existsSync(b.prefs)) {
      console.log(b.name + '：没有找到用户数据目录（' + b.prefs + '），跳过');
      continue;
    }

    const running = isRunning(b.exe);

    let profiles = [];
    try {
      profiles = fs
        .readdirSync(b.prefs, { withFileTypes: true })
        .filter((d) => d.isDirectory() && (d.name === 'Default' || /^Profile \d+$/.test(d.name)))
        .map((d) => path.join(b.prefs, d.name));
    } catch (_) {
      continue;
    }

    for (const dir of profiles) {
      const hits = findInProfile(dir);
      for (const h of hits) {
        found++;
        // 版本只能靠「权限 + 命令」的差异推断：
        //  - `service_worker_registration_info.version` 与 `manifest.version` 都是陈旧缓存，
        //    重新加载后不会更新（实测 Edge 重启仍显示 1.1.0）；
        //  - `active_permissions` 会跟着加载的那份 manifest 变，但只覆盖 permissions 字段；
        //  - `commands` 反映 manifest 的 commands 字段，是区分 1.4.0 前后的唯一信号。
        // 所以两者都要比：少一个权限或少一个命令，就说明浏览器跑的是旧代码。
        const need = (local.permissions || []).filter((p) => !h.api.includes(p));
        const needCmd = Object.keys(local.commands || {}).filter((c) => !h.commands.includes(c));
        const fresh = need.length === 0 && needCmd.length === 0;
        const hasDebugger = h.api.includes('debugger');

        console.log(b.name + ' / ' + path.basename(dir));
        console.log('  扩展 ID   : ' + h.id + (h.id === localId ? '（与本地一致）' : '（与本地不一致！）'));
        console.log('  已授权    : ' + (h.api.length ? h.api.join(', ') : '（无）'));
        console.log('  已注册命令: ' + (h.commands.length ? h.commands.join(', ') : '（无）'));
        if (fresh) {
          console.log('  状态      : ✓ 已是最新（权限与命令都和本地一致）');
        } else if (running) {
          // 浏览器开着时读到的是旧快照，不能据此断定装的是旧代码
          const missing = [];
          if (need.length) missing.push('权限 ' + need.join(', '));
          if (needCmd.length) missing.push('命令 ' + needCmd.join(', '));
          console.log('  状态      : ? 无法确定（' + b.name + ' 正在运行，快照缺少 ' + missing.join('；') + '）');
          console.log('              → 打开扩展弹窗看底部版本号；若变黄提示「磁盘上已是 vX」才需重新加载');
          unknown++;
        } else {
          const missing = [];
          if (need.length) missing.push('权限 ' + need.join(', '));
          if (needCmd.length) missing.push('命令 ' + needCmd.join(', '));
          console.log('  状态      : ✗ 旧版本（缺少 ' + missing.join('；') + '）');
        }
        console.log('  调试权限  : ' + (hasDebugger ? '有（真实鼠标可用）' : '没有（真实鼠标不可用）'));
        if (h.swVersion) {
          console.log('  缓存版本  : v' + h.swVersion + '（陈旧缓存，重新加载后不会更新，仅供参考）');
        }
        if (!fresh && !running) {
          stale++;
          console.log('  → 需要到浏览器扩展页点「重新加载」');
        }
        console.log('');
      }
    }
  }

  if (!found) {
    console.log('没有在任何浏览器里找到这个扩展。');
    console.log('安装方法：打开 edge://extensions（或 chrome://extensions）→ 开启「开发人员模式」');
    console.log('→「加载解压缩的扩展」→ 选择上面的本地扩展目录。');
    process.exitCode = 2;
    return;
  }

  if (stale) {
    console.log('有 ' + stale + ' 处装的是旧版本。去对应浏览器的扩展页点「重新加载」即可。');
    process.exitCode = 1;
  } else if (unknown) {
    console.log('有 ' + unknown + ' 处因浏览器正在运行而无法判定。');
    console.log('要看准确结果：先完全退出该浏览器，再运行本命令。');
    console.log('或者直接看扩展弹窗底部的版本号 —— 那是当前真正加载的版本。');
  } else {
    console.log('全部都是最新版本。');
  }
}
main();
