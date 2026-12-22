#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""版权所有HXD
HuggingFace 模型下载器：自动代理、自动 token、断点续传、失败重试、大小校验。

用法（直接双击 下载模型.bat 更省事）：
  python hf_downloader.py "https://huggingface.co/ORGN/REPO/blob/main/path/file.safetensors"
  python hf_downloader.py ORGN/REPO                      # 列出文件让你选
  python hf_downloader.py ORGN/REPO path/file.gguf        # 指定仓库内文件
  python hf_downloader.py ORGN/REPO --dir "D:/ComfyUI_data/models/diffusion_models"

环境变量（一般不用设）：
  HXD_DOWNLOAD_DIR  强制下载落点，优先级最高。从插件目录复制出去的 bat 会自动
                    把它设为自身所在目录 → 复制到哪就下到哪；插件本体内双击
                    bat 不设置它，仍按模型子目录归位到 models_root。
  HXD_MODELS_ROOT   自动归位根目录，默认脚本所在目录（本目录，即 down/）
  HF_TOKEN          覆盖 token
  HF_PROXY          覆盖代理，如 socks5h://127.0.0.1:10808
"""
import json
import os
import re
import socket
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
CURL = "curl"
PROXY_PORTS = (10808, 1080, 7890, 7897, 10809, 8080)
RETRY = 6
UA = "HXD-HF-Downloader/1.0"


def _run_curl(args, timeout=None):
    """调 curl，返回 (returncode, stdout_text)。token 只经 argv，不打印。"""
    cmd = [CURL, "-sS", "--compressed", "-A", UA]
    if timeout:
        cmd += ["--max-time", str(timeout)]
    cmd += args
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           text=True, errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired:
        return -1, ""
    if p.returncode != 0 and p.stderr.strip():
        print("  [curl] " + p.stderr.strip().splitlines()[0][:200])
    return p.returncode, p.stdout


def find_proxy():
    """探测本机已监听的 SOCKS 端口，优先 v2rayN 默认的 10808。"""
    env = os.environ.get("HF_PROXY", "").strip()
    if env:
        return env
    for port in PROXY_PORTS:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.35):
                return "socks5h://127.0.0.1:%d" % port
        except OSError:
            continue
    return None


def find_token():
    """按 环境变量 > 缓存文件 > 同目录 hf_token.txt 顺序找 token。"""
    env = os.environ.get("HF_TOKEN", "").strip()
    if env:
        return env
    candidates = [
        Path.home() / ".cache" / "huggingface" / "token",
        Path.home() / ".huggingface" / "token",
        HERE / "hf_token.txt",
    ]
    for p in candidates:
        try:
            s = p.read_text(encoding="utf-8").strip()
        except (OSError, UnicodeDecodeError):
            continue
        if not s:
            continue
        if s.startswith("{"):            # 新版 huggingface_hub 的 JSON 缓存
            try:
                d = json.loads(s)
                s = next((v for v in d.values() if isinstance(v, str) and v.startswith("hf_")), "")
            except ValueError:
                s = ""
        if s.startswith("hf_"):
            return s
    return None


def parse_url(url):
    """从 blob/tree/resolve URL 里拆出 repo_id 与文件相对路径。"""
    m = re.match(r"https?://(?:www\.)?huggingface\.co/([^/]+/[^/]+)/(?:blob|tree|resolve)/[^/]+/(.+?)(?:\?|$)", url)
    if not m:
        return None, None
    return m.group(1), m.group(2)


_AUTO_SUBDIRS = ("diffusion_models", "text_encoders", "vae", "loras",
                 "clip_vision", "controlnet", "unet")


def resolve_dest_dir(rel, args):
    """决定下载落点：HXD_DOWNLOAD_DIR > --dir > 模型子目录自动归位 > 脚本所在目录。

    HXD_DOWNLOAD_DIR 由“复制到别处”的 bat 自动设为自身所在目录，实现
    “复制到哪就下到哪”；插件本体内双击 bat 不设置，仍按模型子目录归位。
    """
    forced = os.environ.get("HXD_DOWNLOAD_DIR", "").strip()
    if forced:
        return Path(forced)
    if "--dir" in args:
        i = args.index("--dir")
        if i + 1 < len(args):
            return Path(args[i + 1])
    models_root = os.environ.get("HXD_MODELS_ROOT", str(HERE))
    if rel and "/" in rel and rel.split("/", 1)[0] in _AUTO_SUBDIRS:
        return Path(models_root) / rel.split("/", 1)[0]
    return HERE


def api_get(proxy, token, repo, blobs=False):
    url = "https://huggingface.co/api/models/%s" % repo + ("?blobs=true" if blobs else "")
    # -L 必须跟随重定向：HF API 会 307 跳到规范化仓库名（如 z_image_turbo→Z-Image-Turbo），
    # 不带 -L 时 curl 拿到 307 就停，被误判成“token 无效”直接退出。
    args = ["-L", "-w", "\n%{http_code}", "-o", "-"]
    if proxy:
        args += ["-x", proxy]
    if token:
        args += ["-H", "Authorization: Bearer " + token]
    args += [url]
    rc, out = _run_curl(args, timeout=60)
    if rc != 0 or not out:
        return None, "API 请求失败（curl rc=%d）" % rc
    body, _, code = out.rpartition("\n")
    if code.strip() != "200":
        return None, "API 返回 HTTP %s（token 无效或未接受模型许可）" % code.strip()
    try:
        return json.loads(body), None
    except ValueError:
        return None, "API 返回内容无法解析"


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return 1

    proxy = find_proxy()
    token = find_token()
    print("代理：%s" % (proxy or "未发现本地代理端口，将直连"), flush=True)
    print("Token：%s" % ("已找到" if token else "未找到（公开模型可继续，gated 模型会被拒绝）"), flush=True)

    first = args[0]
    if first.startswith("http"):
        repo, rel = parse_url(first)
        if not repo:
            print("无法从 URL 解析仓库，请用 https://huggingface.co/ORGN/REPO/blob/main/文件路径 形式")
            return 1
    else:
        repo = first
        rel = args[1] if len(args) > 1 and not args[1].startswith("--") else None

    # 目标目录统一由 resolve_dest_dir 决定（见该函数文档：复制版 bat 就地落点）
    dest_dir = resolve_dest_dir(rel, args)

    data, err = api_get(proxy, token, repo, blobs=True)
    if err:
        print(err)
        return 2

    files = [f for f in data.get("siblings", []) if f.get("rfilename") and f.get("size")]
    if not rel:
        if not files:
            print("仓库里没有可下载文件")
            return 2
        print("\n仓库 %s 的文件：" % repo)
        for i, f in enumerate(files[:40], 1):
            print("  %2d. %-70s %8.2f GB" % (i, f["rfilename"], f["size"] / 1024**3))
        pick = input("\n输入序号下载（回车退出）：").strip()
        if not pick:
            return 0
        try:
            f = files[int(pick) - 1]
        except (ValueError, IndexError):
            print("序号无效")
            return 2
        rel = f["rfilename"]

    info = next((f for f in files if f["rfilename"] == rel), None)
    expect = info.get("size") if info else None
    name = Path(rel).name
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / name

    # 复用浏览器留下的 .crdownload 残片（含同目录其他名字的残片）
    part = dest.with_suffix(dest.suffix + ".crdownload")
    if not dest.exists() and part.exists():
        print("发现浏览器残片 %s（%.0f MB），续接" % (part.name, part.stat().st_size / 1024**2), flush=True)
        try:
            part.rename(dest)
        except OSError as e:
            print("  残片改名失败（%s），改为直接续传残片" % e, flush=True)
            dest = part

    if expect and dest.exists() and dest.stat().st_size == expect:
        print("已存在且大小一致，跳过：%s" % dest)
        return 0

    url = "https://huggingface.co/%s/resolve/main/%s?download=true" % (repo, rel)
    print("下载：%s" % rel)
    print("目标：%s" % dest)
    if expect:
        print("大小：%d 字节（%.2f GB）" % (expect, expect / 1024**3))

    # CDN 会频繁掐断长连接（curl 56 / 18）。不在 curl 内部 retry（那样每次都从头），
    # 而是 Python 外层用 -C - 从已落盘字节继续；只要文件在涨就一直续， stalled 才退。
    MAX_ATTEMPTS = 500
    MAX_STALLED = 12          # 连续这么多次没涨字节才判定卡死
    stalled = 0
    last_report = 0.0
    for attempt in range(1, MAX_ATTEMPTS + 1):
        cur = dest.stat().st_size if dest.exists() else 0
        if expect and cur > expect:
            print("本地文件比远端大，删除重下", flush=True)
            dest.unlink()
            cur = 0
        cmd = [CURL, "-L", "-C", "-", "--silent", "--show-error", "--fail",
               "--connect-timeout", "20", "--max-time", "180"]
        if proxy:
            cmd += ["-x", proxy]
        if token:
            cmd += ["-H", "Authorization: Bearer " + token]
        cmd += ["-o", str(dest), url]
        rc = subprocess.call(cmd)
        got = dest.stat().st_size if dest.exists() else 0

        if expect and got >= expect:
            # 浏览器可能在接管后又起了新任务、留下同名 .crdownload 残片，清掉避免重复占盘。
            stale = dest.with_suffix(dest.suffix + ".crdownload")
            if stale.exists() and stale != dest:
                try:
                    stale.unlink()
                    print("  已清理残留的 .crdownload", flush=True)
                except OSError:
                    pass
            print("\n下载完成：%s（%d 字节）" % (dest, got), flush=True)
            return 0
        if rc == 22:   # HTTP 错误（403/404），重试无意义
            print("\nHTTP 错误，停止。若是 403：需在网页点 Agree and access repository", flush=True)
            return 3
        if rc == 0 and not expect:
            print("\n下载完成：%s（%d 字节）" % (dest, got), flush=True)
            return 0

        if got > cur:
            stalled = 0
        else:
            stalled += 1
        now = time.time()
        if now - last_report >= 5 or attempt == 1:
            print("  第 %d 次：%d / %s 字节（%.1f%%）" % (
                attempt, got, expect or "?", (got * 100.0 / expect) if expect else 0), flush=True)
            last_report = now
        if stalled >= MAX_STALLED:
            print("\n连续 %d 次无进展，停止。重跑本程序会从 %d 字节继续" % (stalled, got), flush=True)
            return 3
        time.sleep(1)

    return 3


if __name__ == "__main__":
    sys.exit(main())
