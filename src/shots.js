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
  return p;
}

module.exports = { OUT_DIR, ensureOutDir, saveShot };
