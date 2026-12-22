"""HXD 图像浏览器共享的目录扫描/图片校验。

用户选文件夹里的图片会复制进 input/pixaroma_folders/，节点只持有这个普通
input 文件名，因此预览、蒙版编辑、复制粘贴、尺寸卡、校验、工作流保存全部照常工作。
副本旁有 .pixaroma_source.json 记录来源；运行时 refresh_copy 在原图被改动后重新复制。

安全：
- 目录只有 folder_allowed 允许时才可读（ComfyUI 自身目录或用户系统对话框选的目录）。
- 请求/提示词里的字符串在一切文件系统操作前先经 prescreen（UNC 路径在解析时就会泄露
  Windows 密码哈希），子路径再经 rel_is_rooted + is_path_under 校验。
- 来源记录每次使用都重查：目录仍被允许且哈希与所在目录名一致，外部伪造的记录无法指向别处。
- 副本只写入 input/pixaroma_folders。
"""

import hashlib
import json
import os
import re
import shutil
import threading

import folder_paths

from .path_guard import (
    denied_message,
    folder_allowed,
    is_path_under,
    prescreen,
    rel_is_rooted,
    safe_join,
)

FOLDER_PREFIX = "hxd_folders"
SIDECAR = ".hxd_source.json"
# 图片扩展名白名单：目录浏览 / 缩略图 / preview 路由共用。
# 必须与 nodes/image.py 的 _IMAGE_EXTS 保持一致——否则加载节点能读的格式
# （avif/tga/exr/hdr/jfif 等）在 preview 路由被 is_image_name 挡成 403，
# 出现「下游能跑、节点里不显示预览」。解码失败由调用方 try/except 兜底 404。
IMAGE_EXTS = (
    ".png", ".jpg", ".jpeg", ".jpe", ".jfif", ".webp", ".bmp", ".dib",
    ".gif", ".tif", ".tiff", ".exr", ".hdr", ".avif", ".ppm", ".pgm",
    ".pbm", ".pam", ".tga",
)

_ANNOTATION = re.compile(r"^(.*?)\s*\[(input|output|temp)\]\s*$", re.IGNORECASE)


def is_image_name(name) -> bool:
    return isinstance(name, str) and name.lower().endswith(IMAGE_EXTS)


def copy_dir_name(parent_real: str) -> str:
    """在 input/pixaroma_folders 下存放 `parent_real` 副本的目录名。

    由可读名称加完整路径的短哈希组成，让同名文件夹（D:\\Photos 与 E:\\Photos）不会共用同一个副本目录。"""
    base = os.path.basename(str(parent_real).rstrip("\\/")) or "folder"
    base = re.sub(r"[^A-Za-z0-9 _.-]", "_", base).strip(" .") or "folder"
    key = os.path.normcase(str(parent_real)).encode("utf-8", "surrogatepass")
    return "{}_{}".format(base[:40], hashlib.sha1(key).hexdigest()[:8])


def _split_value(image):
    """对文件夹副本的值返回 (copy_dir, file_name)，否则返回 None。"""
    # A real value is a few hundred characters at most. Refuse anything longer
    # BEFORE the pattern below, which is slow on a long run of spaces - and this
    # runs on every /prompt, where the value is attacker-supplied.
    if not isinstance(image, str) or len(image) > 1024:
        return None
    v = image.replace("\\", "/").strip()
    m = _ANNOTATION.match(v)
    if m:
        if m.group(2).lower() != "input":
            return None
        v = m.group(1)
    parts = v.split("/")
    if len(parts) != 3 or parts[0] != FOLDER_PREFIX or not parts[1] or not parts[2]:
        return None
    if parts[1] in (".", "..") or parts[2] in (".", ".."):
        return None
    return parts[1], parts[2]


def _tmp_name(dest: str) -> str:
    # pid + thread: two runs at once must never share a temp file.
    return "{}.tmp-{}-{}".format(dest, os.getpid(), threading.get_ident())


def _copy_if_changed(src: str, dest: str) -> bool:
    """除非目标文件已一致（大小 + 修改时间），否则把 src 复制到 dest。发生复制返回 True。真正的 I/O 故障会抛出异常。"""
    st = os.stat(src)
    try:
        dt = os.stat(dest)
        if dt.st_size == st.st_size and int(dt.st_mtime) == int(st.st_mtime):
            return False
    except OSError:
        pass
    tmp = _tmp_name(dest)
    try:
        shutil.copy2(src, tmp)          # copy2 keeps the mtime, which the test above reads
        os.replace(tmp, dest)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    return True


def _write_note(dest_dir: str, parent_real: str) -> None:
    note = os.path.join(dest_dir, SIDECAR)
    try:
        with open(note, encoding="utf-8") as f:
            if json.load(f).get("source") == parent_real:
                return
    except Exception:
        pass
    tmp = _tmp_name(note)
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(json.dumps({
            "source": parent_real,
            "about": "Written by HXD Load Image Mini. The pictures in this folder are "
                     "copies from the source folder, refreshed when you press Run.",
        }, indent=2))
    os.replace(tmp, note)


