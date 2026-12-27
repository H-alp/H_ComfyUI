# H_ComfyUI 节点聚合
from .crop import NODE_CLASS_MAPPINGS as _CROP, NODE_DISPLAY_NAME_MAPPINGS as _CROP_N
from .inpaint import NODE_CLASS_MAPPINGS as _INPAINT, NODE_DISPLAY_NAME_MAPPINGS as _INPAINT_N
from .outpaint import NODE_CLASS_MAPPINGS as _OUTPAINT, NODE_DISPLAY_NAME_MAPPINGS as _OUTPAINT_N
from .outpaint_canvas import NODE_CLASS_MAPPINGS as _OUTPAINT_CANVAS, NODE_DISPLAY_NAME_MAPPINGS as _OUTPAINT_CANVAS_N
from .image import NODE_CLASS_MAPPINGS as _IMAGE, NODE_DISPLAY_NAME_MAPPINGS as _IMAGE_N
from .image_compare import NODE_CLASS_MAPPINGS as _IMAGE_COMPARE, NODE_DISPLAY_NAME_MAPPINGS as _IMAGE_COMPARE_N
# LayerUtility V2 缩放两节点（MIT 衍生，注册名加 HXD 后缀避开原插件冲突）
from .image_scale_v2 import NODE_CLASS_MAPPINGS as _IMAGE_SCALE_V2, NODE_DISPLAY_NAME_MAPPINGS as _IMAGE_SCALE_V2_N
# KJNodes 图像合并两节点（GPL-3.0 衍生，注册名加 HXD 后缀避开原插件冲突）
from .image_concat import NODE_CLASS_MAPPINGS as _IMAGE_CONCAT, NODE_DISPLAY_NAME_MAPPINGS as _IMAGE_CONCAT_N
# KJNodes 图像锐化（GPL-3.0 衍生，rcas/adaptive_usm，注册名加 HXD 后缀隔离）
from .image_sharpen import NODE_CLASS_MAPPINGS as _IMAGE_SHARPEN, NODE_DISPLAY_NAME_MAPPINGS as _IMAGE_SHARPEN_N
# 自研：IMAGE batch 插入/删除帧（配合预览帧拼图把结果图插入序列对比）
from .image_batch_edit import NODE_CLASS_MAPPINGS as _IMAGE_BATCH_EDIT, NODE_DISPLAY_NAME_MAPPINGS as _IMAGE_BATCH_EDIT_N
# KJNodes 模型预览覆盖两节点（GPL-3.0 衍生，含节点内实时画板 + 每步帧 IMAGE 出口；注册名加 HXD 后缀隔离）
from .preview_override import NODE_CLASS_MAPPINGS as _PREVIEW_OVR, NODE_DISPLAY_NAME_MAPPINGS as _PREVIEW_OVR_N
# 自研：预览帧拼图（把逐帧预览图序列排成一张带步号的网格大图）
from .preview_frames_grid import NODE_CLASS_MAPPINGS as _PREVIEW_GRID, NODE_DISPLAY_NAME_MAPPINGS as _PREVIEW_GRID_N
from .save_image_path import NODE_CLASS_MAPPINGS as _SAVE_IMAGE, NODE_DISPLAY_NAME_MAPPINGS as _SAVE_IMAGE_N
from .sketch import NODE_CLASS_MAPPINGS as _SKETCH, NODE_DISPLAY_NAME_MAPPINGS as _SKETCH_N
from .logic import NODE_CLASS_MAPPINGS as _LOGIC, NODE_DISPLAY_NAME_MAPPINGS as _LOGIC_N
from .free_vram import NODE_CLASS_MAPPINGS as _FREE_VRAM, NODE_DISPLAY_NAME_MAPPINGS as _FREE_VRAM_N
# Easy-Use Simple Math（GPL-3.0 衍生，注册名加 HXD 后缀避开原插件冲突）
from .simple_math import NODE_CLASS_MAPPINGS as _SIMPLE_MATH, NODE_DISPLAY_NAME_MAPPINGS as _SIMPLE_MATH_N
# WAS Any Index Switch（MIT 衍生，注册名加 HXD 后缀避开原插件冲突）
from .index_switch import NODE_CLASS_MAPPINGS as _INDEX_SWITCH, NODE_DISPLAY_NAME_MAPPINGS as _INDEX_SWITCH_N
# Impact Pack String Selector（GPL-3.0 衍生，注册名加 HXD 后缀避开原插件冲突）
from .string_selector import NODE_CLASS_MAPPINGS as _STRING_SELECTOR, NODE_DISPLAY_NAME_MAPPINGS as _STRING_SELECTOR_N
# Pixaroma LayoutBoxes 布局交互的 MIT 衍生：画框/编号/描述，输出 boxes 供提示词拼装
from .layout_bbox import NODE_CLASS_MAPPINGS as _LAYOUT_BBOX, NODE_DISPLAY_NAME_MAPPINGS as _LAYOUT_BBOX_N
# 自研：画布背板 / 便签（Nuke Backdrop 风格，纯前端视觉节点 + 状态序列化）
from .backdrop import NODE_CLASS_MAPPINGS as _BACKDROP, NODE_DISPLAY_NAME_MAPPINGS as _BACKDROP_N
from .enum_combo import NODE_CLASS_MAPPINGS as _ENUM, NODE_DISPLAY_NAME_MAPPINGS as _ENUM_N
# Qwen-Image-2.1-viggle-turbo 完整归档（Qwen Research License，非商用）+ HXD 桥接
from .viggle_turbo_bridge import NODE_CLASS_MAPPINGS as _VIGGLE, NODE_DISPLAY_NAME_MAPPINGS as _VIGGLE_N
from .qwen_text_encode import NODE_CLASS_MAPPINGS as _QWEN, NODE_DISPLAY_NAME_MAPPINGS as _QWEN_N
from .h_qwen_prompt_optimizer import NODE_CLASS_MAPPINGS as _H_QWEN_OPT, NODE_DISPLAY_NAME_MAPPINGS as _H_QWEN_OPT_N
# ComfyUI-MOSS-QwenVL-Layout 移植（MIT）：人工画框→Qwen-VL 逐框反推内容/文字样式/主体词，
# 输出通用 JSON + MOSS / Ideogram 4.6 / FLUX 3 Klein Layout 布局 JSON
from .h_box_reverse_prompt import NODE_CLASS_MAPPINGS as _H_BOX_REV, NODE_DISPLAY_NAME_MAPPINGS as _H_BOX_REV_N
from .h_moss_image_layout_prompt import NODE_CLASS_MAPPINGS as _H_MOSS, NODE_DISPLAY_NAME_MAPPINGS as _H_MOSS_N
from .h_layout_prompt import NODE_CLASS_MAPPINGS as _H_LAYOUT, NODE_DISPLAY_NAME_MAPPINGS as _H_LAYOUT_N
# 自研：Qwen llama.cpp 共享引擎池（加载器/卸载节点 + 多节点复用同一引擎实例）
from .qwen_engine import NODE_CLASS_MAPPINGS as _QWEN_ENGINE, NODE_DISPLAY_NAME_MAPPINGS as _QWEN_ENGINE_N
# YouMind 提示词库本地检索：输出风格锚点，接 Qwen 提示词优化器二次改写
from .prompt_library import NODE_CLASS_MAPPINGS as _PROMPT_LIB, NODE_DISPLAY_NAME_MAPPINGS as _PROMPT_LIB_N
from .system_prompt_library import NODE_CLASS_MAPPINGS as _SYS_PROMPT, NODE_DISPLAY_NAME_MAPPINGS as _SYS_PROMPT_N
from .display_any import NODE_CLASS_MAPPINGS as _DISPLAY, NODE_DISPLAY_NAME_MAPPINGS as _DISPLAY_N
from .any_exists import NODE_CLASS_MAPPINGS as _EXISTS, NODE_DISPLAY_NAME_MAPPINGS as _EXISTS_N
from .mask_analyze import NODE_CLASS_MAPPINGS as _MASK_ANALYZE, NODE_DISPLAY_NAME_MAPPINGS as _MASK_ANALYZE_N
# LayerStyle MaskGrow / MaskStroke（MIT 衍生，注册名加 HXD 后缀避开原插件冲突）
from .mask_grow_stroke import NODE_CLASS_MAPPINGS as _MASK_GROW_STROKE, NODE_DISPLAY_NAME_MAPPINGS as _MASK_GROW_STROKE_N
from .image_diff_to_mask import NODE_CLASS_MAPPINGS as _DIFF_MASK, NODE_DISPLAY_NAME_MAPPINGS as _DIFF_MASK_N
from .any_switch import NODE_CLASS_MAPPINGS as _ANY_SWITCH, NODE_DISPLAY_NAME_MAPPINGS as _ANY_SWITCH_N
from .context import NODE_CLASS_MAPPINGS as _CONTEXT, NODE_DISPLAY_NAME_MAPPINGS as _CONTEXT_N
from .power_lora_loader import NODE_CLASS_MAPPINGS as _POWER_LORA, NODE_DISPLAY_NAME_MAPPINGS as _POWER_LORA_N
from .image_folder_counter import NODE_CLASS_MAPPINGS as _FOLDER_COUNT, NODE_DISPLAY_NAME_MAPPINGS as _FOLDER_COUNT_N
# rgthree-comfy Seed 的 MIT 衍生自研版（随机种子节点，前端 web/hxd_seed.js）
from .seed_hxd import NODE_CLASS_MAPPINGS as _SEED_HXD, NODE_DISPLAY_NAME_MAPPINGS as _SEED_HXD_N
# 自研：H_seedVR2 Loader —— 让 SeedVR2 GGUF/safetensors 都能加载成原生 MODEL。
# conditioning 优先读模型目录 safetensors；TE 加速插件（含 .pt）为可选独立插件，
# 需要时把 TE-Speed-SeedVR2 整个目录放回 custom_nodes 即自动被本 loader 发现。
from .h_seedvr2_loader import NODE_CLASS_MAPPINGS as _H_SEEDVR2, NODE_DISPLAY_NAME_MAPPINGS as _H_SEEDVR2_N
# BlockCache-T8 四节点（Apache-2.0，V3 io.ComfyNode → V1 桥接）
from .qwen_blockcache_t8_bridge import NODE_CLASS_MAPPINGS as _T8, NODE_DISPLAY_NAME_MAPPINGS as _T8_N
# T8 一键建链：三个触发器节点（添加节点菜单入口，前端 onNodeCreated 自动建链后自移除）
from .t8_chain_trigger import NODE_CLASS_MAPPINGS as _T8_TRIG, NODE_DISPLAY_NAME_MAPPINGS as _T8_TRIG_N
# Spectrum-MOSS 两节点（GPL-3.0-only）：MOSS-Image 隐状态预测加速，归入 Speed 菜单
from .spectrum_moss_bridge import NODE_CLASS_MAPPINGS as _SPEC_MOSS, NODE_DISPLAY_NAME_MAPPINGS as _SPEC_MOSS_N
# KandinskySR 四节点（GPL-3.0 + MIT）：图像/视频超分，独立 Upscale 菜单
from .kandinsky_sr_bridge import NODE_CLASS_MAPPINGS as _KANDINSKY_SR, NODE_DISPLAY_NAME_MAPPINGS as _KANDINSKY_SR_N
# Kandinsky 超分一键建链：两个触发器节点（添加节点菜单入口，前端 onNodeCreated 自动建链后自移除）
from .kandinsky_chain_trigger import NODE_CLASS_MAPPINGS as _KAND_TRIG, NODE_DISPLAY_NAME_MAPPINGS as _KAND_TRIG_N
# Nuke 风格合成（MIT 衍生：nuke-nodes-comfyui），H_Merge 内嵌画板复用 layoutBBox 手柄
from .h_transform import NODE_CLASS_MAPPINGS as _H_TRANSFORM, NODE_DISPLAY_NAME_MAPPINGS as _H_TRANSFORM_N
from .h_merge import NODE_CLASS_MAPPINGS as _H_MERGE, NODE_DISPLAY_NAME_MAPPINGS as _H_MERGE_N
# Nuke 风格四点透视变形 CornerPin2D（自写 DLT + MIT 衍生重采样），四角手柄挂 H_Merge 画板
from .h_cornerpin import NODE_CLASS_MAPPINGS as _H_CORNERPIN, NODE_DISPLAY_NAME_MAPPINGS as _H_CORNERPIN_N
# 自研：Nuke Shuffle 风格通道重映射（A/B 两路 RGBA 通道拷贝 + 常量 0/1）
from .h_shuffle import NODE_CLASS_MAPPINGS as _H_SHUFFLE, NODE_DISPLAY_NAME_MAPPINGS as _H_SHUFFLE_N
# 自研：Nuke ChannelMerge 的 Alpha 合并内核（A/B 任意输入取 alpha，14 种运算，输出 MASK）
from .h_alpha_merge import NODE_CLASS_MAPPINGS as _H_ALPHA_MERGE, NODE_DISPLAY_NAME_MAPPINGS as _H_ALPHA_MERGE_N
# 自研：Nuke Inpaint 风格按蒙版擦除物体（cv2.inpaint Telea/NS 双算法，零前端）
from .h_inpaint import NODE_CLASS_MAPPINGS as _H_INPAINT, NODE_DISPLAY_NAME_MAPPINGS as _H_INPAINT_N
# 自研：平面全景缝合三件套（对齐/校色/融合，公开算法自研，对标 CaraVR 平面部分）
from .h_image_align import NODE_CLASS_MAPPINGS as _H_ALIGN, NODE_DISPLAY_NAME_MAPPINGS as _H_ALIGN_N
from .h_colour_match import NODE_CLASS_MAPPINGS as _H_CMATCH, NODE_DISPLAY_NAME_MAPPINGS as _H_CMATCH_N
from .h_panorama_blend import NODE_CLASS_MAPPINGS as _H_BLEND, NODE_DISPLAY_NAME_MAPPINGS as _H_BLEND_N
from .h_manual_align import NODE_CLASS_MAPPINGS as _H_MANUAL, NODE_DISPLAY_NAME_MAPPINGS as _H_MANUAL_N
# 自研：TPS 薄板样条非刚性变形对齐（Farneback 光流自动取点 + 手动点优先，对标 C_GlobalWarp）
from .h_deform_warp import NODE_CLASS_MAPPINGS as _H_DEFORM, NODE_DISPLAY_NAME_MAPPINGS as _H_DEFORM_N
# 自研：MediaPipe 人脸关键点 -> H_DeformWarp 对应点 + 脸部蒙版
from .h_face_landmarks import NODE_CLASS_MAPPINGS as _H_FACE_LM, NODE_DISPLAY_NAME_MAPPINGS as _H_FACE_LM_N
# 自研：稠密光流通道导出（对标 Nuke VectorGenerator / SmartVector 的 vector pass）
from .h_flow_pass import NODE_CLASS_MAPPINGS as _H_FLOWPASS, NODE_DISPLAY_NAME_MAPPINGS as _H_FLOWPASS_N
# 自研：UV/位移图变形器（对标 Nuke STMap / C_STMap / IDistort 的 apply，grid_sample GPU）
from .h_stmap import NODE_CLASS_MAPPINGS as _H_STMAP, NODE_DISPLAY_NAME_MAPPINGS as _H_STMAP_N
# 自研：等比 padding 批量图像（替代官方 BatchImagesNode 的 bilinear 拉伸变形）
from .h_image_batch_pad import NODE_CLASS_MAPPINGS as _H_BATCHPAD, NODE_DISPLAY_NAME_MAPPINGS as _H_BATCHPAD_N
# 自研：调色节点集（Nuke Grade/Saturation/Invert/Premult/Glow/Constant/Mirror + PS 色阶/亮度对比度）
from .h_color import NODE_CLASS_MAPPINGS as _H_COLOR, NODE_DISPLAY_NAME_MAPPINGS as _H_COLOR_N
# 自研：分区调色（对标 Nuke ColorCorrect 简化版，四组 gamma/gain 色轮 + 可编辑分区曲线）
from .h_color_correct import NODE_CLASS_MAPPINGS as _H_COLOR_CORRECT, NODE_DISPLAY_NAME_MAPPINGS as _H_COLOR_CORRECT_N
# 自研：曲线调色（master/R/G/B 独立曲线 + 输入图直方图背景）
from .h_curve_grade import NODE_CLASS_MAPPINGS as _H_CURVE_GRADE, NODE_DISPLAY_NAME_MAPPINGS as _H_CURVE_GRADE_N
# 自研：直方图分析（RGB/亮度分箱 + 图表输出，供曲线调色参考）
from .h_histogram_analysis import NODE_CLASS_MAPPINGS as _H_HISTOGRAM, NODE_DISPLAY_NAME_MAPPINGS as _H_HISTOGRAM_N
# 自研：波形图 / 矢量图分析（对标 WAS Image Waveform / Vectorscope，节点内嵌示波器）
from .h_waveform_analysis import NODE_CLASS_MAPPINGS as _H_WAVEFORM, NODE_DISPLAY_NAME_MAPPINGS as _H_WAVEFORM_N
from .h_vectorscope_analysis import NODE_CLASS_MAPPINGS as _H_VECTORSCOPE, NODE_DISPLAY_NAME_MAPPINGS as _H_VECTORSCOPE_N
# 自研：Sigma 重采样（从已有 sigma 推演不同采样步数的候选调度）
from .sigma_resample import NODE_CLASS_MAPPINGS as _SIGMA_RESAMPLE, NODE_DISPLAY_NAME_MAPPINGS as _SIGMA_RESAMPLE_N
# 自研：单图黑底白字标签（与图像拼接标签共用 helpers/image_label.py）
from .h_label import NODE_CLASS_MAPPINGS as _H_LABEL, NODE_DISPLAY_NAME_MAPPINGS as _H_LABEL_N
# 自研：Nuke Text 风格独立文字图层（内置 H_Transform 同款变换 + 字体路径管理）
from .h_text import NODE_CLASS_MAPPINGS as _H_TEXT, NODE_DISPLAY_NAME_MAPPINGS as _H_TEXT_N

NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}
for _m, _n in ((_CROP, _CROP_N), (_INPAINT, _INPAINT_N), (_OUTPAINT, _OUTPAINT_N),
               (_OUTPAINT_CANVAS, _OUTPAINT_CANVAS_N),
               (_IMAGE, _IMAGE_N), (_IMAGE_COMPARE, _IMAGE_COMPARE_N),
               (_IMAGE_SCALE_V2, _IMAGE_SCALE_V2_N),
               (_IMAGE_CONCAT, _IMAGE_CONCAT_N),
               (_IMAGE_SHARPEN, _IMAGE_SHARPEN_N),
               (_IMAGE_BATCH_EDIT, _IMAGE_BATCH_EDIT_N),
               (_PREVIEW_OVR, _PREVIEW_OVR_N),
               (_PREVIEW_GRID, _PREVIEW_GRID_N),
               (_SAVE_IMAGE, _SAVE_IMAGE_N),
               (_SKETCH, _SKETCH_N), (_LOGIC, _LOGIC_N), (_FREE_VRAM, _FREE_VRAM_N),
               (_SIMPLE_MATH, _SIMPLE_MATH_N),
               (_INDEX_SWITCH, _INDEX_SWITCH_N),
               (_STRING_SELECTOR, _STRING_SELECTOR_N),
               (_LAYOUT_BBOX, _LAYOUT_BBOX_N),
               (_BACKDROP, _BACKDROP_N),
               (_ENUM, _ENUM_N), (_VIGGLE, _VIGGLE_N), (_QWEN, _QWEN_N),
               (_H_QWEN_OPT, _H_QWEN_OPT_N),
               (_H_BOX_REV, _H_BOX_REV_N), (_H_MOSS, _H_MOSS_N), (_H_LAYOUT, _H_LAYOUT_N),
               (_QWEN_ENGINE, _QWEN_ENGINE_N),
               (_PROMPT_LIB, _PROMPT_LIB_N),
               (_SYS_PROMPT, _SYS_PROMPT_N), (_DISPLAY, _DISPLAY_N),
               (_EXISTS, _EXISTS_N), (_MASK_ANALYZE, _MASK_ANALYZE_N),
               (_MASK_GROW_STROKE, _MASK_GROW_STROKE_N),
               (_DIFF_MASK, _DIFF_MASK_N), (_ANY_SWITCH, _ANY_SWITCH_N),
               (_CONTEXT, _CONTEXT_N), (_POWER_LORA, _POWER_LORA_N),
               (_FOLDER_COUNT, _FOLDER_COUNT_N), (_SEED_HXD, _SEED_HXD_N),
               (_H_SEEDVR2, _H_SEEDVR2_N), (_T8, _T8_N), (_T8_TRIG, _T8_TRIG_N),
               (_SPEC_MOSS, _SPEC_MOSS_N), (_KANDINSKY_SR, _KANDINSKY_SR_N), (_KAND_TRIG, _KAND_TRIG_N),
               (_H_TRANSFORM, _H_TRANSFORM_N), (_H_MERGE, _H_MERGE_N),
               (_H_CORNERPIN, _H_CORNERPIN_N),
               (_H_SHUFFLE, _H_SHUFFLE_N),
               (_H_ALPHA_MERGE, _H_ALPHA_MERGE_N),
               (_H_INPAINT, _H_INPAINT_N),
               (_H_ALIGN, _H_ALIGN_N), (_H_CMATCH, _H_CMATCH_N), (_H_BLEND, _H_BLEND_N),
               (_H_MANUAL, _H_MANUAL_N), (_H_DEFORM, _H_DEFORM_N),
               (_H_FACE_LM, _H_FACE_LM_N),
               (_H_FLOWPASS, _H_FLOWPASS_N), (_H_STMAP, _H_STMAP_N),
               (_H_BATCHPAD, _H_BATCHPAD_N), (_H_COLOR, _H_COLOR_N),
               (_H_COLOR_CORRECT, _H_COLOR_CORRECT_N), (_H_CURVE_GRADE, _H_CURVE_GRADE_N),
               (_H_HISTOGRAM, _H_HISTOGRAM_N),
               (_H_WAVEFORM, _H_WAVEFORM_N), (_H_VECTORSCOPE, _H_VECTORSCOPE_N),
               (_SIGMA_RESAMPLE, _SIGMA_RESAMPLE_N), (_H_LABEL, _H_LABEL_N),
               (_H_TEXT, _H_TEXT_N)):
    NODE_CLASS_MAPPINGS.update(_m)
    NODE_DISPLAY_NAME_MAPPINGS.update(_n)

