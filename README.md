中文|[English](README_EN.md)
# H_ComfyUI

为提升 ComfyUI 的易用性的自用插件备份仓库，并把常用第三方节点收拢或改造到一起，避免安装大量插件。

## 版本

### v1.8.1
- 实时刷新：H_Saturation / H_BrightnessContrast / H_Levels 等调色节点，新增实时刷新按钮；全节点实时刷新改为跨节点互斥。
- 新增 H_Layout Prompt (清洗/翻译/增强)：多格式布局提示词节点，与 H_MossImageLayoutPrompt 共用清洗 / 英文翻译 / 受控增强管线，不再绑定 MOSS；支持 MOSS-Image、Ideogram 4.6、FLUX 3 Klein Layout 三种目标格式输出，原文 text 字段逐字保留。
- 新增 H_Text：Nuke Text 风格独立文字图层，Pillow 渲染未预乘 RGBA，支持中文字体枚举、换行、对齐、字距行距、描边与阴影；内置与 H_Transform 同名的 2D 变换，format_image 可直接合成到背景并支持多层串行叠加，画板可直接拖动文字位置、缩放与旋转。
- 新增全屏精修窗口：H_Text、H_Merge、H_Image_Crop、H_Inpaint_Crop、H_Painter可通过精修按钮进入独立全屏精修界面，所见即所得（参数表单、可调分栏、实时刷新、Ctrl+左键恢复默认）；统一 Nuke 风格圆环十字操作器（移动 / 单轴缩放 / 45° 等比 / 旋转吸附 / Ctrl 移轴心），排版框与图层变换分离。
- 新增手绘 roto 交互内核：锚点、切线柄、闭合、羽化与快捷键，配公共视图手势（中键 / 空格 / Alt 平移优先、指针锚点滚轮缩放），H_Painter 与 H_Inpaint_Crop 共用。![H_Painter精修](./assets/H_Painter.webp)
- H_Painter新增克隆图像功能，按键盘ctrl偏移画笔克隆图像，按住shift左右拖动鼠标放大缩小画笔。
- H_Qwen 共享引擎加载器 增加 llama-cpp 版本管理：检测新版并提示安装匹配 wheel，支持更新与回退（含本地离线 wheel 留档）。
### v1.7.20
- 子图浮窗 ![子图浮窗](./assets/subgraph+.webp)
- H_Backdrop折叠后再展开可预览覆盖大小 ![H_Backdrop](./assets/H_Backdrop.webp)
### v1.7.13
-  Qwen-Image-2.1-viggle-turbo ViggleSigmas 支持 5/6/7 步切换
- H_SigmaResample 折线图底部新增相邻步长 Δσ 步长带，最大单步跨度自动高亮，可开关显示
- H_Label、图像拼接 / 多图拼接新增「扩展画布」开关，文字标签可改为底部扩展画布、不遮挡原图
- 修复与优化：H_Painter 补洞黑边、mask 与 RGB 模糊内核统一、重启后模糊滑杆同步；H_ColorCorrect 兼容 RGBA 并放宽参数行高；ImageDiffToMask 兼容 RGB / RGBA 混用；
- H_Backdrop 层级排序，解决H_Backdrop的层级遮挡问题
### v1.7.6

- `H_DisplayAny` 新增缓存快照：运行产物写入临时目录并随节点保存，上游断开后仍可读取缓存供给下游（图像组、文本、音频、视频）
- 图像拼接 / 多图拼接每张图下方新增黑色文字标签（可手填或接入提示词），另新增 `H_Label` 单图标签节点
- `H_SigmaResample` 新增「锁定官方线 / 自由拖动」切换，标题按官方步数显示，修正 `sigmas_text` 输出与显示名

### v1.7.0

