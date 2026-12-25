'use strict';
/**
 * 本地静态服务，专门用来测 iframe：file:// 下 Chromium 把每个文件当独立不透明源，
 * iframe 必然跨域读不到；真实考试站是 http(s)，必须用 http 才能复现真实条件。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };

function serve(port = 7791) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(u.pathname === '/' ? '/fixture-iframe.html' : u.pathname);
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
      res.end(buf);
    });
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)));
}

module.exports = { serve };

if (require.main === module) {
  serve(Number(process.argv[2]) || 7791).then(() => console.log('iframe fixture 服务：http://127.0.0.1:7791/fixture-iframe.html'));
}
