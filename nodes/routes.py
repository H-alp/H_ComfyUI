# -*- coding: utf-8 -*-
"""HXD 自有 HTTP 路由：给 LoadImagePath 的图片浏览器提供后端。

复用 nodes/helpers 里已移植的 folder_source（目录扫描与图片校验）与
path_guard（目录白名单 + 安全校验），不依赖 Pixaroma 的任何代码或路由。

路由（全部 /hxd/api/...）：
  GET  /hxd/api/folders/roots   列出可浏览的根目录（ComfyUI 自带 + 用户登记的）
  GET  /hxd/api/folders/list    列出某目录里的子目录与图片
  GET  /hxd/api/folders/thumb   生成图片缩略图 JPEG
  GET  /hxd/api/folders/pick    弹出系统原生文件夹选择框（唯一的授权入口）
  POST /hxd/api/folders/locate 把 path 控件贴入的路径解析成浏览器起始目录（贴路径→浏览自动定位）
       ↑ 未登记的本机目录在此处凭「贴路径+点浏览」领取会话级临时授权（仅内存/重启失效），
         随后 list/thumb/resolve 放行；不写白名单、不进左侧 roots、远程请求一律拒绝。
  POST /hxd/api/folders/resolve 返回选中图片的绝对路径（零复制，主用）
  GET  /hxd/api/folders/preview 按绝对路径返回原图字节，供 LoadImagePath 节点自绘预览
  POST /hxd/api/folders/open    用系统文件管理器打开路径所在的文件夹（SaveImagePath 路径栏图标）
"""
import io
import ipaddress
import os
import subprocess
import threading

from aiohttp import web
from server import PromptServer

from .helpers import folder_source as _fs
from .helpers import path_guard as _pg
from .helpers.path_guard import (
    comfy_roots as _comfy_roots,
    denied_message as _denied,
    folder_allowed as _allowed,
    remembered_folders as _remembered,
    remember_folder as _remember,
    prescreen as _prescreen,
    rel_is_rooted as _rel_rooted,
)

_NO_STORE = {"Cache-Control": "no-store"}
_DIALOG_LOCK = threading.Lock()


def _is_local(request) -> bool:
    """只接受本机请求：+Folder 要在 ComfyUI 所在电脑上弹窗。"""
    try:
        peer = getattr(request, "remote", None)
        return ipaddress.ip_address(str(peer).strip("[]")).is_loopback
    except (ValueError, TypeError, AttributeError):
        return False


# ---------------------------------------------------------------------------
# 会话级临时授权：贴入路径 → 点「浏览图片」→ 一次性浏览选图，不写白名单。
#
# 信任模型：把路径贴进 path 控件、再手动点浏览按钮，本身就是一次人类确认，
# 与 +Folder 在 OS 对话框里点确定同构（区别在于不持久化、不进左侧列表）。
# 只有本机请求能领取授权（远程 UI 贴的是它自己机器的路径，本机也读不到）。
# 集合只在进程内存里，ComfyUI 重启即失效——符合「一次性选图」的预期。
# 任何读取路由都先过 prescreen（UNC 拦截），临时授权不放宽这一条。
# ---------------------------------------------------------------------------
_SESSION_FOLDERS = set()
_SESSION_LOCK = threading.Lock()


def _session_allow(path) -> bool:
    """path 是否落在本次会话临时授权的目录内（含其子目录）。"""
    if not path or not isinstance(path, str):
        return False
    try:
        real = os.path.normcase(os.path.realpath(path))
    except (OSError, ValueError, TypeError):
        return False
    with _SESSION_LOCK:
        granted = tuple(_SESSION_FOLDERS)
    return bool(granted) and bool(_pg.is_path_under(real, *granted))


def _grant_session(request, directory) -> bool:
    """仅本机请求 + 已存在的目录可领取临时授权。返回是否领取成功。

    prescreen 由 locate 在任何文件系统调用之前做过；这里再挡一次，
    保证任何新增调用点都不会把 UNC 路径加进会话集合。
    """
    if not _is_local(request) or not directory or not os.path.isdir(directory):
        return False
    if not _pg.prescreen(directory):
        return False
    try:
        real = os.path.normcase(os.path.realpath(directory))
    except (OSError, ValueError, TypeError):
        return False
    with _SESSION_LOCK:
        _SESSION_FOLDERS.add(real)
    return True


