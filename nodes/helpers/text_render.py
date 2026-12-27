# -*- coding: utf-8 -*-
"""H_Text 文字渲染与字体路径管理（纯自研，仅依赖 Pillow / numpy）。

字体发现顺序对齐 Nuke Text 的 project font path → 插件目录 → 本地 → 系统字体：
  1. 节点 font_path 自定义绝对路径（非空时优先）
  2. 项目 assets/fonts（只放许可干净的开源字体）
  3. 用户字体目录 user/fonts（本机自放）
  4. 系统字体目录（Windows: C:\\Windows\\Fonts，只读引用，不复制分发）
"""
import os
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
_DATA_ROOT = os.path.dirname(_ROOT)
ASSETS_FONTS = os.path.join(_ROOT, "assets", "fonts")
USER_FONTS = os.path.join(_DATA_ROOT, "user", "fonts")

_FONT_EXTS = (".ttf", ".otf", ".ttc", ".otc", ".pfb")
_CACHE = None

# 字体元信息兜底表（name table 解析失败时使用）；只用于界面展示/预览，节点 combo 的值仍是文件 stem。
_FONT_DISPLAY_FALLBACK = {
    "msyh": "微软雅黑", "msyhbd": "微软雅黑 粗体", "msyhl": "微软雅黑 细体",
    "simhei": "黑体", "simsun": "宋体", "simsunb": "宋体 粗体", "simsunextg": "宋体扩展",
    "deng": "等线", "dengb": "等线 粗体", "dengl": "等线 细体",
    "kaiti": "楷体", "kaitib": "楷体 粗体", "fangsong": "仿宋", "fangsongb": "仿宋 粗体",
    "notosanssc-vf": "思源黑体 SC", "inter-variable": "Inter Variable",
}
_FONT_CSS_FAMILY = {
    "msyh": '"Microsoft YaHei", "微软雅黑"',
    "msyhbd": '"Microsoft YaHei", "微软雅黑"',
    "msyhl": '"Microsoft YaHei", "微软雅黑"',
    "simhei": '"SimHei", "黑体"',
    "simsun": '"SimSun", "宋体"',
    "simsunb": '"SimSun", "宋体"',
    "simsunextg": '"SimSun", "宋体"',
    "deng": '"DengXian", "等线"',
    "dengb": '"DengXian", "等线"',
    "dengl": '"DengXian", "等线"',
    "kaiti": '"KaiTi", "楷体"',
    "kaitib": '"KaiTi", "楷体"',
    "fangsong": '"FangSong", "仿宋"',
    "fangsongb": '"FangSong", "仿宋"',
    "notosanssc-vf": '"Noto Sans SC", "Source Han Sans SC"',
    "inter-variable": '"Inter Variable", "Inter"',
}
_META_CACHE = {}


def _sfnt_name_records(path):
    """只读解析 sfnt / TTC 的 name 表，返回 [(platform, encoding, language, nameID, text), ...]。"""
    import struct
    with open(path, "rb") as f:
        head = f.read(12)
        if len(head) < 12:
            return []
        if head[:4] == b"ttcf":
            num = struct.unpack(">I", head[8:12])[0]
            offs = f.read(4 * min(num, 1))
            if len(offs) < 4:
                return []
            f.seek(struct.unpack(">I", offs[:4])[0])
            head = f.read(12)
            if len(head) < 12:
                return []
        elif head[:4] not in (b"\x00\x01\x00\x00", b"OTTO", b"true"):
            return []
        num_tables = struct.unpack(">H", head[4:6])[0]
        tables = f.read(16 * num_tables)
        name_off = name_len = 0
        for i in range(num_tables):
            rec = tables[i * 16:(i + 1) * 16]
            if len(rec) < 16:
                break
            if rec[:4] == b"name":
                name_off, name_len = struct.unpack(">II", rec[8:16])
                break
        if not name_off or not name_len:
            return []
        f.seek(name_off)
        blob = f.read(name_len)
    if len(blob) < 6:
        return []
    count, string_off = struct.unpack(">HH", blob[2:6])
    out = []
    for i in range(count):
        rec = blob[6 + i * 12:6 + (i + 1) * 12]
        if len(rec) < 12:
            break
        plat, enc, lang, nid, length, offset = struct.unpack(">HHHHHH", rec)
        raw = blob[string_off + offset:string_off + offset + length]
        if not raw:
            continue
        try:
            text = raw.decode("utf-16-be" if plat in (0, 3) else "latin-1")
        except UnicodeDecodeError:
            continue
        text = "".join(ch for ch in text if ch.isprintable()).strip()
        if text:
            out.append((plat, enc, lang, nid, text))
    return out


