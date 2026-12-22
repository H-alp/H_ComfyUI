@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem 便携版路径（旧主程序）：如果用便携版删除下一行set前面的rem和空格
rem set "PY=..\..\..\python_embeded\python.exe"
rem 桌面版路径：必须用 ComfyUI 源码根下的 .venv（装了 torch，才是真正跑节点的解释器）。
rem 不要用 build 根目录下的 standalone-env：那是启动器用的 Python，没有 torch，装进去也不会生效。
set "PY=..\..\.venv\Scripts\python.exe"
if not exist "%PY%" (
    echo [ERROR] 找不到 Python：%PY%
    pause
    exit /b 1
)
echo [HXD] Python: %PY%

"%PY%" -s -m pip install -r requirements.txt

rem wheel 随插件附带，就在本目录；来源：https://github.com/JamePeng/llama-cpp-python/releases
set "WHEEL="
for %%W in ("%~dp0llama_cpp_python-*.whl") do (
    if exist "%%~fW" set "WHEEL=%%~fW"
)
if defined WHEEL (
    echo [HXD] Wheel: %WHEEL%
    "%PY%" -s -m pip install "%WHEEL%"
) else (
    echo [SKIP] llama-cpp-python：本目录没有 wheel，Qwen 提示词相关节点将不可用。
)
pause
