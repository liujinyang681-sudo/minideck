@echo off
chcp 65001 >nul
setlocal
title MiniDeck Studio (代码编辑版) - 微信小程序浏览器双线程工作台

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
echo   MiniDeck Studio ^(代码编辑版^) 正在启动...
echo   目标项目: %TARGET_DIR%
echo   提示: 支持内置编辑与自动保存；如需纯预览只读版请运行 start-preview.bat
echo   提示: 可直接将任意小程序文件夹拖拽到 start.bat 图标上打开
echo   按 Ctrl + C 可随时停止服务
echo ============================================================
echo.

node "%~dp0packages\cli\bin\wxa-runner.js" dev "%TARGET_DIR%" --edition studio --port 5173 --open

if errorlevel 1 (
  echo.
  echo [MiniDeck] 启动过程中遇到异常，请检查上方错误信息。
  pause
)
endlocal