def _font_meta(path):
    """从字体 name 表取 (中文显示名, 浏览器 CSS 族名)；解析不到返回 ('', '')。"""
    try:
        recs = _sfnt_name_records(path)
    except OSError:
        return "", ""
    zh = [r[4] for r in recs if r[0] == 3 and r[2] in (0x0804, 0x0404, 0x0C04)
          and r[3] in (4, 1, 16)]
    en = [r[4] for r in recs if r[0] in (0, 3) and r[3] in (16, 4, 1)
          and (r[0] == 0 or r[2] == 0x0409)]
    return (zh[0] if zh else ""), (en[0] if en else "")


def font_dirs():
    """按优先级返回 [(来源名, 目录绝对路径), ...]。"""
    dirs = [("assets", ASSETS_FONTS), ("user", USER_FONTS)]
    windir = os.environ.get("WINDIR", r"C:\Windows")
    if sys.platform == "win32":
        dirs.append(("system", os.path.join(windir, "Fonts")))
    elif sys.platform == "darwin":
        dirs.append(("system", "/System/Library/Fonts"))
        dirs.append(("system", "/Library/Fonts"))
    else:
        dirs.append(("system", "/usr/share/fonts"))
    return dirs


def list_fonts():
    """只读枚举可用字体，返回 [(文件名, 绝对路径, 来源), ...]，按优先级去重。"""
    global _CACHE
    if _CACHE is not None:
        return _CACHE
    seen = set()
    entries = []
    for source, directory in font_dirs():
        try:
            names = sorted(os.listdir(directory))
        except OSError:
            continue
        for fn in names:
            if os.path.splitext(fn)[1].lower() not in _FONT_EXTS:
                continue
            key = fn.lower()
            if key in seen:
                continue
            path = os.path.join(directory, fn)
            if os.path.isfile(path):
                seen.add(key)
                entries.append((fn, path, source))
    if not entries:
        fallback = os.path.join(ASSETS_FONTS, "Inter-Variable.ttf")
        if os.path.isfile(fallback):
            entries.append(("Inter-Variable.ttf", fallback, "assets"))
    _CACHE = entries
    return entries


def refresh_fonts():
    """用户新放字体后清缓存；下一次 INPUT_TYPES / 解析会重新扫描。"""
    global _CACHE
    _CACHE = None
    return list_fonts()


def font_meta(name):
    """返回字体的 (中文显示名, 英文族名)；优先读字体 name 表，全量覆盖系统字体。"""
    want = str(name or "").strip()
    key = os.path.splitext(want)[0].lower()
    if key in _META_CACHE:
        return _META_CACHE[key]
    zh, en = "", ""
    for fn, path, _src in list_fonts():
        stem = os.path.splitext(fn)[0].lower()
        if want.lower() in (fn.lower(), stem) or key == stem:
            zh, en = _font_meta(path)
            break
    if not zh:
        zh = _FONT_DISPLAY_FALLBACK.get(key, "")
    if not en:
        en = os.path.splitext(want)[0]
    _META_CACHE[key] = (zh, en)
    return zh, en


def font_display_name(name):
    """中文用户友好的字体显示名：读字体 name 表中文名，兜底常用表，再退回原文件名。"""
    zh, en = font_meta(name)
    return zh or en or str(name or "")


def font_css_family(name):
    """浏览器预览用的 CSS font-family 回退串（.ttc 无法通过 FontFace 加载时仍显示真字体）。"""
    key = os.path.splitext(str(name or ""))[0].lower()
    if key in _FONT_CSS_FAMILY:
        return _FONT_CSS_FAMILY[key]
    _zh, en = font_meta(name)
    return f'"{en}"' if en else ""


def _preferred_font():
    """优先可显示中文的字体，其次项目自带 Inter。"""
    for want in ("msyh", "NotoSansSC", "simhei", "PingFang", "Inter-Variable"):
        for fn, path, _source in list_fonts():
            if want.lower() in fn.lower():
                return os.path.splitext(fn)[0]
    return None


