[中文](README.md)|English
# H_ComfyUI

A personal backup repository for ComfyUI custom nodes to make ComfyUI easier to use, bringing together commonly used third-party nodes and adapted versions in one place so you don't need to install many separate plugins.

## Versions

### v1.8.1
- Live refresh: color grading nodes such as H_Saturation, H_BrightnessContrast, and H_Levels gain a live refresh button; live refresh across all nodes is now mutually exclusive between nodes.
- Added H_Layout Prompt (Cleanup / Translation / Enhancement): a multi-format layout prompt node sharing the cleanup / English translation / controlled enhancement pipeline with H_MossImageLayoutPrompt, no longer tied to MOSS; supports MOSS-Image, Ideogram 4.6, and FLUX 3 Klein Layout output formats, preserving the original `text` field verbatim.
- Added H_Text: a standalone Nuke Text-style text layer rendered with Pillow as unpremultiplied RGBA, with Chinese font enumeration, line wrapping, alignment, letter/line spacing, outline and shadow; includes the same 2D transform knobs as H_Transform, can be composited directly onto a background via `format_image` with multi-layer serial stacking, and supports dragging, scaling, and rotating the text directly on the canvas.
- Added a full-screen refine window: H_Text, H_Merge, H_Image_Crop, H_Inpaint_Crop, and H_Painter can enter a dedicated full-screen refine interface via the refine button, with WYSIWYG editing (parameter form, adjustable split panes, live refresh, Ctrl + left-click to restore defaults); unified Nuke-style ring-and-cross operator (move / single-axis scale / 45° uniform scale / snapping rotation / Ctrl to move the pivot), with layout box and layer transform kept separate.
- Added a hand-drawn roto interaction kernel: anchors, tangent handles, closing, feathering, and keyboard shortcuts, plus shared view gestures (middle mouse / Space / Alt pan first, pointer-anchored wheel zoom), shared by H_Painter and H_Inpaint_Crop. ![H_Painter Refine](./assets/H_Painter.webp)
- H_Painter adds image cloning: hold Ctrl to clone with the brush, hold Shift and drag the mouse left/right to resize the brush.
- H_Qwen Shared Engine Loader adds llama-cpp version management: detects newer versions and prompts to install a matching wheel, with update and rollback support (including a local offline wheel archive).

### v1.7.20
- Subgraph floating panel ![Subgraph floating panel](./assets/subgraph+.webp)
- H_Backdrop: preview the covered area before unfolding ![H_Backdrop](./assets/H_Backdrop.webp)

### v1.7.13
- `ViggleSigmas` from Qwen-Image-2.1-viggle-turbo supports switching between 5 / 6 / 7 steps
- `H_SigmaResample` adds a step-size band (Δσ between adjacent points) below the line chart, automatically highlights the largest single step, and can be toggled on/off
- `H_Label`, Image Concat, and Multi-Image Concat add an "Expand Canvas" toggle, so text labels can be placed on an expanded bottom canvas instead of covering the original image
- Fixes and improvements: `H_Painter` black edge in hole filling, unified blur kernel for mask and RGB, blur slider sync after restart; `H_ColorCorrect` RGBA compatibility and roomier parameter rows; `ImageDiffToMask` compatibility with mixed RGB / RGBA inputs
- Fixed H_Backdrop layer overlap issues

### v1.7.6

- `H_DisplayAny` adds cache snapshots: execution outputs are written to a temporary directory and saved with the node, so if the upstream connection is removed the cached data can still feed downstream nodes (image batches, text, audio, video)
- Image Concat / Multi-Image Concat now add a black text label below each image (manual entry or prompt input), plus a new `H_Label` node for labeling a single image
- `H_SigmaResample` adds a "Lock to Official Curve / Free Drag" toggle, displays the title using the official step count, and fixes the `sigmas_text` output and display name

### v1.7.0

