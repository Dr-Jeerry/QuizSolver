@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "PIDFILE=%~dp0server.pid"
set "DONE="

if exist "%PIDFILE%" (
    set /p PID=<"%PIDFILE%"
    if not "!PID!"=="" (
        taskkill /PID !PID! /F >nul 2>&1
        if not errorlevel 1 (
            echo [QuizSolver] 已停止服务（PID=!PID!）。
            set "DONE=1"
        )
    )
)

rem 兜底：按端口 7788 结束
if not defined DONE (
    for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":7788 " ^| findstr "LISTENING"') do (
        taskkill /PID %%p /F >nul 2>&1
        echo [QuizSolver] 已按端口结束进程（PID=%%p）。
        set "DONE=1"
    )
)

del "%PIDFILE%" >nul 2>&1
if not defined DONE echo [QuizSolver] 未发现运行中的服务。
endlocal