def font_labels():
    """combo 选项：去扩展名的字体名，同名按 assets → user → system 优先；默认字体排第一。"""
    out = []
    seen = set()
    for fn, _path, _source in list_fonts():
        label = os.path.splitext(fn)[0]
        key = label.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(label)
    if not out:
        return ["Inter-Variable"]
    pref = _preferred_font()
    if pref in out and out[0] != pref:
        out.remove(pref)
        out.insert(0, pref)
    return out


def default_font():
    """默认优先可显示中文的字体，其次项目自带 Inter。"""
    return _preferred_font() or font_labels()[0]


def resolve_font(font_name="", font_path=""):
    """把节点选择的字体名 / 自定义绝对路径解析为磁盘上的字体文件。"""
    custom = str(font_path or "").strip()
    if custom and os.path.isfile(custom):
        return custom
    want = str(font_name or "").strip().lower()
    if want:
        for fn, path, _source in list_fonts():
            stem = os.path.splitext(fn)[0].lower()
            if want == fn.lower() or want == stem:
                return path
        direct = os.path.join(font_dirs()[-1][1], font_name)
        if os.path.isfile(direct):
            return direct
    fallback = os.path.join(ASSETS_FONTS, "Inter-Variable.ttf")
    return fallback if os.path.isfile(fallback) else None


def parse_color(value, default=(255, 255, 255)):
    """解析 #RRGGBB / #RGB / r,g,b / 常用颜色名；失败退回默认色。"""
    s = str(value or "").strip().lower()
    if not s:
        return default
    named = {"white": (255, 255, 255), "black": (0, 0, 0), "red": (255, 0, 0),
             "green": (0, 255, 0), "blue": (0, 0, 255), "yellow": (255, 255, 0)}
    if s in named:
        return named[s]
    if "," in s:
        parts = [p.strip() for p in s.split(",")]
        if len(parts) >= 3:
            try:
                return tuple(max(0, min(255, int(float(p)))) for p in parts[:3])
            except ValueError:
                return default
    has_hash = s.startswith("#")
    h = s[1:] if has_hash else s
    try:
        if len(h) == 3 and has_hash:
            return tuple(int(c * 2, 16) for c in h)
        if len(h) == 6:
            return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
    except ValueError:
        pass
    return default


def _load_font(path, size):
    if path and os.path.isfile(path):
        try:
            return ImageFont.truetype(path, size=size)
        except Exception:
            pass
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _measure_line(draw, line, font, stroke_width, tracking):
    if tracking:
        w = 0.0
        for i, ch in enumerate(line):
            w += draw.textlength(ch, font=font, stroke_width=stroke_width)
            if i < len(line) - 1:
                w += tracking
        bb = draw.textbbox((0, 0), line, font=font, stroke_width=stroke_width)
        h = max(1, bb[3] - bb[1])
        return max(1.0, w), h
    bb = draw.textbbox((0, 0), line, font=font, stroke_width=stroke_width)
    return max(1.0, bb[2] - bb[0]), max(1, bb[3] - bb[1])


def _wrap_lines(draw, content, font, max_width, tracking):
    """按 box_width 对中英文混排逐字换行，保留显式换行。"""
    lines = []
    for paragraph in str(content).splitlines() or [""]:
        if not paragraph:
            lines.append("")
            continue
        if max_width <= 0:
            lines.append(paragraph)
            continue
        current = ""
        for ch in paragraph:
            cand = current + ch
            w, _ = _measure_line(draw, cand, font, 0, tracking)
            if current and w > max_width:
                lines.append(current)
                current = ch
            else:
                current = cand
        lines.append(current)
    return lines


def _draw_line(draw, x, y, line, font, fg, stroke_width, stroke_color, tracking):
    if not tracking:
        draw.text((x, y), line, font=font, fill=fg,
                  stroke_width=stroke_width, stroke_fill=stroke_color)
        return
    cursor = x
    for ch in line:
        draw.text((cursor, y), ch, font=font, fill=fg,
                  stroke_width=stroke_width, stroke_fill=stroke_color)
        cursor += draw.textlength(ch, font=font, stroke_width=stroke_width) + tracking


