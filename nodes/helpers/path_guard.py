"""所有节点与 HTTP 路由共用的路径 containment 守卫。

/prompt 与自建路由均无鉴权，widget 值、隐藏状态、query string 都可能是攻击者构造的，
任何触及文件系统的路径都必须经此校验。

两类路径：
- 自有固定根目录（input/output/temp）→ is_path_under；
- 用户自选文件夹（Save Image 任意目录保存、Load Images from Folder）→ folder_allowed。

用户文件夹的可信条件（满足其一）：位于 ComfyUI 自身目录；用户在系统原生对话框选过；
config 里 allow_any=true。原生对话框是关键：攻击者无法在操作系统对话框里选目录并点确认，
因此它返回的目录必然是真人所选——remember_folder 只能由原生 picker 路由调用，绝不能
由普通请求体触发。allow_any 是手写/脚本用的后门，仅可手工编辑，绝不能开放路由设置，
否则一次调用即可绕过整个守卫。

config: <ComfyUI user dir>/pixaroma/allowed_folders.json
    {"folders": ["D:\\\\MyArt", ...], "allow_any": false}
放在 ComfyUI user 目录而非插件目录：插件目录是 git 仓库，一次 git add -A 就可能发布，
Manager 重装也会清空。
"""
from __future__ import annotations

import json
import os
import sys
import threading

_LOCK = threading.Lock()
_CONFIG_NAME = "allowed_folders.json"


# --------------------------------------------------------------------------
# The primitive, kept as a single shared copy that server_routes imports. The
# cross-drive fallback below is load-bearing, read its comment before touching.
# --------------------------------------------------------------------------
def is_path_under(child: str, *parents: str, follow_links: bool = False) -> bool:
    """Return True iff `child` is inside ANY of the given parent directories.

    STRICT realpath-on-both-sides is the primary test. A LEXICAL (abspath) test is a
    fallback only when the strict comparison could not be made because the two sides
    resolved onto DIFFERENT DRIVES (e.g. models\\loras\\sd15 junctioned to another disk:
    commonpath raises and the LoRA would otherwise "not found"). Gating the lexical
    branch on cross-drive is load-bearing: a same-drive symlink escaping a root is still
    refused, so the accepted surface grows only by "a link pointing at another disk".
    abspath collapses "..", so traversal cannot escape either branch; a remote caller
    only ever supplies the name, never the root.

    `follow_links=True` (opt-in, folder-picture feature only) also runs the lexical
    test on the same drive, so a link INSIDE the parent is followed. Pass
    `abspath(join(realpath(parent), rel))` and resolve THAT SAME string (POSIX realpath
    follows a link before "..", lexical collapses ".." first). This branch refuses any
    child with a ".." segment. A request cannot create a link, so it only reaches places
    the disk owner linked themselves.
    """
    if not child or not isinstance(child, str):
        return False
    try:
        child_abs = os.path.abspath(child)
        child_real = os.path.realpath(child)
    except (OSError, ValueError, TypeError):
        return False
    for p in parents:
        if not p or not isinstance(p, str):
            continue
        # 1) STRICT: realpath on both sides. Original behaviour, the only test
        #    for every ordinary path, so nothing is widened.
        cross_drive = False
        try:
            parent_real = os.path.realpath(p)
            if os.path.commonpath([child_real, parent_real]) == parent_real:
                return True
        except ValueError:
            # "Paths don't have the same drive" - either an unrelated root, or
            # the junction case. Only this outcome unlocks the lexical fallback.
            cross_drive = True
        except (OSError, TypeError):
            continue
        if not cross_drive and not follow_links:
            continue
        if not cross_drive and ".." in child.replace("\\", "/").split("/"):
            continue    # follow_links never trusts a ".." (see the docstring)
        try:
            parent_abs = os.path.abspath(p)
            c = os.path.normcase(child_abs)
            pa = os.path.normcase(parent_abs)
            if os.path.commonpath([c, pa]) == pa:
                return True
        except (OSError, ValueError, TypeError):
            continue
    return False


