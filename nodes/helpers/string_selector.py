# -*- coding: utf-8 -*-
"""字符串选择纯函数 —— 逐行照搬 ComfyUI-Impact-Pack ``ImpactStringSelector`` 的选择逻辑。

GPL-3.0 衍生声明：算法来自 ComfyUI-Impact-Pack（GPL-3.0），许可证全文见
``licenses/ComfyUI-Impact-Pack-LICENSE.txt``。零第三方依赖。
"""


def select_string(strings, multiline=False, select=0):
    """从多行文本中按索引选一段，索引用取模循环。

    multiline=False：按 ``\\n`` 逐行切分，选第 select 行。
    multiline=True：以 ``#`` 开头的行作为新段起点，把连续若干行合成一段；
                    选中后去掉段首的 ``#``。空结果回退整串。
    """
    lines = strings.split("\n")

    if multiline:
        result = []
        current_string = ""
        for line in lines:
            if line.startswith("#"):
                if current_string:
                    result.append(current_string.strip())
                    current_string = ""
            current_string += line + "\n"
        if current_string:
            result.append(current_string.strip())

        if len(result) == 0:
            selected = strings
        else:
            selected = result[select % len(result)]

        if selected.startswith("#"):
            selected = selected[1:]
    else:
        # split('\n') 恒返回至少一项，len(lines)==0 分支仅作与源版一致的兜底
        if len(lines) == 0:
            selected = strings
        else:
            selected = lines[select % len(lines)]

    return selected
