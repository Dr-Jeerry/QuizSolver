@echo off
chcp 65001 >nul
reg delete "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.quizsolver.host" /f >nul 2>&1
del "%~dp0com.quizsolver.host.json" >nul 2>&1
echo [QuizSolver] 本地宿主已卸载。
pause