def _norm_raw(p) -> str:
    """Strip whitespace and the quotes Explorer's "Copy as path" adds.

    ONE normaliser, used by unc_like, prescreen and _lexically_under_any. They
    used to disagree: unc_like stripped quotes and _lexically_under_any did not,
    so a quoted "\\\\nas\\renders\\job1" was detected as UNC and then failed to
    match the approved \\\\nas\\renders (abspath treated the leading quote as a
    relative path). That refused exactly the NAS users the UNC branch exists to
    serve.
    """
    if not p or not isinstance(p, str):
        return ""
    return p.strip().strip('"').strip("'").strip()


def rel_is_rooted(rel) -> bool:
    r"""True when `rel` is NOT a plain relative name - i.e. it would escape.

    MUST be checked BEFORE safe_join's realpath. os.path.join DISCARDS the base
    whenever the right-hand side is absolute, drive-qualified or UNC (verified:
    join(r"D:\in", r"\\host\s\a.png") == r"\\host\s\a.png"), so realpath then
    runs on the attacker's own path. For a UNC that is a forced-authentication
    leak - Windows opens SMB and hands over an NTLM hash - and it happens
    BEFORE is_path_under gets to refuse the read. Refusing the read is not
    enough; the resolve itself is the attack.

    This is the child-string twin of prescreen(), and it was the gap the first
    pass left: every FOLDER string was screened, every CHILD string was not.
    Deliberately does NOT reject "..", which is a legitimate shape to *test*
    and is caught safely afterwards by is_path_under without any remote touch.
    """
    q = _norm_raw(rel)
    if not q:
        return False
    if q.replace("/", "\\").startswith("\\\\"):
        return True          # UNC, and \\?\ extended-length
    try:
        if os.path.splitdrive(q)[0]:
            return True      # C:\..., C:file, //server/share
        return bool(os.path.isabs(q))
    except (ValueError, TypeError):
        return True          # unparseable -> refuse


def safe_join(root: str, rel) -> str:
    """Join `rel` under `root`, returning the absolute path ONLY if it stayed
    inside. Returns None on any escape, so callers read as:

        p = safe_join(input_dir, meta.get("composite_path", ""))
        if p and os.path.exists(p): ...

    THIS IS THE ONE TO REACH FOR when a node reads a path out of its hidden
    state blob. Both `os.path.join` and pathlib's `/` silently DISCARD the root
    when `rel` is absolute, and `..` walks out of it, so the join alone is never
    containment - the realpath test afterwards is. Omitting that test is the
    common mistake this helper exists to prevent.
    """
    if not root or not isinstance(root, str):
        return None
    # LEXICAL reject BEFORE realpath - see rel_is_rooted. Doing this after the
    # resolve would already have leaked the credential for a UNC value.
    if rel_is_rooted(rel):
        return None
    try:
        candidate = os.path.realpath(os.path.join(root, str(rel or "")))
    except (OSError, ValueError, TypeError):
        return None
    return candidate if is_path_under(candidate, root) else None


# --------------------------------------------------------------------------
# ComfyUI's own roots
# --------------------------------------------------------------------------
def comfy_roots() -> list:
    """ComfyUI's input / output / temp / user directories, whichever resolve.

    folder_paths is imported lazily so this module stays importable in a unit
    test with no ComfyUI on the path (the harness relies on that).
    """
    roots = []
    try:
        import folder_paths
    except Exception:
        return roots
    # NOT get_user_directory. That folder holds comfy.settings.json, every
    # workflow, the Civitai key sidecar and THIS GUARD'S OWN allowlist, and
    # nothing that calls folder_allowed ever needs to reach it (the workflow
    # routes root themselves on _wf_root and never consult this module). It was
    # deliberately not in the tuple - a guard should not default-allow the
    # very thing protecting it.
    for getter in (
        "get_input_directory",
        "get_output_directory",
        "get_temp_directory",
    ):
        try:
            d = getattr(folder_paths, getter, None)
            if callable(d):
                v = d()
                if v:
                    roots.append(v)
        except Exception:
            continue
    return roots