def _allowed_or_session(path) -> bool:
    """白名单目录，或本次会话临时授权目录（含子目录）——读取路由统一用。"""
    return _allowed(path) or _session_allow(path)


def _list_dir(real, recursive):
    """列出目录里的子目录与图片（阻塞，调用方放到 executor）。"""
    dirs, files = [], []
    if recursive:
        for root, dnames, fnames in os.walk(real):
            for d in dnames:
                full = os.path.join(root, d)
                rel = os.path.relpath(full, real).replace("\\", "/")
                dirs.append({"name": d, "path": rel})
            for n in fnames:
                if not _fs.is_image_name(n):
                    continue
                full = os.path.join(root, n)
                rel = os.path.relpath(full, real).replace("\\", "/")
                files.append({"file": rel, "name": n})
    else:
        for n in os.listdir(real):
            full = os.path.join(real, n)
            if os.path.isdir(full):
                dirs.append({"name": n, "path": n})
            elif os.path.isfile(full) and _fs.is_image_name(n):
                files.append({"file": n, "name": n})
    dirs.sort(key=lambda x: x["name"].lower())
    files.sort(key=lambda x: x["name"].lower())
    return dirs, files


def _make_thumb(full):
    """解码并缩放一张图为小 JPEG（阻塞，调用方放到 executor）。"""
    from PIL import Image, ImageOps
    from .helpers.resize_engine import _I16_MODES

    im = Image.open(full)
    im = ImageOps.exif_transpose(im)
    if im.mode == "I":
        im = im.point(lambda px: px * (1 / 255))
    elif im.mode in _I16_MODES:
        im = im.convert("I").point(lambda px: px * (1 / 257))
    im = im.convert("RGB")
    im.thumbnail((192, 192))
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=80)
    return buf.getvalue()


def _native_folder_dialog(start_path):
    """弹出系统原生文件夹选择框，返回所选路径或空串（Windows/macOS/Linux）。"""
    if not _DIALOG_LOCK.acquire(blocking=False):
        return ""  # 已有对话框在开
    try:
        import sys
        if sys.platform == "win32":
            ps = (
                "Add-Type -AssemblyName System.Windows.Forms;"
                "$r='';"
                "$o=New-Object System.Windows.Forms.Form;"
                "$o.TopMost=$true;$o.ShowInTaskbar=$false;$o.FormBorderStyle='None';"
                "$o.Width=1;$o.Height=1;$o.Opacity=0;$o.StartPosition='CenterScreen';"
                "$o.Add_Shown({"
                "$o.Activate();"
                "$d=New-Object System.Windows.Forms.FolderBrowserDialog;"
                "$d.Description='Choose a folder of images';$d.ShowNewFolderButton=$false;"
                "if($env:HXD_START){try{$d.SelectedPath=$env:HXD_START}catch{}};"
                "if($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK){$script:r=$d.SelectedPath};"
                "$o.Close()"
                "});"
                "[void]$o.ShowDialog();"
                "[Console]::Out.Write($r)"
            )
            env = dict(os.environ)
            env["HXD_START"] = start_path or ""
            out = subprocess.run(
                ["powershell", "-NoProfile", "-STA", "-Command", ps],
                capture_output=True, text=True, timeout=300, env=env,
                creationflags=0x08000000,  # CREATE_NO_WINDOW
            )
            return (out.stdout or "").strip()
        if sys.platform == "darwin":
            # 起始目录走 argv，不拼进 AppleScript 源码：start_path 虽已过白名单，
            # 但引号/反斜杠拼进脚本仍是注入面。choose folder 由 Finder 弹窗，
            # 用户点确定这一动作发生在 OS 里，是白名单唯一的授权信号。
            script = (
                "on run argv\n"
                "  tell application \"Finder\"\n"
                "    activate\n"
                "    set d to missing value\n"
                "    if (count of argv) > 0 and (item 1 of argv) is not \"\" then\n"
                "      try\n"
                "        set initialFolder to (POSIX file (item 1 of argv)) as alias\n"
                "        set d to choose folder with prompt \"Choose a folder of images\" "
                "default location initialFolder\n"
                "      on error\n"
                "        set d to choose folder with prompt \"Choose a folder of images\"\n"
                "      end try\n"
                "    else\n"
                "      set d to choose folder with prompt \"Choose a folder of images\"\n"
                "    end if\n"
                "    return POSIX path of d\n"
                "  end tell\n"
                "end run"
            )
            args = ["osascript", "-e", script]
            if start_path:
                args.append(start_path)
            out = subprocess.run(args, capture_output=True, text=True, timeout=300)
            if out.returncode != 0:
                return ""  # 用户取消（-128）或对话框失败
            return (out.stdout or "").strip().rstrip("/") or "/"
        # Linux：按可用性依次尝试 zenity / yad / kdialog，全部 list 传参不拼命令。
        import shutil
        for name in ("zenity", "yad", "kdialog"):
            exe = shutil.which(name)
            if not exe:
                continue
            if name == "kdialog":
                args = [exe, "--getexistingdirectory", start_path or os.path.expanduser("~")]
            else:
                args = [exe, "--file-selection", "--directory",
                        "--title=Choose a folder of images"]
                if start_path:
                    args.append("--filename=" + start_path)
            out = subprocess.run(args, capture_output=True, text=True, timeout=300)
            if out.returncode != 0:
                return ""  # 用户取消
            return (out.stdout or "").strip()
        return ""  # 无可用对话框工具；dialog_available() 此时应为 False
    except Exception as e:
        print("[HXD] folder dialog failed:", e)
        return ""
    finally:
        try:
            _DIALOG_LOCK.release()
        except Exception:
            pass