def _apply_shadow(canvas, shadow_color, shadow_opacity, shadow_blur,
                  shadow_offset_x, shadow_offset_y):
    """在文字下方叠加可偏移/高斯模糊的阴影；返回未预乘 RGBA Image。"""
    op = max(0.0, min(1.0, float(shadow_opacity or 0.0)))
    if op <= 0.0:
        return canvas
    blur = max(0, min(64, int(shadow_blur or 0)))
    ox = max(-256, min(256, int(shadow_offset_x or 0)))
    oy = max(-256, min(256, int(shadow_offset_y or 0)))
    r, g, b = parse_color(shadow_color, (0, 0, 0))
    # 四周对称扩边，容纳模糊扩散与偏移，避免阴影被裁；文字中心保持不变。
    extra = blur + max(abs(ox), abs(oy)) + 2
    w, h = canvas.width + 2 * extra, canvas.height + 2 * extra
    expanded = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    expanded.paste(canvas, (extra, extra))
    alpha = Image.new("L", (w, h), 0)
    alpha.paste(canvas.getchannel("A"), (extra, extra))
    if blur > 0:
        alpha = alpha.filter(ImageFilter.GaussianBlur(radius=blur))
    if op < 1.0:
        alpha = alpha.point(lambda v: int(round(v * op)))
    shadow = Image.new("RGBA", (w, h), (r, g, b, 0))
    shadow.putalpha(alpha)
    shifted = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    shifted.paste(shadow, (ox, oy))
    return Image.alpha_composite(shifted, expanded)


def render_text_rgba(text, font_path=None, font_size=64, color="#FFFFFF",
                     opacity=1.0, align="左对齐", valign="居中",
                     box_width=0, box_height=0, line_spacing=1.2,
                     tracking=0, stroke_width=0, stroke_color="#000000",
                     shadow_opacity=0.0, shadow_color="#000000", shadow_blur=0,
                     shadow_offset_x=0, shadow_offset_y=0):
    """渲染未预乘 RGBA 文字图层，返回 [H,W,4] uint8（alpha 为覆盖率 × opacity）。

    box_width/box_height 为 0 时按文字实际像素裁切；大于 0 时按指定文本框对齐排布。
    shadow_opacity=0 时完全关闭阴影，输出与旧逻辑逐位一致。
    """
    content = "" if text is None else str(text)
    fs = max(1, min(1024, int(font_size)))
    font = _load_font(font_path, fs)
    fg = parse_color(color, (255, 255, 255))
    sc = parse_color(stroke_color, (0, 0, 0))
    sw = max(0, min(32, int(stroke_width)))
    tr = max(-100, min(200, int(tracking)))
    a = int(round(max(0.0, min(1.0, float(opacity))) * 255))
    fill = (fg[0], fg[1], fg[2], a)
    sfill = (sc[0], sc[1], sc[2], a)
    if not content.strip():
        return np.zeros((1, 1, 4), dtype=np.uint8)

    probe = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    bw = max(0, min(8192, int(box_width or 0)))
    bh = max(0, min(8192, int(box_height or 0)))
    lines = _wrap_lines(probe, content, font, bw, tr)
    widths, heights = [], []
    for line in lines:
        w, h = _measure_line(probe, line, font, sw, tr)
        widths.append(w)
        heights.append(h)
    step = max(1, int(round(fs * max(0.5, min(3.0, float(line_spacing))))))
    pad = max(2, sw + 2)
    text_h = len(lines) * step
    canvas_w = bw if bw > 0 else int(np.ceil(max(widths))) + pad * 2
    canvas_h = bh if bh > 0 else text_h + pad * 2
    canvas = Image.new("RGBA", (max(1, canvas_w), max(1, canvas_h)), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    al = str(align or "左对齐").strip().lower()
    va = str(valign or "居中").strip().lower()
    if va in ("顶部", "top"):
        top = pad
    elif va in ("底部", "bottom"):
        top = max(pad, canvas.height - text_h - pad)
    else:
        top = max(pad, (canvas.height - text_h) // 2)
    for i, line in enumerate(lines):
        w = widths[i]
        if al in ("居中", "center", "centre"):
            left = max(pad, int((canvas.width - w) // 2))
        elif al in ("右对齐", "right"):
            left = max(pad, int(canvas.width - pad - w))
        else:
            left = pad
        y = top + i * step + max(0, (step - heights[i]) // 2)
        bb = draw.textbbox((0, 0), line, font=font, stroke_width=sw)
        _draw_line(draw, left - bb[0], y - bb[1], line, font,
                   fill, sw, sfill, tr)
    canvas = _apply_shadow(canvas, shadow_color, shadow_opacity, shadow_blur,
                           shadow_offset_x, shadow_offset_y)
    return np.asarray(canvas, dtype=np.uint8)
