@echo off
chcp 65001 >nul
setlocal
set "PY=E:\ComfyUI_App\python_embeded\python.exe"
if not exist "%PY%" set "PY=python"
set "PYTHONIOENCODING=utf-8"
rem 复制到插件目录以外时，下载就落到该 bat 所在目录；插件本体内保持自动归位
if not exist "%~dp0nodes" set "HXD_DOWNLOAD_DIR=%~dp0"

echo ============================================================
echo   HF Clipboard one-shot downloader (double-click to start)
echo   Copying a link alone does NOT start a download.
echo ============================================================
echo.

"%PY%" "%~dp0hf_clipboard_watch.py"

endlocal