def _open_folder_target(raw):
    """把 path 控件的值解析成 (目录, 选中文件)，交给系统文件管理器打开。

    规则：文件 → 打开所在目录并选中该文件；目录 → 直接打开；
    不存在的目标（如还没保存的 D:\\new\\out.png）→ 逐级向上找最近的存在目录；
    空值 → 回退到 ComfyUI 输出目录，让按钮永远有反应。
    """
    import folder_paths
    raw = (raw or "").strip().strip('"').strip("'")
    if not raw:
        return folder_paths.get_output_directory(), ""
    expanded = os.path.expandvars(os.path.expanduser(raw))
    if not os.path.isabs(expanded):
        expanded = os.path.join(getattr(folder_paths, "base_path", os.getcwd()), expanded)
    expanded = os.path.normpath(expanded)
    if os.path.isfile(expanded):
        return os.path.dirname(expanded), expanded
    if os.path.isdir(expanded):
        return expanded, ""
    parent = os.path.dirname(expanded)
    while parent and parent != os.path.dirname(parent):
        if os.path.isdir(parent):
            return parent, ""
        parent = os.path.dirname(parent)
    return None, None


def _launch_file_manager(directory, selected=""):
    """启动系统默认文件管理器：Windows explorer / macOS open / Linux xdg-open。

    shell=False + list 参数，路径不会被当成命令拼接，避免注入。
    """
    import sys
    if sys.platform == "win32":
        args = ["explorer", f"/select,{selected}"] if selected else ["explorer", directory]
        flags = 0x08000000  # CREATE_NO_WINDOW
    elif sys.platform == "darwin":
        args = ["open", "-R", selected] if selected else ["open", directory]
        flags = 0
    else:
        args = ["xdg-open", directory]
        flags = 0
    subprocess.Popen(args, shell=False, creationflags=flags)
    return args


def _focus_explorer_window(directory):
    """Windows 下把刚打开的资源管理器窗口置到前台；非 Windows / 失败静默跳过。

    从 ComfyUI 后台进程启动 explorer 时窗口常被主窗遮住，需要显式置前。
    Windows 有前台锁定（Foreground Lock Timeout），后台进程直接 SetForegroundWindow
    会被忽略，故先模拟一次 ALT 按键再置前。找不到窗口就返回 False，不影响打开动作。
    """
    import sys
    if sys.platform != "win32":
        return False
    try:
        import time
        import ctypes
        from ctypes import wintypes
        time.sleep(0.25)  # 等 explorer 窗口创建
        user32 = ctypes.windll.user32
        name = os.path.basename(directory.rstrip("\\/")).lower()
        found = []

        def _iter(hwnd, _lparam):
            if not user32.IsWindowVisible(hwnd):
                return True
            length = user32.GetWindowTextLengthW(hwnd)
            if length:
                buf = ctypes.create_unicode_buffer(length + 1)
                user32.GetWindowTextW(hwnd, buf, length + 1)
                if name and name in buf.value.lower():
                    found.append(hwnd)
            return True

        proto = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        user32.EnumWindows(proto(_iter), 0)
        if not found:
            return False
        hwnd = found[-1]
        user32.keybd_event(0x12, 0, 0, 0)  # ALT down，绕过前台锁定
        user32.keybd_event(0x12, 0, 2, 0)  # ALT up
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        user32.SetForegroundWindow(hwnd)
        user32.BringWindowToTop(hwnd)
        return True
    except Exception:
        return False