- Added `H_SigmaResample` (Sigma Resampling · Step Extrapolation): derives candidate schedules for different step counts from an existing sigma sequence, with an in-node line chart showing the σ value of each step; supports pchip shape-preserving interpolation, linear, karras power-law, and manual mode; in manual mode you can click to add points, drag to change values and positions, and right-click to delete points, with manual points highlighted in yellow; the SIGMAS output connects directly to `Sampler Custom Advanced`
- `H_Inpaint_Crop` / `H_Painter` canvases add a shortcut: hold Shift + left-drag left/right to resize the brush (left smaller, right larger); while dragging, `H_Painter` shows a circular cursor with the live brush size and pixel value
- `H_Image_Crop` now refreshes the final dimensions in real time when switching size modes

### v1.6.0

- Added `H_WaveformAnalysis` (Waveform Analysis) and `H_VectorscopeAnalysis` (Vectorscope Analysis): embedded canvas, live refresh, true preview from the input image; vectorscope locked to a 1:1 square
- `H_CurveGrade` adds a channel-link toggle and instant output histogram prediction; `H_HistogramAnalysis` adds a Y luma channel
- `H_Save_Image (path)` adds WebP output with adjustable quality and lossless mode (zero metadata)

## Installation

Locate your ComfyUI directory; for the desktop version it is usually:
```
C:\Users\%UserName%\AppData\Local\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\custom_nodes
```
Clone this repository into `custom_nodes/H_ComfyUI`
```
git clone https://github.com/H-alp/H_ComfyUI.git
```
Additional dependencies are listed in `requirements.txt` (`opencv-python`, `scikit-image`).
- **Install dependencies — Desktop version**
```
C:\Users\%UserName%\AppData\Local\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\.venv\Scripts\python.exe  -s -m pip install -r requirements.txt
```
- **Portable version**
```
python.exe  -s -m pip install -r requirements.txt
```

Or run according to your ComfyUI version:

- Windows: double-click `install_requirements.bat`

