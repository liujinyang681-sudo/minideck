@echo off
chcp 65001 >nul
setlocal
title MiniDeck Preview - 微信小程序浏览器仅预览工作台

cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [MiniDeck Preview] 未检测到 Node.js，请先安装 Node.js ^(18 及以上版本^)：
  echo                    https://nodejs.org/
  echo.
  pause
  exit /b 1
)

set "TARGET_DIR=%~1"
if "%TARGET_DIR%"=="" (
  set "TARGET_DIR=%~dp0examples\demo-miniapp"
)

echo.
echo ============================================================
echo   MiniDeck Preview (仅预览只读版) 正在启动...
echo   目标项目: %TARGET_DIR%
echo   说明: 仅预览与调试，禁止网页写磁盘（配合 VS Code 使用更安全）
echo   按 Ctrl + C 可随时停止服务
echo ============================================================
echo.

node "%~dp0packages\cli\bin\wxa-runner.js" dev "%TARGET_DIR%" --edition preview --port 5173 --open

if errorlevel 1 (
  echo.
  echo [MiniDeck Preview] 启动过程中遇到异常，请检查上方错误信息。
  pause
)
endlocal