@PromptServer.instance.routes.get("/hxd/api/folders/roots")
async def hxd_folder_roots(request):
    """可浏览的根目录：ComfyUI 自带目录 + 用户通过 +Folder 登记的目录。"""
    roots, seen = [], set()
    for d in list(_comfy_roots()) + list(_remembered()):
        try:
            if not d or not os.path.isdir(d):
                continue
            key = os.path.normcase(os.path.realpath(d))
            if key in seen:
                continue
            seen.add(key)
        except OSError:
            continue
        roots.append({"name": os.path.basename(d.rstrip("\\/")) or d, "path": d})
    return web.json_response({"ok": True, "roots": roots}, headers=_NO_STORE)


@PromptServer.instance.routes.get("/hxd/api/folders/list")
async def hxd_folder_list(request):
    """列出 ?path= 目录里的子目录与图片。?recursive=1 递归。"""
    folder = request.query.get("path", "")
    recursive = request.query.get("recursive", "0") == "1"
    # prescreen 必须在任何文件系统调用之前（Windows UNC 会泄露 NTLM hash）；
    # 白名单之外还放行本次会话由贴路径+浏览领到的临时目录。
    if not _prescreen(folder) or not _allowed_or_session(folder):
        return web.json_response(
            {"ok": False, "message": _denied(folder), "denied": True, "dirs": [], "files": []},
            headers=_NO_STORE,
        )
    if not folder or not os.path.isdir(folder):
        return web.json_response({"ok": False, "message": "Folder not found.", "dirs": [], "files": []}, headers=_NO_STORE)
    real = os.path.realpath(folder)
    try:
        import asyncio
        loop = asyncio.get_running_loop()
        dirs, files = await loop.run_in_executor(None, _list_dir, real, recursive)
    except Exception as e:
        return web.json_response({"ok": False, "message": f"Could not read folder: {e}", "dirs": [], "files": []}, headers=_NO_STORE)
    return web.json_response({"ok": True, "path": real, "dirs": dirs, "files": files}, headers=_NO_STORE)


@PromptServer.instance.routes.get("/hxd/api/folders/thumb")
async def hxd_folder_thumb(request):
    """给 ?path= 目录下 ?file= 的图片生成缩略图 JPEG。"""
    folder = request.query.get("path", "")
    rel = request.query.get("file", "")
    # 顺序：prescreen → 白名单/会话授权 → 相对路径校验，全在 isdir/realpath 之前
    if not _prescreen(folder) or not _allowed_or_session(folder) or _rel_rooted(rel):
        return web.Response(status=403)
    if not folder or not rel or not os.path.isdir(folder):
        return web.Response(status=404)
    real_folder = os.path.realpath(folder)
    joined = os.path.abspath(os.path.join(real_folder, rel))
    full = os.path.realpath(joined)
    if (not _pg.is_path_under(joined, real_folder, follow_links=True)
            or not os.path.isfile(full) or not _fs.is_image_name(os.path.basename(full))):
        return web.Response(status=403)
    try:
        import asyncio
        loop = asyncio.get_running_loop()
        body = await loop.run_in_executor(None, _make_thumb, full)
        return web.Response(body=body, content_type="image/jpeg", headers={"Cache-Control": "no-cache"})
    except Exception:
        return web.Response(status=404)


@PromptServer.instance.routes.get("/hxd/api/folders/pick")
async def hxd_folder_pick(request):
    """弹出系统原生文件夹选择框，并把用户选中的目录登记进白名单。

    这是整个白名单唯一的授权点：选择一个目录并点确定发生在操作系统里，
    请求无法伪造，所以只有这里可以调用 remember_folder。
    """
    if not _is_local(request):
        return web.json_response({"ok": False, "unavailable": True})
    if not _pg.dialog_available():
        return web.json_response({"ok": False, "unavailable": True})
    start = request.query.get("path", "")
    # 起始目录必须已被允许，否则对话框会停在攻击者指定的目录上诱导点确定
    if not (_prescreen(start) and _allowed(start)):
        start = ""
    try:
        import asyncio
        loop = asyncio.get_running_loop()
        path = await loop.run_in_executor(None, _native_folder_dialog, start)
        if not path:
            return web.json_response({"ok": False, "cancelled": True})
        if os.path.isdir(path):
            return web.json_response({"ok": True, "path": path, "remembered": bool(_remember(path))})
        return web.json_response({"ok": False, "cancelled": True})
    except Exception as e:
        return web.json_response({"ok": False, "message": str(e)})