- 新增 `H_SigmaResample`（Sigma 重采样 · 步数推演）：从已有 sigma 序列推演不同步数的候选调度，节点内折线图显示各步 σ 数值；支持 pchip 保形插值、linear 折线、karras 幂律与 manual 手工模式，手工模式可点击加点、拖动改值与位置、右键删点，手工点以黄色标出，输出 SIGMAS 可直接接 `Sampler Custom Advanced`
- `H_Inpaint_Crop` / `H_Painter` 画板新增快捷键：按住 Shift + 左键左右拖动调整画笔大小（左缩小、右放大）；`H_Painter` 拖动时圆形光标实时显示笔刷范围与当前像素值
- `H_Image_Crop` 切换尺寸模式时实时刷新最终尺寸

### v1.6.0

- 新增 `H_WaveformAnalysis`（波形图分析）与 `H_VectorscopeAnalysis`（矢量图分析）：节点内嵌画布、实时刷新、从输入图真实预览，矢量图锁定 1:1 正方形
- `H_CurveGrade` 曲线调色新增通道链接开关与输出直方图即时预测；`H_HistogramAnalysis` 补 Y 亮度通道
- `H_Save_Image (path)` 追加 WebP 输出，可调 quality 与无损模式（零元数据）

## 安装

找到你的comfyui目录，桌面版通常在
```
C:\Users\%UserName%\AppData\Local\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\custom_nodes
```
把本目录克隆到 `custom_nodes/H_ComfyUI`
```
git clone https://github.com/H-alp/H_ComfyUI.git
```
额外依赖见 `requirements.txt`（`opencv-python`、`scikit-image`）。 
- **安装依赖，桌面版**
```
C:\Users\%UserName%\AppData\Local\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\.venv\Scripts\python.exe  -s -m pip install -r requirements.txt
```
- **便携版**
```
python.exe  -s -m pip install -r requirements.txt
```

或者根据你的ComfyUI的版本去执行：

- Windows：双击 `install_requirements.bat`

