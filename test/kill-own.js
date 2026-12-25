'use strict';
/**
 * 只杀掉测试自己启动的浏览器进程。
 *
 * 以前各测试收尾用的是 `taskkill /F /IM msedge.exe`（或 chrome.exe）——一锅端，
 * 会把**用户正在用的浏览器**（开着考试页、登录态）也一起杀掉。
 * 现在只认命令行里带本测试 profile 目录名的进程。
 */
const path = require('path');
const { execFileSync } = require('child_process');

function killOwnBrowser(profile) {
  if (!profile) return;
  const tag = path.basename(String(profile));
  const script = [
    "$p = Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe'\"",
    "| Where-Object { $_.CommandLine -like '*" + tag + "*' }",
    '| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
  ].join(' ');
  try {
    execFileSync('powershell', ['-NoProfile', '-Command', script], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 30000,
    });
  } catch (_) {}
}

module.exports = { killOwnBrowser };
