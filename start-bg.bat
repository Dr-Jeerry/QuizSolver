@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "PIDFILE=%~dp0server.pid"

rem 已在运行则跳过
if exist "%PIDFILE%" (
    set /p PID=<"%PIDFILE%"
    if not "!PID!"=="" (
        tasklist /FI "PID eq !PID!" 2>nul | find "!PID!" >nul 2>&1
        if not errorlevel 1 (
            echo [QuizSolver] 服务已在运行（PID=!PID!）。
            goto :done
        )
    )
)

rem 后台隐藏启动，无需保持窗口开启
set "NODE=D:\app\NodeJS\node.exe"
if not exist "%NODE%" set "NODE=node"
rem WorkingDirectory 省略：cd /d 已切到脚本目录，Start-Process 继承当前目录
powershell -NoProfile -Command "Start-Process -FilePath '%NODE%' -ArgumentList 'server.js' -WindowStyle Hidden"
echo [QuizSolver] 已后台启动服务（隐藏窗口，无需保持窗口开启）。
echo 停止服务请双击 stop.bat。
:done
endlocal