@PromptServer.instance.routes.post("/hxd/api/folders/open")
async def hxd_folder_open(request):
    """用系统文件管理器打开 SaveImagePath 路径栏对应的文件夹（仅本机）。

    JSON: {"path": <节点 path 控件的当前值>}
    不做白名单校验：这里只在本机文件管理器里打开目录，不读取/返回文件内容，
    用户填什么就打开什么；远程请求由 _is_local 拒绝。
    """
    if not _is_local(request):
        return web.json_response({"ok": False, "unavailable": True})
    try:
        data = await request.json()
    except Exception:
        data = {}
    directory, selected = _open_folder_target(str(data.get("path", "")))
    if not directory:
        return web.json_response({"ok": False, "message": "路径无效，找不到可打开的文件夹"})
    try:
        import asyncio
        loop = asyncio.get_running_loop()
        args = await loop.run_in_executor(None, _launch_file_manager, directory, selected)
        focused = await loop.run_in_executor(None, _focus_explorer_window, directory)
        return web.json_response({"ok": True, "opened": directory, "select": selected,
                                  "launcher": args[0], "focused": focused})
    except Exception as e:
        return web.json_response({"ok": False, "message": str(e)})


@PromptServer.instance.routes.post("/hxd/api/folders/locate")
async def hxd_folder_locate(request):
    """把 path 控件贴入的路径解析成浏览器要定位的起始目录。

    JSON: {"path": <path 控件当前值>}
    返回: {ok, folder, file, denied, message}
      folder = 起始目录（文件→父目录、目录→自身、不存在的目标→向上找最近存在目录）
      file   = 若贴的是文件，返回其文件名，供前端在网格里高亮选中

    校验顺序与 list/resolve 一致，不绕过白名单：
      prescreen_folder_field 在任何文件系统调用之前（_open_folder_target 内部
      会 expandvars/expanduser + isdir/realpath，UNC 必须先被拦下），
      再查 folder 是否在白名单内；未授权则 denied=True，前端回退根目录。
    """
    try:
        data = await request.json()
    except Exception:
        data = {}
    raw = str(data.get("path", ""))
    # prescreen 必须在 _open_folder_target 的任何文件系统调用之前
    if not _pg.prescreen_folder_field(raw):
        return web.json_response(
            {"ok": False, "message": _denied(raw), "denied": True}, headers=_NO_STORE
        )
    directory, selected = _open_folder_target(raw)
    if not directory:
        return web.json_response(
            {"ok": False, "message": "路径无效，找不到可浏览的目录"}, headers=_NO_STORE
        )
    if not _allowed_or_session(directory):
        # 未登记目录：仅本机请求可凭「贴路径 + 点浏览」这次人类动作临时领取
        # 会话授权（不写白名单、不进左侧列表、重启失效）；远程一律拒绝。
        if not _grant_session(request, directory):
            return web.json_response(
                {"ok": False, "folder": directory, "message": _denied(directory), "denied": True},
                headers=_NO_STORE,
            )
    return web.json_response(
        {"ok": True, "folder": directory,
         "file": os.path.basename(selected) if selected else ""},
        headers=_NO_STORE,
    )


@PromptServer.instance.routes.post("/hxd/api/folders/resolve")
async def hxd_folder_resolve(request):
    """返回选中图片的绝对路径，节点直接读取原文件——零复制。

    JSON: {"folder": <目录>, "file": <目录内相对路径>}
    校验顺序与 thumb 一致：prescreen → 白名单 → 相对路径校验，全部在
    realpath/isfile 之前，防止路径逃逸与 Windows UNC 泄露。
    """
    try:
        data = await request.json()
    except Exception:
        return web.json_response({"ok": False, "message": "Invalid JSON."}, status=400)
    folder = data.get("folder", "")
    rel = data.get("file", "")
    if not _prescreen(folder) or not _allowed_or_session(folder) or _rel_rooted(rel):
        return web.json_response({"ok": False, "message": _denied(folder)})
    if not folder or not rel or not os.path.isdir(folder):
        return web.json_response({"ok": False, "message": "Folder not found."})
    real_folder = os.path.realpath(folder)
    joined = os.path.abspath(os.path.join(real_folder, rel))
    full = os.path.realpath(joined)
    if (not _pg.is_path_under(joined, real_folder, follow_links=True)
            or not os.path.isfile(full) or not _fs.is_image_name(os.path.basename(full))):
        return web.json_response({"ok": False, "message": "Invalid image path."})
    return web.json_response({"ok": True, "path": full})


