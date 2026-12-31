@echo off
set "NODE=D:\app\NodeJS\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" "%~dp0native-host.js"
