'use strict';
/**
 * 截图落盘的小工具。
 *
 * 单独成文件是为了让 pipeline 和 visual 都能用，避免循环依赖
 * （pipeline 依赖 visual，visual 不能反过来依赖 pipeline）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OUT_DIR = path.join(__dirname, '..', 'out');

function ensureOutDir() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  return OUT_DIR;
}

function saveShot(base64, prefix = 'shot') {
  ensureOutDir();
  const name = `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.png`;
  const p = path.join(OUT_DIR, name);
  fs.writeFileSync(p, Buffer.from(base64, 'base64'));
  try { pruneShots(); } catch (_) { /* 清理失败不影响本次保存 */ }
  return p;
}

// 只清理本项目自动生成的截图（page*/watch*/visual*/tab*/shot*），不碰 out/ 里的其它文件。
const SHOT_NAME_RE = /^(page\d*|watch|visual|tab|shot)-[\w-]+\.png$/i;
const DEFAULT_KEEP = 100;

/**
 * 截图只增不减会把 out/ 撑到几百 MB（实测 470 张 / 95MB）。
 * 这里按修改时间保留最近 keep 张，其余删掉；可用 QUIZ_SHOT_KEEP 调整，设 0 表示不清理。
 */
function pruneShots(keep) {
  const n = keep != null ? Number(keep) : Number(process.env.QUIZ_SHOT_KEEP || DEFAULT_KEEP);
  if (!Number.isFinite(n) || n <= 0) return 0;
  let names;
  try { names = fs.readdirSync(OUT_DIR); } catch (_) { return 0; }
  const shots = [];
  for (const name of names) {
    if (!SHOT_NAME_RE.test(name)) continue;
    try {
      const st = fs.statSync(path.join(OUT_DIR, name));
      if (st.isFile()) shots.push({ name, t: st.mtimeMs });
    } catch (_) {}
  }
  if (shots.length <= n) return 0;
  shots.sort((a, b) => b.t - a.t);
  let removed = 0;
  for (const s of shots.slice(n)) {
    try { fs.unlinkSync(path.join(OUT_DIR, s.name)); removed++; } catch (_) {}
  }
  return removed;
}

module.exports = { OUT_DIR, ensureOutDir, saveShot, pruneShots };