def _config_path() -> str:
    """<ComfyUI user dir>/pixaroma/allowed_folders.json.

    The fallback (very old ComfyUI with no get_user_directory) goes to the
    user's HOME, deliberately NOT to a `user/` folder inside this plugin:
    this file lists personal folder paths, so it must stay outside the plugin
    directory. `user/` is also in .gitignore as a second line of defence.
    """
    base = None
    try:
        import folder_paths
        base = folder_paths.get_user_directory()
    except Exception:
        base = None
    if not base:
        base = os.path.join(os.path.expanduser("~"), ".hxd")
    # NO makedirs here: this is called on every read, and the read path runs
    # per file in a gallery. Creating the directory is the WRITER's job.
    return os.path.join(base, "hxd", _CONFIG_NAME)


def _read_config() -> dict:
    """Never raises. A missing or damaged file must mean 'nothing extra is
    allowed', never an exception in the middle of someone's render.

    `damaged` distinguishes "file exists but did not parse" from "no file yet".
    Without it, remember_folder would happily write a fresh one-entry list over
    a config that was merely corrupt or locked, destroying every folder the user
    had approved.
    """
    out = {"folders": [], "allow_any": False, "damaged": False}
    path = _config_path()
    if not os.path.exists(path):
        return out
    try:
        with open(path, "r", encoding="utf-8") as f:
            obj = json.load(f)
    except Exception:
        out["damaged"] = True
        return out
    if not isinstance(obj, dict):
        out["damaged"] = True
        return out
    folders = obj.get("folders")
    if isinstance(folders, list):
        out["folders"] = [x for x in folders if isinstance(x, str) and x.strip()]
    elif folders is not None:
        out["damaged"] = True
    out["allow_any"] = obj.get("allow_any") is True
    return out


def allow_any() -> bool:
    """True when the user hand-edited allow_any into the config. Read live (no
    cache) so an edit takes effect without restarting ComfyUI."""
    return _read_config()["allow_any"]


def remembered_folders() -> list:
    return _read_config()["folders"]


def dialog_available() -> bool:
    """Whether a native folder dialog can ACTUALLY be shown on this host.

    False on headless / Docker / Colab installs, where "click Browse" is
    impossible advice and hand-editing the config is the ONLY route. The
    refusal message reorders itself on this.

    Check the real command, not just the OS. macOS can answer
    True even when `osascript` is missing, and Linux can answer True with
    DISPLAY set but no zenity/yad/kdialog installed - so the refusal message
    told people to click Browse when Browse could only report "cancelled".
    Windows still returns True: PowerShell is part of the OS.
    """
    import shutil
    if os.name == "nt":
        return True
    if sys.platform == "darwin":
        return bool(shutil.which("osascript"))
    if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        return False
    return any(shutil.which(x) for x in ("zenity", "yad", "kdialog"))


def remember_folder(path: str) -> bool:
    """Add a folder the user picked IN THE NATIVE OS DIALOG to the allowlist.

    CALL THIS FROM THE NATIVE PICKER ROUTE ONLY. The dialog is the one signal we
    have that a real person chose this, because the choice and the OK click
    happen in the operating system, not in a request we received. Calling it
    from anywhere a request body can reach would hand an attacker the ability to
    approve their own target, which is the whole thing this file prevents.
    """
    if not path or not isinstance(path, str):
        return False
    try:
        real = os.path.realpath(path)
    except (OSError, ValueError, TypeError):
        return False
    if not os.path.isdir(real):
        return False
    with _LOCK:
        cfg = _read_config()
        # NEVER write over a config we could not parse - that would wipe every
        # folder the user had approved. Refuse and let the caller say so.
        if cfg["damaged"]:
            return False
        # Already covered (exact, or a child of something remembered)? Do
        # nothing, so the list stays short instead of growing per subfolder.
        if is_path_under(real, *cfg["folders"]):
            return True
        # Drop entries that are now children of the new, broader pick.
        kept = [f for f in cfg["folders"] if not is_path_under(f, real)]
        kept.append(real)
        path = _config_path()
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"folders": kept, "allow_any": cfg["allow_any"]}, f, indent=2)
            os.replace(tmp, path)
        except Exception:
            return False
    return True