def import_file(folder, rel):
    """把一个已批准文件夹里的图片复制进 input。

    `folder` 是选择器列出的文件夹，`rel` 是文件在其内部的相对路径（两者都直接来自请求，均不可信）。成功返回 (value, None)，value 是节点应保存的 input 文件名；拒绝返回 (None, message)。拒绝信息永远不透露路径是否存在。"""
    if not isinstance(folder, str) or not isinstance(rel, str) or not folder or not rel:
        return None, "No picture was given."
    # prescreen BEFORE anything touches the filesystem (UNC leak), then the
    # allowlist, then the child check - the order is the invariant.
    if not prescreen(folder) or not folder_allowed(folder):
        return None, denied_message(folder)
    if rel_is_rooted(rel):
        return None, "That picture is not inside the folder."
    if not os.path.isdir(folder):
        return None, "Folder not found."
    real_folder = os.path.realpath(folder)
    # Checked as the folder shows it, before resolving: a junction or symlink
    # the user placed INSIDE the folder is followed (is_path_under follow_links).
    joined = os.path.abspath(os.path.join(real_folder, rel))
    full = os.path.realpath(joined)
    # The picture test on BOTH names: the shown one names the copy, the real one
    # is what gets copied (an 8.3 "SECRET~1.PNG" is really "secret notes.pngx").
    if (not is_path_under(joined, real_folder, follow_links=True) or not os.path.isfile(full)
            or not is_image_name(os.path.basename(joined))
            or not is_image_name(os.path.basename(full))):
        return None, "That picture is not inside the folder."
    # The copy folder is named after the REAL place (unchanged for every plain
    # picture); the note keeps the path inside the approved folder, because
    # that is what source_for's folder_allowed can approve when it is a link.
    shown_parent = os.path.dirname(joined)
    value = "{}/{}/{}".format(FOLDER_PREFIX, copy_dir_name(os.path.realpath(shown_parent)),
                              os.path.basename(joined))
    input_dir = folder_paths.get_input_directory()
    dest = safe_join(input_dir, value)
    if not dest:
        return None, "Could not place the copy inside ComfyUI's input folder."
    try:
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        _write_note(os.path.dirname(dest), shown_parent)
        _copy_if_changed(full, dest)
    except Exception as e:
        return None, "Could not copy the picture: {}".format(e)
    return value, None


def source_for(image):
    """返回文件夹副本的原始文件，没有则返回 None。只读，绝不抛异常。"""
    try:
        split = _split_value(image)
        if not split:
            return None
        dir_name, file_name = split
        input_dir = folder_paths.get_input_directory()
        copy_path = safe_join(input_dir, "{}/{}/{}".format(FOLDER_PREFIX, dir_name, file_name))
        if not copy_path:
            return None
        with open(os.path.join(os.path.dirname(copy_path), SIDECAR), encoding="utf-8") as f:
            src_dir = json.load(f).get("source")
        if not isinstance(src_dir, str) or not src_dir:
            return None
        if not prescreen(src_dir):
            return None
        # lexical first, so the string folder_allowed judges is the one realpath
        # resolves (a note can be planted through core's /upload/image; on Linux /
        # macOS a raw "pics/faces/../Documents" read outside)
        src_dir = os.path.abspath(src_dir)
        if not folder_allowed(src_dir, follow_links=True):
            return None
        real_dir = os.path.realpath(src_dir)
        # The note must belong to the folder it sits in: its hash is part of
        # that folder's name, so a note copied or written elsewhere cannot
        # redirect a copy to a different source.
        if copy_dir_name(real_dir) != dir_name:
            return None
        if rel_is_rooted(file_name) or not is_image_name(file_name):
            return None
        joined = os.path.join(real_dir, file_name)
        src = os.path.realpath(joined)
        # the REAL name must be a picture too: a crafted value's 8.3 "SECRET~1.PNG"
        # is really "secret notes.pngx" (the same test import_file makes)
        if (not is_path_under(joined, real_dir, follow_links=True) or not os.path.isfile(src)
                or not is_image_name(os.path.basename(src))):
            return None
        return src
    except Exception:
        return None


def refresh_copy(image) -> bool:
    """运行时：若原始文件有变化就重新复制。发生复制返回 True。
    绝不抛异常——任何问题都沿用现有副本。"""
    try:
        src = source_for(image)
        if not src:
            return False
        dir_name, file_name = _split_value(image)
        dest = safe_join(folder_paths.get_input_directory(),
                         "{}/{}/{}".format(FOLDER_PREFIX, dir_name, file_name))
        if not dest:
            return False
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        return _copy_if_changed(src, dest)
    except Exception as e:
        print("[HXD] could not refresh a folder copy, using the copy as it is: {}".format(e))
        return False


def source_stamp(image) -> str:
    """原始文件的大小 + 修改时间，供 IS_CHANGED 使用；没有原始文件时返回 ""。"""
    src = source_for(image)
    if not src:
        return ""
    try:
        st = os.stat(src)
        return "{}:{}".format(st.st_size, st.st_mtime_ns)
    except OSError:
        return ""
