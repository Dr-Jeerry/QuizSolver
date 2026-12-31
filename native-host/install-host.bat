@echo off
chcp 65001 >nul
setlocal
set "HOST_DIR=%~dp0"
set "HOST_NAME=com.quizsolver.host"
set "EXT_ID=cdnflkcnibgcpgbcohddplneicnefjlc"

powershell -NoProfile -Command "$d='%HOST_DIR%'; $m=@{name='%HOST_NAME%'; description='QuizSolver local service controller'; path=($d+'native-host.bat'); type='stdio'; allowed_origins=@('chrome-extension://%EXT_ID%/')} | ConvertTo-Json | Set-Content -Path ($d+'com.quizsolver.host.json') -Encoding ASCII"

reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\%HOST_NAME%" /ve /t REG_SZ /d "%HOST_DIR%com.quizsolver.host.json" /f >nul

echo [QuizSolver] 本地宿主已安装。
echo 请完全重启 Edge（关闭所有窗口，含后台进程）后生效。
pause
endlocal