def unc_like(p) -> bool:
    r"""True for a Windows UNC path (\\server\share, //server/share).

    Purely lexical on purpose - it must not touch the filesystem, because the
    whole point is to decide BEFORE anything does.
    """
    q = _norm_raw(p).replace("/", "\\")
    return q.startswith("\\\\")


def is_unc_root(p) -> bool:
    r"""True when `p` is exactly a UNC share root (\\server\share, no subpath).

    Needed because os.path.commonpath CANNOT compare such a root with a path
    inside it: splitdrive(r"\\nas\renders") == ("\\\\nas\\renders", ""), the
    empty remainder reads as a RELATIVE path, and commonpath raises
    ValueError("Can't mix absolute and relative paths"). So a share root has to
    be matched by prefix instead.
    """
    try:
        drive, rest = os.path.splitdrive(os.path.abspath(p))
    except (OSError, ValueError, TypeError):
        return False
    return drive.replace("/", "\\").startswith("\\\\") and rest.strip("\\/") == ""


def _lexically_under_any(child: str, parents) -> bool:
    """Prefix test on abspath only - NO realpath, so no filesystem access.

    Uses startswith(parent + sep) rather than commonpath, both because
    commonpath dies on UNC share roots (see is_unc_root) and because the
    separator makes it immune to prefix confusion (D:\\Art vs D:\\Artwork).
    abspath collapses '..', so traversal cannot escape.

    Weaker than is_path_under (a symlink could fool it), which is why it is used
    only to REFUSE early, and to accept ONLY under a UNC share root the user
    themselves approved.
    """
    child = _norm_raw(child)          # same normalisation as unc_like, or a
    if not child:                     # quoted path silently fails to match
        return False
    try:
        c = os.path.normcase(os.path.abspath(child))
    except (OSError, ValueError, TypeError):
        return False
    for p in parents or ():
        p = _norm_raw(p)
        if not p:
            continue
        try:
            pa = os.path.normcase(os.path.abspath(p)).rstrip("\\/")
        except (OSError, ValueError, TypeError):
            continue
        if not pa:
            continue
        if c == pa or c.startswith(pa + os.sep) or c.startswith(pa + "/"):
            return True
    return False


def prescreen(raw) -> bool:
    """Cheap NO-FILESYSTEM screen to run on an untrusted folder string BEFORE
    anything calls realpath / isdir / listdir on it. False = refuse outright.

    WHY THIS EXISTS, and why the ordinary folder_allowed check is too late for
    it: on Windows, merely calling os.path.realpath or os.path.isdir on
    \\\\attacker\\share makes the machine open an SMB connection and hand over an
    NTLM hash - a classic forced-authentication leak. That damage is done during
    the resolve, i.e. before folder_allowed ever sees a resolved path. So a UNC
    value has to be judged lexically, up front.

    A UNC path is NOT banned outright, because saving to a NAS is a legitimate
    thing artists do: it is allowed once it sits under a folder the user picked
    in the native dialog. It just cannot be introduced by a request.
    """
    cfg = _read_config()          # ONE read, not one per key (round-3 #8)
    if cfg["allow_any"]:
        return True
    if unc_like(raw):
        return _lexically_under_any(raw, cfg["folders"])
    return True


