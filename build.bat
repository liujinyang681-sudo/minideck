@echo off
chcp 65001 >nul
setlocal
title MiniDeck - 纯静态网页站点一键构建

cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [MiniDeck] 未检测到 Node.js，请先安装 Node.js ^(18 及以上版本^)：
  echo            https://nodejs.org/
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
echo   MiniDeck 正在打包纯静态网页站点...
echo   目标项目: %TARGET_DIR%
echo ============================================================
echo.

node "%~dp0packages\cli\bin\wxa-runner.js" build "%TARGET_DIR%"

echo.
pause
endlocal
