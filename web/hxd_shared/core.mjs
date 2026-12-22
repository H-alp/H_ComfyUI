// Shared helpers for HXD canvas extensions (line up / snap into line).
// Minimal self-contained subset of AusBoss's shared/index.mjs: only the
// pieces the two alignment extensions actually use. .mjs is import-only —
// ComfyUI auto-loads .js files under WEB_DIRECTORY, not .mjs.

import { app } from "../../../scripts/app.js";

// HXD accent = ComfyUI system default blue (the Run button color). Read the
// CSS variable at call time (theme can change) and fall back to the known
// value. This is the project-wide convention; never hard-code a brand color.
export function systemAccent() {
  try {
    const root = document.documentElement;
    let value = getComputedStyle(root).getPropertyValue("--primary").trim();
    if (value.startsWith("var(")) {
      const name = value.slice(4, -1).trim().split(",")[0].trim();
      value = getComputedStyle(root).getPropertyValue(name).trim();
    }
    return /^#[0-9a-f]{3,8}$/i.test(value) ? value : "#0b8ce9";
  } catch (_error) {
    return "#0b8ce9";
  }
}

// Snap guides (and the alignment marks in the line-up icons) use the same
// system blue as the rest of HXD. Read at draw time so a theme switch takes
// effect without a reload; canvas strokeStyle cannot take a CSS var() string.
export function guideColor() {
  return systemAccent();
}

// Wrap a LiteGraph prototype callback without clobbering whoever hooked it
// first. Other node packs patch the same prototypes, so always chain.
export function chainCallback(proto, name, fn) {
  const prior = proto[name];
  proto[name] = function (...args) {
    const result = prior?.apply(this, args);
    fn.apply(this, args);
    return result;
  };
}

// One toast for every HXD message. Toast API takes an object in 1.59+;
// a frontend without one gets the console instead, and this never throws.
export function showToast({ detail, severity = "info", summary = "HXD", life = 3000 } = {}) {
  try {
    const toast = app?.extensionManager?.toast;
    if (typeof toast?.add === "function") {
      toast.add({ severity, summary, detail, life });
      return;
    }
  } catch (_error) {
    // Toast store missing or incompatible: fall through to the console.
  }
  const line = `[HXD] ${summary === "HXD" ? "" : `${summary}: `}${detail}`;
  if (severity === "error" || severity === "warn") console.warn(line);
  else console.log(line);
}

// Nudge ComfyUI's undo/dirty tracker after a DOM-driven write that happens
// one phase later than canvas mouse-up. 120ms trailing timer batches a
// gesture's writes; a no-op capture is harmless inside the tracker.
let hxdChangeTimer = null;

export function notifyHxdChange() {
  if (hxdChangeTimer) clearTimeout(hxdChangeTimer);
  hxdChangeTimer = setTimeout(() => {
    hxdChangeTimer = null;
    try {
      const workflow =
        app?.extensionManager?.workflow?.activeWorkflow ??
        app?.workflowManager?.activeWorkflow;
      const tracker = workflow?.changeTracker;
      if (!tracker) return;
      if (typeof tracker.captureCanvasState === "function") tracker.captureCanvasState();
      else tracker.checkState?.();
    } catch (_error) {
      // Best effort: the write succeeded; a helper must never break the UI.
    }
  }, 120);
}
