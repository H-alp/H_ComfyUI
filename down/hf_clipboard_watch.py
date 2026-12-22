#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""版权所有HXD
HuggingFace 剪贴板一次性下载器：必须双击才下载，下完自动退出。

双击「监听剪贴板下载.bat」→ 读一次当前剪贴板 → 有 HF 模型文件链接就调用
hf_downloader.py 下载（同步等待）→ 完成后程序自动退出，不再常驻后台。

单纯复制地址**不会**触发任何下载：只有双击本程序那一刻剪贴板里的链接会被处理。
断点续传由 hf_downloader.py 负责；剪贴板里有多个链接时按顺序逐个下载。
"""
import ctypes
import re
import socket
import subprocess
import sys
from ctypes import wintypes
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOCK_PORT = 47822          # 单实例锁：UDP 绑定，进程退出自动释放（避开旧常驻版 47821）
CF_UNICODETEXT = 13

URL_RE = re.compile(r"https?://(?:www\.)?huggingface\.co/[^\s<>\"'\)\]}，。；、]+")
FILE_PATH_RE = re.compile(r"huggingface\.co/[^/]+/[^/]+/(?:blob|tree|resolve)/[^/]+/.+")

# Win32 剪贴板 API（不依赖 pywin32 / tkinter）
_user32 = ctypes.WinDLL("user32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_user32.OpenClipboard.argtypes = [wintypes.HWND]
_user32.OpenClipboard.restype = wintypes.BOOL
_user32.GetClipboardData.argtypes = [wintypes.UINT]
_user32.GetClipboardData.restype = wintypes.HANDLE
_user32.CloseClipboard.argtypes = []
_user32.CloseClipboard.restype = wintypes.BOOL
_kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
_kernel32.GlobalLock.restype = wintypes.LPVOID
_kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
_kernel32.GlobalUnlock.restype = wintypes.BOOL


def read_clipboard():
    """读系统剪贴板文本；非文本/被占用时静默返回空串。"""
    try:
        if not _user32.OpenClipboard(None):
            return ""
        try:
            handle = _user32.GetClipboardData(CF_UNICODETEXT)
            if not handle:
                return ""
            ptr = _kernel32.GlobalLock(handle)
            if not ptr:
                return ""
            try:
                raw = ctypes.wstring_at(ptr, 8192)
            finally:
                _kernel32.GlobalUnlock(handle)
            # wstring_at 定长读取会把 null 之后的未初始化内存也读进来，
            # 必须在第一个 null 处截断，否则 URL 尾部会挂一串垃圾字符。
            raw = raw.split("\x00", 1)[0]
            # 剪贴板里可能混入未配对代理项（复制残留/特殊字符），
            # 直接打印或正则处理都会抛 UnicodeEncodeError，先统一替换掉。
            return raw.encode("utf-8", "replace").decode("utf-8", "replace")
        finally:
            _user32.CloseClipboard()
    except Exception:
        return ""


def extract_urls(text):
    """从任意剪贴板文本里挑出 HF 模型文件链接（去掉尾部标点）。"""
    found = []
    for m in URL_RE.finditer(text or ""):
        url = m.group().rstrip(".,;)'\"")
        if FILE_PATH_RE.search(url) and url not in found:
            found.append(url)
    return found


def acquire_single_instance():
    """UDP 绑定做单实例锁；已有实例时返回 False。"""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.bind(("127.0.0.1", LOCK_PORT))
    except OSError:
        sock.close()
        return None
    return sock            # 持有到进程退出


def spawn_download(url):
    """同步调用下载器子进程并等待完成，返回退出码（一次性模式）。"""
    script = str(HERE / "hf_downloader.py")
    return subprocess.call([sys.executable, script, url], cwd=str(HERE))


def download_from_clipboard():
    """读一次剪贴板并逐个下载其中的 HF 文件链接；返回 0 成功 / 1 无链接或失败。"""
    urls = extract_urls(read_clipboard())
    if not urls:
        print("=" * 60, flush=True)
        print("剪贴板里没有 HuggingFace 模型文件链接。", flush=True)
        print("请先复制链接，再双击本程序；单纯复制地址不会触发下载。", flush=True)
        print("=" * 60, flush=True)
        return 1

    println = lambda s: print(s, flush=True)
    println("=" * 60)
    println("HF 剪贴板一次性下载（下载完自动退出，不会常驻）")
    println("=" * 60)
    println("检测到 %d 个链接：" % len(urls))
    for i, url in enumerate(urls, 1):
        println("  %d. %s" % (i, url))

    failed = 0
    for url in urls:
        println("\n开始下载：%s" % url)
        rc = spawn_download(url)
        if rc == 0:
            println("✓ 下载完成：%s" % url)
        else:
            failed += 1
            println("✗ 下载未完成（exit=%d）：%s" % (rc, url))
            println("  可重新双击续传（断点续传不会重头下），或用「下载模型.bat」手动重试")
    println("\n本次任务结束，程序自动退出。")
    return 1 if failed else 0


def main():
    lock = acquire_single_instance()
    if lock is None:
        print("已有下载任务在运行，本次退出（同一时间只跑一个），请稍后重试。", flush=True)
        return 1
    try:
        return download_from_clipboard()
    except KeyboardInterrupt:
        print("\n已中止。", flush=True)
        return 130
    finally:
        lock.close()


if __name__ == "__main__":
    sys.exit(main())