def prescreen_folder_field(raw) -> bool:
    """prescreen() for the Save Image FOLDER FIELD, which is expanded before it
    is resolved.

    `_resolve_save_folder` does expandvars(expanduser(s)) and THEN realpath, so
    screening only the raw string checks a different value than the one that
    actually gets resolved: `%LOGONSERVER%\\C$` or `%HOMESHARE%` is not lexically
    UNC, sails through prescreen, and becomes UNC after expansion. Low
    exploitability (the vars name the victim's own domain controller, not the
    attacker's host) but the invariant the call sites claim was simply not held.

    Neither expandvars nor expanduser touches the filesystem, so this is still
    entirely pre-resolve. Keep the normalisation in step with
    `_resolve_save_folder`'s strip sequence or a new mismatch appears here.
    """
    if not prescreen(raw):
        return False
    try:
        expanded = os.path.expandvars(os.path.expanduser(_norm_raw(raw)))
    except Exception:
        return False
    return prescreen(expanded)


def folder_allowed(path: str, follow_links: bool = False) -> bool:
    """True when `path` is somewhere this pack may read or write.

    Order matters only for speed: ComfyUI's own roots are the common case.
    `follow_links` is passed to is_path_under (read its docstring first).
    """
    if not path or not isinstance(path, str):
        return False
    cfg = _read_config()          # ONE read, not four (round-3 #8): a gallery
    if cfg["allow_any"]:          # of 200 thumbnails was doing ~600 file opens
        return True
    roots = comfy_roots()
    if roots and is_path_under(path, *roots, follow_links=follow_links):
        return True
    folders = cfg["folders"]
    if not folders:
        return False
    if is_path_under(path, *folders, follow_links=follow_links):
        return True
    # ONE narrow extra case: the approved folder is a UNC SHARE ROOT, which
    # is_path_under structurally cannot match (commonpath raises on it - see
    # is_unc_root). Fall back to the lexical prefix test for those parents only.
    # Deliberately narrow, mirroring how is_path_under gates its own cross-drive
    # fallback: the accepted surface grows by exactly "a NAS share the user
    # picked in the OS dialog", and by nothing else.
    unc_roots = [f for f in folders if is_unc_root(f)]
    return bool(unc_roots) and _lexically_under_any(path, unc_roots)


# The message every refusal shows. One string so the node, the route and the
# help all say the same thing, and so it names the fix rather than just saying
# no - a bare "denied" would read as a bug to someone whose workflow just broke.
def denied_message(path: str) -> str:
    """Explain the refusal AND how to resolve it, leading with whichever route
    is actually available on this host.

    On a headless install (Docker, Colab, a remote box) there is no folder
    dialog, so "click Browse" is impossible advice and telling someone that
    first is worse than useless - the config file is their only route.

    Rewrite: one step per line, and it speaks to BOTH people who meet
    it - someone who downloaded a workflow whose folder is not on their PC (the
    common case: pick a folder of your own) and someone whose own folder is not
    approved yet (pick it once). The old text glued the headless sentence onto
    the dialog one ("Headless install with no dialog? No folder dialog on this
    machine...") and only ever said "approve THIS folder".
    """
    if dialog_available():
        # the last step covers a ComfyUI used from ANOTHER computer (--listen, a service): Browse
        # then opens its window on the ComfyUI PC's screen
        steps = (
            "  - Workflow from someone else? Their folder is not on your PC: click Browse "
            "on the node and pick a folder of your own.\n"
            "  - Your own folder? Click Browse and pick it once. After that it always works.\n"
            "  - No folder window opens (ComfyUI runs on another computer)? Add the folder to "
            "\"folders\" in\n"
            "    {config}\n"
        ).format(config=_config_path())
    else:
        steps = (
            "  - Workflow from someone else? Their folder is not on your PC: type the path "
            "of a folder of your own inside ComfyUI's input or output folder.\n"
            "  - Your own folder somewhere else? This install has no folder dialog, so allow "
            "it by hand: add it to \"folders\" (or set \"allow_any\": true) in\n"
            "    {config}\n"
        ).format(config=_config_path())
    return (
        "[HXD] This folder is not approved on this PC, so it was not used:\n"
        "  {path}\n".format(path=path)
        + steps
        + "  ComfyUI's own input, output and temp folders always work."
    )