# 中文显示名（汉化层）：只覆盖 NODE_DISPLAY_NAME_MAPPINGS，不动注册名。
# 工作流按注册名存储，故已有工作流不受影响；各源文件的英文显示名仍保留。
# 范围：仅自研/移植节点的通用功能描述。第三方品牌与论文名（TE-Speed、T8、
# Sage/Sol Attention、Spectrum、Viggle Turbo Sigmas）保留英文，便于对照上游文档。
_ZH_DISPLAY_NAMES = {
    "AnyExists": "任意值存在",
    "AnyIndexSwitchHXD": "任意索引切换",
    "AnySwitch": "任意开关",
    "BackgroundRemoval": "移除背景",
    "Context": "上下文打包",
    "Crop": "H_Image_Crop",
    "EnumSelector": "枚举选择器",
    "EnumSelectorAdvanced": "枚举选择器（高级）",
    "FreeVRAMHXD": "释放显存（工作流）",
    "ImageCompareHXD": "图像对比",
    "ImageConcatHXD": "图像拼接",
    "ImageConcatMultiHXD": "多图拼接",
    "ImageSharpenHXD": "图像锐化",
    "ImageBatchEditHXD": "图像序列插入/删除帧",
    "ImageDiffToMask": "图像差异转蒙版",
    "ImageFolderCounter": "图片文件夹计数",
    "ImageScaleByAspectRatioV2HXD": "按比例缩放图像 V2",
    "ImageScaleRestoreV2HXD": "还原图像尺寸 V2",
    "InpaintCrop": "H_Inpaint_Crop",
    "InpaintStitch": "H_Inpaint_Stitch",
    "LoadImagePath": "H_Load_Image (path)",
    "MaskAnalyze": "蒙版分析",
    "ModelPreviewOverrideHXD": "模型预览覆盖（实时画板）",
    "GetPreviewOverrideFramesHXD": "获取预览帧（每步 IMAGE）",
    "PreviewFramesGridHXD": "预览帧拼图（网格）",
    "MaskGrowHXD": "蒙版扩张",
    "MaskStrokeHXD": "蒙版描边",
    "OutpaintCanvas": "外扩画布（可视化）",
    "OutpaintStitch": "外扩贴回",
    "PowerLoraLoader": "LoRA 栈加载器",
    "PromptLibrarySearch": "提示词库检索",
    "SystemPromptLibrary": "系统提示词库",
    "QwenTextEncodeNoNegative": "Qwen Image 2.1 文本编码（无负面）",
    "RouteBlocker": "H_Route Blocker",
    "RunTimer": "运行计时器",
    "SaveImagePath": "H_Save_Image (path)",
    "SeedHXD": "随机种子",
    "SimpleMathHXD": "简易数学计算",
    "H_Painter": "H_Painter",
    "StringSelectorHXD": "字符串选择器",
    "Uncrop": "H_Image_Uncrop",
}
NODE_DISPLAY_NAME_MAPPINGS.update(_ZH_DISPLAY_NAMES)

# ComfyUI 1.59 前端"运行所选节点"把 partial_execution_targets 里的数字节点 ID
# 以 number 提交，后端 validate_prompt 用字符串 key 比对 → 误判 prompt_no_outputs。
# 在校验前统一转成字符串；离线导入（smoke test）无 server 时跳过。
from .helpers.prompt_targets import normalize_partial_execution_targets as _normalize_targets
try:
    from server import PromptServer as _PromptServer
    _PromptServer.instance.add_on_prompt_handler(_normalize_targets)
except (ImportError, AttributeError, TypeError):
    pass