@PromptServer.instance.routes.get("/hxd/api/folders/preview")
async def hxd_folder_preview(request):
    """给 LoadImagePath 节点自绘预览用的原图字节（?path=<绝对路径>）。

    前端原生节点预览走 /view，只认 input/output/temp；本节点的 path 是
    任意本机绝对路径、零复制，故走自有路由直读原文件。
    校验：prescreen 先于任何文件系统调用（防 UNC/NTLM 泄露），再查是文件、
    是图片扩展名。不套白名单——path 是节点控件值，用户填任意路径是本节点
    的用途，与 _decode_abs_path 的读取策略一致。
    返回内容带 no-store，避免浏览器缓存旧图。
    """
    path = request.query.get("path", "")
    if not path or not _prescreen(path):
        return web.Response(status=403)
    if not os.path.isabs(path) or not os.path.isfile(path):
        return web.Response(status=404)
    if not _fs.is_image_name(os.path.basename(path)):
        return web.Response(status=403)
    try:
        import asyncio
        loop = asyncio.get_running_loop()

        def _read():
            from node_helpers import pillow
            from PIL import Image, ImageOps
            img = pillow(Image.open, path)
            img = ImageOps.exif_transpose(img)
            if img.mode == "P" and "transparency" in img.info:
                img = img.convert("RGBA")
            buf = io.BytesIO()
            img.convert("RGB").save(buf, format="JPEG", quality=85)
            return buf.getvalue()

        body = await loop.run_in_executor(None, _read)
        return web.Response(body=body, content_type="image/jpeg", headers=_NO_STORE)
    except Exception:
        return web.Response(status=404)


