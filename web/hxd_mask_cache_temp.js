// HXD Mask Cache → temp
// 把 ComfyUI 官方 Mask Editor 保存的 clipspace-* 缓存图从 input 改存到 temp，
// 方便后续一键清理 temp 目录，不再污染 input。
//
// 原理：Mask Editor 保存时前端 uploadLayer() 硬编码 t.append("type","input")
// 并调用 api.fetchApi("/upload/image", {method:"POST", body:<FormData>})。
// 这里在扩展 setup() 里包装 api.fetchApi，仅当 URL 为 /upload/image、
// body 是 FormData、且文件名以 clipspace- 开头时，把 type 字段改写为 temp。
// 后端 /upload/image 的 get_dir_by_type("temp") 会把文件写入 temp 目录，
// 且 /view 支持 type=temp，节点预览照常显示，功能不受影响。
import { api } from "../../scripts/api.js";
import { app } from "../../scripts/app.js";

// Mask Editor 4 层缓存图的统一前缀（见前端 imageLayerFilenamesByTimestamp）
const CLIPSPACE_PREFIXES = [
  "clipspace-mask-",
  "clipspace-paint-",
  "clipspace-painted-",
  "clipspace-painted-masked-",
];

const isClipspaceName = (name) =>
  typeof name === "string" && CLIPSPACE_PREFIXES.some((p) => name.startsWith(p));

function isUploadImage(route) {
  if (typeof route !== "string") return false;
  // 允许带查询串：/upload/image?foo=bar
  const path = route.split("?")[0].replace(/\/+$/, "");
  return path === "/upload/image";
}

function patchFetchApi() {
  const original = api.fetchApi;
  if (typeof original !== "function") return;
  if (api._hxdMaskCachePatched === original) return; // 防重复包装

  api.fetchApi = function (route, options, ...rest) {
    try {
      const body = options?.body;
      if (isUploadImage(route) && typeof FormData !== "undefined" && body instanceof FormData) {
        // FormData 里 images 字段名固定为 "image"，值即上传文件名
        const file = body.get("image");
        const name = typeof file === "string" ? file : file?.name;
        if (isClipspaceName(name) && body.get("type") === "input") {
          body.set("type", "temp");
          try {
            console.info("[HXD] mask cache -> temp:", name);
          } catch (_) {}
        }
      }
    } catch (_) {
      // 拦截逻辑绝不能影响原始上传；任何异常都静默放过
    }
    return original.call(this, route, options, ...rest);
  };

  api._hxdMaskCachePatched = api.fetchApi;
  console.info("[HXD] mask cache interception active (clipspace-* -> temp)");
}

app.registerExtension({
  name: "HXD.MaskCacheToTemp",
  async setup() {
    patchFetchApi();
  },
});