- The Qwen prompt optimizer node additionally requires `llama-cpp-python` **wheel source: [https://github.com/JamePeng/llama-cpp-python/releases](https://github.com/JamePeng/llama-cpp-python/releases)**.
```
python.exe  -s -m pip install llama_cpp_python-0.4.3+cu130-cp313-cp313-win_amd64.whl
```

## Node Overview

![](./assets/image02.png)

### 🎬 Compositing (HXD/🎬 Composite)

| Node | Description |
| --- | --- |
| H_Image_Crop | Crop images by ratio or pixels, with an embedded canvas; crops as soon as an image is connected, and updates final dimensions in real time when switching size modes |
| H_Inpaint_Crop | Inpainting crop with an embedded mask canvas; crops based on the brush, with manually adjustable crop area; Shift + left/right drag to resize the brush |
| H_Inpaint_Stitch | Stitch the inpainted result back into the original image, with color matching |
| H_Image_Uncrop | Restore an outpainted/cropped image to its original dimensions, with color matching as well |
| Expand Canvas (外扩画布（可视化）) | Visual outpainting canvas; expand the image freely inside the node |
| Outpaint Stitch (外扩贴回) | Stitch the outpainted result back into the original image |
| Preview Frame Grid (预览帧拼图（网格）) | Arrange a frame sequence into a 3×3-style grid with step numbers; save all grids in one go |
| Image Concat (图像拼接) | Concatenate images, supports IMAGE and MASK |
| Multi-Image Concat (多图拼接) | Concatenate multiple images, with buttons to dynamically add/remove input slots |
| Scale Image by Ratio V2 (按比例缩放图像 V2) | Scale by ratio, three fit modes, round up, output original dimensions |
| Restore Image Size V2 (还原图像尺寸 V2) | Restore to original dimensions |
| H_Merge | Nuke-style merge (A/B channel operations + embedded canvas) |
| H_Transform | Nuke-style 2D transform (translate/scale/rotate/filter) |
| H_CornerPin | Nuke-style four-point perspective warp; corner handles attach to the H_Merge canvas |
| H_Shuffle | Nuke Shuffle-style channel remapping (A/B RGBA copies + constants 0/1) |
| H_Premult | Premultiply / unpremultiply Alpha |
| H_Mirror | Mirror flip |
| H_Text | Nuke-style text node |

### 🖼️ Image (HXD/🖼️ Image)

| Node | Description |
| --- | --- |
| H_Load_Image (path) | Load an image from any absolute path, with an embedded directory browser (📁); loads a single image or an image batch |
| H_Save_Image (path) | Save an image to any absolute path; specifying a filename in the path overwrites the image. Set a prefix for numbered output without overwriting. Optional prompt input writes the prompt into image metadata. Supports PNG/EXR/AVIF/JPG/WebP output, with adjustable quality and lossless mode for WebP |
| Insert/Delete Frame in Image Sequence (图像序列插入/删除帧) | Insert or delete frames in an image batch |
| Image Folder Count (图片文件夹计数) | Count images in a folder |
| Image Compare (图像对比) | Overlay A/B images and scrub a slider to compare; A/B outputs pass through unchanged for downstream use |
| H_Painter | Embedded annotation canvas for drawing marks or masks; Shift + left/right drag to resize the brush |
| H_Label | Add a text label below an image |

### 🎭 Mask (HXD/🎭 Mask)

| Node | Description |
| --- | --- |
| Remove Background (移除背景) | Remove background with a local BiRefNet model, can also output a mask |
| Mask Analysis (蒙版分析) | Measure the active area of a mask and expand/shrink it by percentage on each edge; outputs a rectangular mask with size/center |
| Image Difference to Mask (图像差异转蒙版) | Threshold the difference between two images to generate a mask, with small-region filtering and feathering |
| Mask Grow (蒙版扩张) | Grow/shrink (negative values allowed) and blur a mask |
| Mask Stroke (蒙版描边) | Generate a ring stroke by subtracting the inner contour from the outer contour |
| H_alphaMerge | Nuke ChannelMerge-style Alpha merge kernel (14 operations + mix + mask) |
| H_Inpaint | Nuke Inpaint-style object removal by mask |

### 🎨 Color Grading (HXD/🎨 Color)

| Node | Description |
| --- | --- |
| H_Grade | Nuke Grade-style grading node with floating-point color wheel adjustments |
| H_Saturation | Nuke Saturation-style saturation adjustment |
| H_Levels | Photoshop-style levels |
| H_BrightnessContrast | Photoshop-style brightness/contrast |
| H_Invert | Invert |
| H_Constant | Solid-color backdrop image |
| H_ColorCorrect | Nuke ColorCorrect-style zone grading: four gamma/gain color wheel groups (master/shadow/midtone/highlight) + Bezier zone curves |
| H_CurveGrade | Curve grading: master/R/G/B curves with channel linking, input/output histogram background and live refresh |
| H_HistogramAnalysis | Histogram analysis: RGB/luma binned statistics, embedded histogram and chart output |
| H_WaveformAnalysis | Waveform analysis: RGB three-channel waveform, embedded canvas and live refresh |
| H_VectorscopeAnalysis | Vectorscope analysis: Rec.709 Cb/Cr vectorscope, embedded canvas and live refresh |

Color grading and sharpening for post-processing
![Post-processing_AdjustingSharpening](./workflows/Moss_inpaint_局部内绘.jpg)

### ✨ Filters (HXD/✨ Filter)

| Node | Description |
| --- | --- |
| H_GaussianBlur | Gaussian blur |
| H_Defocus | Nuke Defocus-style defocus blur |
| H_Glow | Glow |
| Image Sharpen (图像锐化) | Image sharpening |

### 📝 Prompts (HXD/📝 Prompt)

| Node | Description |
| --- | --- |
| Prompt Library Search (提示词库检索) | Over ten thousand real prompts ported from YouMind 2.3 and other sources; search photography-style descriptions offline |
| System Prompt Library (系统提示词库) | Ported wns system prompts with a loader; 139 local snapshots |
| H_QwenPromptOptimizer | Enhanced image reverse prompting and prompt optimizer |
| H_Box Reverse Prompt (Qwen-VL) | Reverse prompt an image using boxes drawn by H_layoutBBox |
| H_MossImageLayoutPrompt | Translation and cleanup of MOSS image layout prompts |
| H_layoutBBox 布局框 | Canvas layout-box node for drawing boxes to locate and describe regions |
| H_Layout Prompt (Cleanup / Translation / Enhancement) | No longer tied to MOSS; outputs MOSS-Image, Ideogram 4.6, and FLUX 3 Klein Layout formats |

Precise reverse prompting from drawn boxes
![根据画框进行精确反推](./assets/image05.png)

### 🔀 Logic & Flow (HXD/🔀 Logic & Flow)

| Node | Description |
| --- | --- |
| Run Timer (运行计时器) | Runtime timer showing `00:00:00`, with two buttons for freeing VRAM and unloading models |
| Free VRAM (Workflow) (释放显存（工作流）) | Can be placed in a workflow to clear VRAM and unload models |
| Simple Math (简易数学计算) | Evaluate string formulas, output int/float/bool |
| Random Seed (随机种子) | Random / increment / decrement / fixed each run; special values are replaced before submission and written back to metadata (original node from rgthree) |
| Any Index Switch (任意索引切换) | Select one branch by index; only the selected branch is evaluated |
| String Selector (字符串选择器) | Split by line or `#`, cycle through segments with modulo |
| Any Switch (任意开关) | Pass through the first non-empty input; dynamic input slots |
| Any Value Present (任意值存在) | Check whether any input is non-empty and pass it through |
| H_Route Blocker | Block a connection with a switch |
| Context Pack (上下文打包) | Pack model/clip/vae etc. into a context bundle and unpack into nine outputs |
| H_DisplayAny | Preview images/audio/video/text by type and pass through unchanged |
| Enum Selector / Enum Selector (Advanced) (枚举选择器 / 枚举选择器（高级）) | Enum selection with dropdown refreshed dynamically from definitions |
| Qwen Image 2.1 Text Encoding (No Negative) (Qwen Image 2.1 文本编码（无负面）) | Official Qwen text encoding with negative encoding removed; usable when cfg is 1 |
| Qwen-Image-2.1 Viggle Turbo Sigmas | Viggle 5 / 6 / 7-step sigmas |
| H_Backdrop | Background canvas for writing notes and organizing the graph |
| Model Preview Override (Live Canvas) (模型预览覆盖（实时画板）) | Capture each sampling step's latents into a live canvas, with optional tiny VAE true decoding; includes a hidden frame output |
| Get Preview Frames (Per-Step IMAGE) (获取预览帧（每步 IMAGE）) | Extract the per-step preview sequence after sampling (noise → steps → final image), outputs an IMAGE batch |
| H_SigmaResample | Sigma resampling (step extrapolation): in-node line chart with numeric values, supports pchip/linear/karras/manual modes and manual point editing |

**H_Backdrop**
![H_Backdrop](./assets/image03.png)

### 🦙 Loaders (HXD/🦙 Loaders)

| Node | Description |
| --- | --- |
| H_Qwen Shared Engine Loader (H_Qwen 共享引擎加载器) | Qwen engine loader (one engine shared across multiple nodes) |
| H_Qwen Unload Shared Engine (H_Qwen 卸载共享引擎) | Unload the Qwen engine |
| H_seedVR2 Loader | seedVR2 loader, supports gguf |
| LoRA Stack Loader (LoRA 栈加载器) | Stack multiple LoRAs in one node; click "+ 选择 LoRA" to open the selector, list is hierarchically indented by model folder and collapsible |
| Qwen-Image-2.1 Viggle Turbo LoRA (unmerged) | Dedicated loader for Qwen-Image-2.1 Viggle Turbo LoRA |

### ⚡ T8 Acceleration (HXD/⚡ Speed/Qwen2.1（T8）)

BlockCache-T8 (Apache-2.0):

| Node | Description |
| --- | --- |
| Create T8 Node Chain · Conservative Combo (Recommended) (创建 T8 节点链 · 保守组合（推荐）) | Creates a T8 node chain |
| Create T8 Node Chain · Sage Combo (创建 T8 节点链 · Sage 组合) | Creates a T8 node chain |
| Qwen Image 2.1 Block Cache (T8) | Block Cache acceleration |
| Qwen Image 2.1 Sage Attention (T8) | Sage Attention acceleration |
| Qwen Image 2.1 Sol Attention (T8) | Sol Attention acceleration |
| Qwen Image 2.1 Spectrum (T8) | Spectrum acceleration |

### ⚡ Spectrum MOSS (HXD/⚡ Speed/Spectrum MOSS)

Spectrum-MOSS (GPL-3.0-only): MOSS-Image hidden-state prediction acceleration, automatically detects ER-SDE:

| Node | Description |
| --- | --- |
| Spectrum MOSS-Image (Manual) | Manually specify warmup and prediction windows |
| Spectrum MOSS-Image (Adaptive) | Adaptive scheduling based on prediction error |

Both nodes have a "Preset" dropdown: `25 steps / er_sde` (default, warmup 5 / guard 4 / max 1), `50 steps / Euler` (warmup 8 / guard 8 / max 2), and `Custom`. Selecting a preset fills in the matching parameters; manually editing any parameter switches back to `Custom`. Presets only populate the frontend fields — actual computation reads the current value of each parameter.

### 🔍 Upscale (HXD/🔍 Upscale)

KandinskySR (GPL-3.0, including kandinskylab MIT parts): image / video super-resolution; download model weights yourself:

| Node | Description |
| --- | --- |
| Create Kandinsky Image SR Chain (创建 Kandinsky 图像超分链) | Creates an image upscaling node chain |
| Create Kandinsky Video SR Chain (创建 Kandinsky 视频超分链) | Creates a video upscaling node chain |
| Load Kandinsky Image SR Model | Load the ImageSR 2.0 model (x2 / x4) |
| Kandinsky Image SR Upscale | Image super-resolution |
| Load Kandinsky Video SR Models | Load VSR 2.0 DiT / KVAE / latent super-resolution models |
| Kandinsky Video SR Upscale | Video super-resolution (x2 / x2.25 / x4) |

Model download: https://huggingface.co/PedroMarinhoDev/Kandinsky-SR-ComfyUI/tree/main

### 🧪 Beta (HXD/🧪 Beta)

Experimental nodes, under construction:

| Node | Description |
| --- | --- |
| H_ColourMatch | Planar panorama color matching |
| H_DeformWarp | TPS thin-plate spline non-rigid deformation alignment |
| H_FaceLandmarks | MediaPipe face landmarks |
| H_FlowPass | Dense optical flow channel export |
| H_ImageAlign | Planar panorama alignment |
| H_ImageBatchPad | Aspect-ratio padding for image batches |
| H_ManualAlign | Manual point-picking alignment |
| H_PanoramaBlend | Planar panorama blending |
| H_STMap | UV / displacement map warper |

## Model Downloader

Copy a HuggingFace model file link and double-click `down/监听剪贴板下载.bat` to download automatically.
- Runs independently in `down/`; automatically reads the local v2rayN proxy port and logged-in HF token, supports resume, automatic retry on disconnect, and verifies file size after download
- Single file from command line: `python hf_downloader.py "模型网页地址"`; list repository files only: `python hf_downloader.py 组织名/仓库名`
- Default destination is the script's directory (`down/`), organized automatically into model subfolders; use `--dir "目标目录"` to specify another directory. When the .bat is copied outside the plugin directory, downloads land in the .bat's directory

## Sources & Licenses

Ported / derived nodes retain their original license notices; full texts are in `licenses/`; data sources and licenses are in `prompt_data/来源与许可.md` and `system_prompts/来源与许可.md`.

| Source Project | GitHub | License | Handling in This Copy |
| --- | --- | --- | --- |
| Goohaitools-comfyui | [goohai/Goohaitools-comfyui](https://github.com/goohai/Goohaitools-comfyui) | GPL-3.0 | Node/frontend derivatives, isolated registration names and event namespaces |
| ComfyUI-KJNodes | [kijai/ComfyUI-KJNodes](https://github.com/kijai/ComfyUI-KJNodes) | GPL-3.0 | Derivatives for image merge / sharpen / preview override, including tiny VAE / LTX preview extraction; Set/Get connection menu, node insertion (hold Ctrl, configurable to Alt/Shift in settings), jitter disconnect (off by default) frontend interactions |
| ComfyUI-Impact-Pack | [ltdrdata/ComfyUI-Impact-Pack](https://github.com/ltdrdata/ComfyUI-Impact-Pack) | GPL-3.0 | `StringSelectorHXD` derivative |
| ComfyUI Official | [comfyanonymous/ComfyUI](https://github.com/comfyanonymous/ComfyUI) | GPL-3.0 | Core logic derivatives |
| WAS Node Suite | [WASasquatch/was-node-suite-comfyui](https://github.com/WASasquatch/was-node-suite-comfyui) | MIT | `AnyIndexSwitchHXD` derivative, includes system prompt snapshots |
| ComfyUI_LayerStyle | [chflame163/ComfyUI_LayerStyle](https://github.com/chflame163/ComfyUI_LayerStyle) | MIT | Scale / MaskGrow / MaskStroke derivatives |
| rgthree-comfy | [rgthree/rgthree-comfy](https://github.com/rgthree/rgthree-comfy) | MIT | `AnySwitch` / `Context` / `SeedHXD` derivatives |
| YouMind ai-image-prompts-skill | [YouMind-OpenLab/ai-image-prompts-skill](https://github.com/YouMind-OpenLab/ai-image-prompts-skill) | MIT | Local snapshot of the prompt library |
| ComfyUI-GGUF-Qwen3VL-TE | [pottokao-dotcom/ComfyUI-GGUF-Qwen3VL-TE](https://github.com/pottokao-dotcom/ComfyUI-GGUF-Qwen3VL-TE) | Apache-2.0 | `qwen3vl_te_patch.py`, patch with no new nodes |
| BlockCache-T8 | [T8mars/Comfyui-Qwen-Image-2.1-BlockCache-T8](https://github.com/T8mars/Comfyui-Qwen-Image-2.1-BlockCache-T8) | Apache-2.0 | Source imported + V3→V1 bridge; license at `licenses/BlockCache-T8-LICENSE.txt`, upstream MIT attribution at `nodes/qwen_blockcache_t8/NOTICE.md` |
| ComfyUI-Spectrum-MOSS | [Rkkss/ComfyUI-Spectrum-MOSS](https://github.com/Rkkss/ComfyUI-Spectrum-MOSS) | GPL-3.0-only | Two nodes' source imported + menu moved under Speed; license at `licenses/ComfyUI-Spectrum-MOSS-LICENSE.txt` |
| ComfyUI-KandinskySR | [PedroMarinhoDev/ComfyUI-KandinskySR](https://github.com/PedroMarinhoDev/ComfyUI-KandinskySR) | GPL-3.0 (including kandinskylab MIT parts) | Four nodes' source imported + V3→V1 bridge, dedicated Upscale menu; licenses and attributions at `licenses/ComfyUI-KandinskySR-*` |

## Documentation

- `README.md` / `README_EN.md`: This guide (installation, node categories, sources and licenses)
- `LICENSE`: Overall license for this plugin (full GPL-3.0 text); upstream node licenses are in `licenses/`
- `prompt_data/来源与许可.md`, `system_prompts/来源与许可.md`: Data license sources
