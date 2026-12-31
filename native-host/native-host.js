'use strict';
/*
 * QuizSolver 本地宿主（Native Messaging Host）
 * 协议：stdin 读 4 字节小端长度 + JSON；stdout 写 4 字节小端长度 + JSON。
 * 动作：start（后台启动服务）、stop（停止服务）、status（查询）。
 * 注意：stdout 只能写协议帧，任何调试输出必须走 stderr。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..'); // native-host/ 的上一级 = 项目根
const PID_FILE = path.join(ROOT, 'server.pid');
const NODE = process.execPath || 'node';

function runningPid() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const pid = parseInt(String(fs.readFileSync(PID_FILE, 'utf8')).trim(), 10);
      if (pid > 0) {
        try { process.kill(pid, 0); return pid; } catch (_) {}
      }
    }
  } catch (_) {}
  return null;
}

function send(obj) {
  const data = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(data.length, 0);
  try {
    fs.writeSync(1, head);
    fs.writeSync(1, data);
  } catch (_) {}
}

function startServer() {
  const pid = runningPid();
  if (pid) return { ok: true, running: true, already: true, pid };
  try {
    const child = spawn(NODE, ['server.js'], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return { ok: true, running: true, started: true, pid: child.pid };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function stopServer() {
  const pid = runningPid();
  if (pid) {
    try { process.kill(pid, 'SIGTERM'); } catch (_) { try { process.kill(pid); } catch (__) {} }
  }
  try { fs.unlinkSync(PID_FILE); } catch (_) {}
  return { ok: true, stopped: !!pid, pid: pid || null };
}

// 同步读一条完整消息（4 字节小端长度 + payload）
let buf = Buffer.alloc(0);
const CHUNK = Buffer.alloc(4096);
function fill() {
  let n;
  try { n = fs.readSync(0, CHUNK); } catch (_) { return false; }
  if (!n) return false;
  buf = Buffer.concat([buf, CHUNK.slice(0, n)]);
  return true;
}
function readMessage() {
  while (buf.length < 4) { if (!fill()) return null; }
  const len = buf.readUInt32LE(0);
  while (buf.length < 4 + len) { if (!fill()) return null; }
  const payload = buf.slice(4, 4 + len);
  buf = buf.slice(4 + len);
  return payload.toString('utf8');
}

for (;;) {
  const raw = readMessage();
  if (raw === null) break;
  let req;
  try { req = JSON.parse(raw); } catch (_) { send({ ok: false, error: 'bad json' }); continue; }
  let resp;
  switch (req && req.action) {
    case 'start': resp = startServer(); break;
    case 'stop': resp = stopServer(); break;
    case 'status': {
      const pid = runningPid();
      resp = { ok: true, running: !!pid, pid };
      break;
    }
    default: resp = { ok: false, error: 'unknown action: ' + (req && req.action) };
  }
  send(resp);
}
process.exit(0);
