@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist config.json (
  copy config.example.json config.json >nul
  echo 已生成 config.json，请先填写 apiKey 后再运行。
  notepad config.json
  exit /b 1
)
echo 正在启动...  浏览器访问 http://127.0.0.1:7788
node server.js
pause