@PromptServer.instance.routes.post("/hxd/api/manual_align/auto_points")
async def hxd_manual_auto_points(request):
    """H_ManualAlign 画板「自动补点」：给帧对生成 SIFT 候选点并用手打点约束剔除错配。

    JSON:
      node_id      节点 id（读 temp/<hxd_panel_frame_<id>_<idx>.png>）
      a, b         1-based 帧号（参考帧 a、待对齐帧 b）
      manual       [[ref_xy, tgt_xy], ...] 当前边已打的手打点（硬约束）
      reproj       RANSAC 重投影阈值（px），默认 5
      ratio        SIFT kNN ratio，默认 0.75
      max_points   返回自动点上限，默认 120

    返回 {ok, pairs:[[ref_xy,tgt_xy],...], auto_total, auto_kept, reject_rate,
          guide_error, message}。pairs 的 ref=图a坐标、tgt=图b坐标，形状与画板一致。
    只接受本机请求；读不到帧图/特征不足/求解失败一律 ok=False 带 message，不抛。
    """
    if not _is_local(request):
        return web.json_response({"ok": False, "message": "仅本机可用"}, status=403, headers=_NO_STORE)
    try:
        data = await request.json()
    except Exception:
        data = {}
    try:
        import asyncio
        import folder_paths
        import numpy as np
        from PIL import Image
        from .helpers import panel_source as _ps
        from .helpers import panorama_engine as _pe

        node_id = data.get("node_id")
        a = int(data.get("a", 0)); b = int(data.get("b", 0))
        if a < 1 or b < 1 or a == b:
            return web.json_response({"ok": False, "message": "帧号无效"}, headers=_NO_STORE)
        reproj = float(data.get("reproj", 5.0))
        ratio = float(data.get("ratio", 0.75))
        max_points = int(data.get("max_points", 120))
        manual = data.get("manual") or []
        # 手打点：ref=图a、tgt=图b；guided 求解里 src=图b、dst=图a。
        m_ref, m_tgt = [], []
        for pair in manual:
            if not (isinstance(pair, (list, tuple)) and len(pair) >= 2):
                continue
            r, t = pair[0], pair[1]
            if isinstance(r, (list, tuple)) and isinstance(t, (list, tuple)) and len(r) >= 2 and len(t) >= 2:
                m_ref.append([float(r[0]), float(r[1])])
                m_tgt.append([float(t[0]), float(t[1])])
        if len(m_ref) < 4:
            return web.json_response(
                {"ok": False, "message": "至少要在当前边手打 4 对点，自动补点才有约束基准"},
                headers=_NO_STORE)

        temp_dir = folder_paths.get_temp_directory()
        fa = os.path.join(temp_dir, _ps.panel_frame_filename(node_id, a - 1))
        fb = os.path.join(temp_dir, _ps.panel_frame_filename(node_id, b - 1))
        if not (os.path.isfile(fa) and os.path.isfile(fb)):
            return web.json_response(
                {"ok": False, "message": "帧图未就绪，请先运行一次工作流"}, headers=_NO_STORE)

        loop = asyncio.get_running_loop()

        def _work():
            im_a = np.asarray(Image.open(fa).convert("L"), dtype=np.uint8)
            im_b = np.asarray(Image.open(fb).convert("L"), dtype=np.uint8)
            # sift_correspondences 返回 src=图b、dst=图a（与 guided 求解同语义）
            a_src, a_dst = _pe.sift_correspondences(im_a, im_b, ratio=ratio, max_points=max_points)
            if a_src is None:
                return None
            m_src = np.asarray(m_tgt, dtype=np.float64)  # 图b 点 = src
            m_dst = np.asarray(m_ref, dtype=np.float64)  # 图a 点 = dst
            H, info = _pe.solve_homography_guided(m_src, m_dst, a_src, a_dst, reproj=reproj)
            if H is None:
                return None
            # 返回剔除后的自动点（ref=图a=dst, tgt=图b=src），供画板写入。
            kept_src, kept_dst = [], []
            pa = np.column_stack([a_src, np.ones(len(a_src))]) @ H.T
            den = np.where(np.abs(pa[:, 2:3]) < 1e-12, 1e-12, pa[:, 2:3])
            pred = pa[:, :2] / den
            err = np.linalg.norm(pred - a_dst, axis=1)
            for i in range(len(a_src)):
                if err[i] < reproj:
                    kept_src.append([round(float(a_src[i, 0]), 1), round(float(a_src[i, 1]), 1)])
                    kept_dst.append([round(float(a_dst[i, 0]), 1), round(float(a_dst[i, 1]), 1)])
            pairs = [[kept_dst[i], kept_src[i]] for i in range(len(kept_src))]  # [ref, tgt]
            return {"pairs": pairs, "auto_total": info["auto_total"],
                    "auto_kept": info["auto_kept"], "reject_rate": info["reject_rate"],
                    "guide_error": info["guide_error"]}

        result = await loop.run_in_executor(None, _work)
        if not result or not result["pairs"]:
            return web.json_response(
                {"ok": False, "message": "自动匹配失败或全部被剔除，试试降低 reproj 阈值或换帧对"},
                headers=_NO_STORE)
        result["ok"] = True
        return web.json_response(result, headers=_NO_STORE)
    except Exception as exc:
        return web.json_response({"ok": False, "message": str(exc)}, headers=_NO_STORE)


@PromptServer.instance.routes.get("/hxd/api/loras")
async def hxd_api_loras(request):
    """列出 LoRA 文件（相对路径含子目录），供节点选择器的目录树使用。"""
    try:
        import folder_paths
        names = folder_paths.get_filename_list("loras")
    except Exception as exc:
        return web.json_response({"ok": False, "message": str(exc)}, status=500)
    return web.json_response({"ok": True, "loras": names}, headers=_NO_STORE)


@PromptServer.instance.routes.get("/hxd/api/t8/status")
async def hxd_api_t8_status(request):
    """T8 加速节点依赖探测：SageAttention / Comfy Kitchen 注意力是否可用，供一键建链菜单选择后端。"""
    try:
        from comfy.ldm.modules import attention as native_attention
        sage = bool(getattr(native_attention, "SAGE_ATTENTION_IS_AVAILABLE", False))
        kitchen = bool(getattr(native_attention, "COMFY_KITCHEN_INT8_ATTENTION_IS_AVAILABLE", False))
        return web.json_response(
            {"ok": True, "sage_available": sage, "kitchen_available": kitchen}, headers=_NO_STORE
        )
    except Exception as exc:
        return web.json_response(
            {"ok": False, "sage_available": False, "kitchen_available": False, "message": str(exc)},
            headers=_NO_STORE,
        )