- Qwen 提示词优化节点另需 `llama-cpp-python`**wheel 安装来源：[https://github.com/JamePeng/llama-cpp-python/releases](https://github.com/JamePeng/llama-cpp-python/releases)。
```
python.exe  -s -m pip install llama_cpp_python-0.4.3+cu130-cp313-cp313-win_amd64.whl
```
## 节点简介

![](./assets/image02.png)

### 🎬 合成（HXD/🎬 Composite）

| 节点名              | 说明                                             |
| ---------------- | ---------------------------------------------- |
| H_Image_Crop     | 按比例/像素裁剪图片，节点内嵌画板，接图即裁，切换尺寸模式实时更新最终尺寸          |
| H_Inpaint_Crop   | 局部重绘裁剪，内嵌蒙版画板，根据画笔裁剪，裁剪可手动调整；Shift + 左右拖动调画笔大小 |
| H_Inpaint_Stitch | 把重绘结果贴回原图，支持校色                                 |
| H_Image_Uncrop   | 按原始尺寸还原外补/裁剪图，同样支持校色                           |
| 外扩画布（可视化）        | 外补画布可视化版，节点内随意扩图                               |
| 外扩贴回             | 外补结果贴回原图                                       |
| 预览帧拼图（网格）        | 把逐帧序列排成带步号的9宫格式大图，一次保存存全部拼图                    |
| 图像拼接             | 图像拼接，IMAGE/MASK 皆可                             |
| 多图拼接             | 多图拼接，按钮动态增减输入槽                                 |
| 按比例缩放图像 V2       | 按比例缩放，三种 fit、向上取整、输出原始尺寸                       |
| 还原图像尺寸 V2        | 按原始尺寸还原                                        |
| H_Merge          | Nuke 风格合成（A/B 通道运算 + 内嵌画板）                     |
| H_Transform      | Nuke 风格二维变换（平移/缩放/旋转/过滤）                       |
| H_CornerPin      | Nuke 风格四点透视变形，四角手柄挂 H_Merge 画板                 |
| H_Shuffle        | Nuke Shuffle 风格通道重映射（A/B 两路 RGBA 拷贝 + 常量 0/1）  |
| H_Premult        | 预乘/解预乘 Alpha                                   |
| H_Mirror         | 镜像翻转                                           |
| H_Text           | Nuke 风格的文本节点                                   |


### 🖼️ 图像（HXD/🖼️ Image）

| 节点名                 | 说明                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| H_Load_Image (path) | 按绝对路径加载任意位置图片，内嵌目录浏览器（📁），可调取单图也可调取图像组                                                                            |
| H_Save_Image (path) | 按绝对路径往任意位置保存图片，如果路径中写明文件名将覆盖图像。可设置前缀进行增序列不覆盖。可选提示词入口把提示词写入图像元数据。支持 PNG/EXR/AVIF/JPG/WebP 输出，WebP 可调 quality 与无损模式 |
| 图像序列插入/删除帧          | 在图像组里插入或删除帧                                                                                                       |
| 图片文件夹计数             | 统计文件夹图片张数                                                                                                         |
| 图像对比                | A/B 两图叠加，鼠标推拉滑杆对比；A/B 输出口原样透传，可继续接下游                                                                              |
| H_Painter           | 节点内嵌标注画板，可画标记也可画蒙版；Shift + 左右拖动调画笔大小                                                                              |
| H_Label             | 为图像下方添加文字标签节点                                                                                                     |

### 🎭 蒙版（HXD/🎭 Mask）

| 节点名          | 说明                                                  |
| ------------ | --------------------------------------------------- |
| 移除背景         | 用本地 BiRefNet 模型去除背景，也可输出蒙版                          |
| 蒙版分析         | 量取遮罩有效区并按四边百分比扩缩，输出矩形遮罩与尺寸/中心                       |
| 图像差异转蒙版      | 两图差异取阈值生成遮罩，带小区域过滤与羽化                               |
| 蒙版扩张         | 蒙版扩张/收缩（可负向）与模糊                                     |
| 蒙版描边         | 用外轮廓减内轮廓生成环形描边                                      |
| H_alphaMerge | Nuke ChannelMerge 的 Alpha 合并内核（14 种运算 + mix + mask） |
| H_Inpaint    | Nuke Inpaint 风格按蒙版擦除物体                              |

### 🎨 调色（HXD/🎨 Color）

| 节点名                  | 说明                       |
| -------------------- | ------------------------ |
| H_Grade              | Nuke Grade风格调试节点带色轮浮点值调整 |
| H_Saturation         | Nuke Saturation 风格饱和度调整  |
| H_Levels             | Photoshop 风格色阶           |
| H_BrightnessContrast | Photoshop 风格亮度对比度        |
| H_Invert             | 反相                       |
| H_Constant           | 纯色底板图                    |
| H_ColorCorrect       | Nuke ColorCorrect 风格分区调色：master/shadow/midtone/highlight 四组 gamma/gain 色轮 + Bezier 分区曲线 |
| H_CurveGrade         | 曲线调色：master/R/G/B 四条曲线，支持通道链接、输入/输出直方图背景与实时刷新 |
| H_HistogramAnalysis  | 直方图分析：RGB/亮度分箱统计，节点内嵌直方图与图表输出 |
| H_WaveformAnalysis   | 波形图分析：RGB 三通道波形，节点内嵌画布与实时刷新 |
| H_VectorscopeAnalysis | 矢量图分析：Rec.709 Cb/Cr 矢量示波器，节点内嵌画布与实时刷新 |
生成后直接做后期
![Post-processing_AdjustingSharpening](./workflows/Moss_inpaint_局部内绘.jpg)

### ✨ 滤镜（HXD/✨ Filter）

| 节点名            | 说明                  |
| -------------- | ------------------- |
| H_GaussianBlur | 高斯模糊                |
| H_Defocus      | Nuke Defocus 风格散焦模糊 |
| H_Glow         | 辉光                  |
| 图像锐化           | 图像锐化                |

### 📝 提示词（HXD/📝 Prompt）

| 节点名                            | 说明                                                                |
| ------------------------------ | ----------------------------------------------------------------- |
| 提示词库检索                         | 从 YouMind 2.3 等地移植上万条真提示词，可检索摄影风格描述，无需联网                          |
| 系统提示词库                         | 移植wns总系统提示词并制作加载器，本地快照 139 份                                      |
| H_QwenPromptOptimizer          | 图像反推、提示词优化器增强版                                                    |
| H_Box Reverse Prompt (Qwen-VL) | 根据H_layoutBBox 绘制的框来进行反推图像                                        |
| H_MossImageLayoutPrompt        | MOSS 图像布局提示词翻译与清洗                                                 |
| H_layoutBBox 布局框               | 可画框定位写描述的画布布局框制作节点                                                |
| H_Layout Prompt (清洗/翻译/增强)     | 不再绑定 MOSS；支持 MOSS-Image、Ideogram 4.6、FLUX 3 Klein Layout 三种目标格式输出 |

根据画框进行精确反推
![根据画框进行精确反推](./assets/image05.png)

### 🔀 逻辑与流程（HXD/🔀 Logic & Flow）

| 节点名                                | 说明                                               |
| ---------------------------------- | ------------------------------------------------ |
| 运行计时器                              | 运行计时器，显示 `00:00:00`，带两枚显存释放与模型卸载按钮               |
| 释放显存（工作流）                          | 可接入工作流来清除显存与模型卸载`                                |
| 简易数学计算                             | 字符串公式计算，输出 int/float/bool                        |
| 随机种子                               | 每次随机 / 自增 / 自减 / 固定，特殊值提交前替换并写回元数据（原节点来自rgthree） |
| 任意索引切换                             | 按索引选一路，只求值选中分支                                   |
| 字符串选择器                             | 按行或 `#` 分段，取模循环选一段                               |
| 任意开关                               | 取第一个非空输入原样输出，动态输入槽                               |
| 任意值存在                              | 判断任意输入是否非空并透传                                    |
| H_Route Blocker                    | 按开关阻断线路                                          |
| 上下文打包                              | 把 model/clip/vae 等打成上下文包并拆回九路输出                  |
| H_DisplayAny                       | 按类型预览图像/音频/视频/文字并原样透传                            |
| 枚举选择器 / 枚举选择器（高级）                  | 枚举选择，下拉随定义动态刷新                                   |
| Qwen Image 2.1 文本编码（无负面）           | 官方 Qwen 文本编码，去掉负面编码,cfg为1时可用                              |
| Qwen-Image-2.1 Viggle Turbo Sigmas | Viggle的6步 sigmas                                  |
| H_Backdrop                         | 画板背景填写说明与画布整理                                    |
| 模型预览覆盖（实时画板）                       | 采样时抓每步潜变量成实时画板，可选 tiny VAE 真实解码；含隐藏帧出口           |
| 获取预览帧（每步 IMAGE）                    | 采样后取出逐帧预览序列（噪点→各步→最终图），输出 IMAGE batch            |
| H_SigmaResample                       | Sigma 重采样（步数推演）：节点内折线与数值图表，支持 pchip/linear/karras/manual 模式与手工加点编辑 |

**H_Backdrop**
![H_Backdrop](./assets/image03.png)

### 🦙 加载器（HXD/🦙 Loaders）

| 节点名                                         | 说明                                              |
| ------------------------------------------- | ----------------------------------------------- |
| H_Qwen 共享引擎加载器                              | Qwen 引擎加载器（多节点共享一份引擎）                           |
| H_Qwen 卸载共享引擎                               | Qwen 引擎卸载                                       |
| H_seedVR2 Loader                            | seedVR2 加载器，可加载 gguf                            |
| LoRA 栈加载器                                   | 一个节点叠加多条 LoRA；点「+ 选择 LoRA」打开选择器，列表按模型目录分层缩进、可折叠 |
| Qwen-Image-2.1 Viggle Turbo LoRA (unmerged) | Qwen-Image-2.1 Viggle Turbo LoRA的专用加载器          |

### ⚡ T8 加速（HXD/⚡ Speed/Qwen2.1（T8））

BlockCache-T8（Apache-2.0）：

| 节点名                                | 说明                |
| ---------------------------------- | ----------------- |
| 创建 T8 节点链 · 保守组合（推荐）               | 可创建T8节点链          |
| 创建 T8 节点链 · Sage 组合                | 可创建T8节点链          |
| Qwen Image 2.1 Block Cache (T8)    | Block Cache 加速    |
| Qwen Image 2.1 Sage Attention (T8) | Sage Attention 加速 |
| Qwen Image 2.1 Sol Attention (T8)  | Sol Attention 加速  |
| Qwen Image 2.1 Spectrum (T8)       | Spectrum 加速       |

### ⚡ Spectrum MOSS（HXD/⚡ Speed/Spectrum MOSS）

Spectrum-MOSS（GPL-3.0-only）：MOSS-Image 隐状态预测加速，自动识别 ER-SDE：

| 节点名 | 说明 |
|---|---|
| Spectrum MOSS-Image (Manual) | 手动指定预热与预测窗口 |
| Spectrum MOSS-Image (Adaptive) | 按预测误差自适应调度 |

两个节点都有「预设」下拉：`25步 / er_sde`（默认，warmup 5 / guard 4 / max 1）、`50步 / Euler`（warmup 8 / guard 8 / max 2）、`自定义`。选预设会联动填入对应参数；手动改任一参数后自动切回「自定义」。预设只做前端填值，实际计算读取各参数当前值。

### 🔍 放大（HXD/🔍 Upscale）

KandinskySR（GPL-3.0，含 kandinskylab MIT 部分）：图像 / 视频超分，模型权重需自行下载：

| 节点名                            | 说明                            |
| ------------------------------ | ----------------------------- |
| 创建 Kandinsky 图像超分链             | 可创建图像放大节点链                    |
| 创建 Kandinsky 视频超分链             | 可创建视频放大节点链                    |
| Load Kandinsky Image SR Model  | 加载 ImageSR 2.0 模型（x2 / x4）    |
| Kandinsky Image SR Upscale     | 图像超分                          |
| Load Kandinsky Video SR Models | 加载 VSR 2.0 DiT / KVAE / 潜变量超分 |
| Kandinsky Video SR Upscale     | 视频超分（x2 / x2.25 / x4）         |
模型下载：https://huggingface.co/PedroMarinhoDev/Kandinsky-SR-ComfyUI/tree/main

### 🧪 Beta（HXD/🧪 Beta）

实验节点，正在建设中：

| 节点名 | 说明 |
|---|---|
| H_ColourMatch | 平面全景校色匹配 |
| H_DeformWarp | TPS 薄板样条非刚性变形对齐 |
| H_FaceLandmarks | MediaPipe 人脸关键点 |
| H_FlowPass | 稠密光流通道导出 |
| H_ImageAlign | 平面全景对齐 |
| H_ImageBatchPad | 等比 padding 批量图像 |
| H_ManualAlign | 手动打点对齐 |
| H_PanoramaBlend | 平面全景融合 |
| H_STMap | UV/位移图变形器 |

## 模型下载工具

复制HuggingFace 模型文件链接，双击 `down/监听剪贴板下载.bat`即自动下载。
- 在 `down/` 目录独立运行；程序自动读取本机 v2rayN 代理端口和已登录的 HF token，断点续传、断线自动重试、下完核对文件大小
- 命令行单文件：`python hf_downloader.py "模型网页地址"`；只看仓库文件列表：`python hf_downloader.py 组织名/仓库名`
- 默认落点为脚本所在目录（`down/`），并按模型子目录自动归位；要指定目录加 `--dir "目标目录"`。把 bat 复制到插件目录外使用时，下载会落到 bat 所在目录
## 来源与许可证

移植/衍生节点均保留原许可证声明，全文见 `licenses/`；数据与许可来源另见 `prompt_data/来源与许可.md`、`system_prompts/来源与许可.md`。

| 来源项目 | GitHub | 许可证 | 本副本处理 |
|---|---|---|---|
| Goohaitools-comfyui | [goohai/Goohaitools-comfyui](https://github.com/goohai/Goohaitools-comfyui) | GPL-3.0 | 节点/前端衍生，注册名与事件命名空间隔离 |
| ComfyUI-KJNodes | [kijai/ComfyUI-KJNodes](https://github.com/kijai/ComfyUI-KJNodes) | GPL-3.0 | 图像合并 / 锐化 / 预览覆盖等衍生，含 tiny VAE / LTX 预览抽取；Set/Get 连线菜单、节点插入（按住 Ctrl，可在设置改 Alt/Shift）、抖动断连（默认关闭）前端交互 |
| ComfyUI-Impact-Pack | [ltdrdata/ComfyUI-Impact-Pack](https://github.com/ltdrdata/ComfyUI-Impact-Pack) | GPL-3.0 | `StringSelectorHXD` 衍生 |
| ComfyUI 官方 | [comfyanonymous/ComfyUI](https://github.com/comfyanonymous/ComfyUI) | GPL-3.0 | 核心逻辑衍生 |
| WAS Node Suite | [WASasquatch/was-node-suite-comfyui](https://github.com/WASasquatch/was-node-suite-comfyui) | MIT | `AnyIndexSwitchHXD` 衍生，含系统提示词快照 |
| ComfyUI_LayerStyle | [chflame163/ComfyUI_LayerStyle](https://github.com/chflame163/ComfyUI_LayerStyle) | MIT | 缩放 / MaskGrow / MaskStroke 衍生 |
| rgthree-comfy | [rgthree/rgthree-comfy](https://github.com/rgthree/rgthree-comfy) | MIT | `AnySwitch` / `Context` / `SeedHXD` 衍生 |
| YouMind ai-image-prompts-skill | [YouMind-OpenLab/ai-image-prompts-skill](https://github.com/YouMind-OpenLab/ai-image-prompts-skill) | MIT | 提示词库本地快照 |
| ComfyUI-GGUF-Qwen3VL-TE | [pottokao-dotcom/ComfyUI-GGUF-Qwen3VL-TE](https://github.com/pottokao-dotcom/ComfyUI-GGUF-Qwen3VL-TE) | Apache-2.0 | `qwen3vl_te_patch.py`，无新节点补丁 |
| BlockCache-T8 | [T8mars/Comfyui-Qwen-Image-2.1-BlockCache-T8](https://github.com/T8mars/Comfyui-Qwen-Image-2.1-BlockCache-T8) | Apache-2.0 | 源码搬入 + V3→V1 桥接；许可证见 `licenses/BlockCache-T8-LICENSE.txt`，上游 MIT 归属见 `nodes/qwen_blockcache_t8/NOTICE.md` |
| ComfyUI-Spectrum-MOSS | [Rkkss/ComfyUI-Spectrum-MOSS](https://github.com/Rkkss/ComfyUI-Spectrum-MOSS) | GPL-3.0-only | 两节点源码搬入 + 菜单归到 Speed；许可证见 `licenses/ComfyUI-Spectrum-MOSS-LICENSE.txt` |
| ComfyUI-KandinskySR | [PedroMarinhoDev/ComfyUI-KandinskySR](https://github.com/PedroMarinhoDev/ComfyUI-KandinskySR) | GPL-3.0（含 kandinskylab MIT 部分） | 四节点源码搬入 + V3→V1 桥接、独立 Upscale 菜单；许可证与归属见 `licenses/ComfyUI-KandinskySR-*` |

## 文档

- `README.md`：本说明（安装、节点分类、来源与许可证）
- `LICENSE`：本插件整体许可（GPL-3.0 全文）；上游各节点许可见 `licenses/`
- `prompt_data/来源与许可.md`、`system_prompts/来源与许可.md`：数据许可来源
