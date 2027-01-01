//! Native macOS automation bridge for the Tauri desktop layer.
//!
//! Uses direct AppKit/CoreGraphics/ApplicationServices FFI for TCC permission
//! checks, deep-linking to System Settings privacy panes, app launching/quitting
//! via `NSWorkspace`, and window enumeration via `CGWindowListCopyWindowInfo`.
//! AppleScript (`osascript -e`) is used only where macOS offers no practical
//! native alternative (Mail, Calendar, Reminders, Notes, Focus shortcuts).

use serde::Serialize;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
pub struct PermissionState {
    pub id: String,
    pub label: String,
    pub granted: bool,
    pub settings_url: String,
    pub hint: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RunningApp {
    pub pid: i32,
    pub name: String,
    pub bundle_id: String,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct WindowInfo {
    pub pid: i32,
    pub owner: String,
    pub title: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AutomationResult {
    pub ok: bool,
    pub requires_confirmation: bool,
    pub message: String,
    pub data: serde_json::Value,
}

pub const PRIVACY_ACCESSIBILITY: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
pub const PRIVACY_SCREEN_CAPTURE: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
pub const PRIVACY_AUTOMATION: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation";
pub const PRIVACY_FULL_DISK: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

/// Explicit allow-listed directories for sandboxed file and shell operations.
pub fn allowed_roots() -> Vec<PathBuf> {
    let home = PathBuf::from(super::home_dir());
    let mut roots = vec![
        home.join("Desktop"),
        home.join("Documents"),
        home.join("Downloads"),
        home.join(".openjarvis").join("workspace"),
    ];
    if let Ok(extra) = std::env::var("HOWARD_ALLOWED_DIRS") {
        for part in extra.split(':') {
            let trimmed = part.trim();
            if !trimmed.is_empty() {
                roots.push(PathBuf::from(trimmed));
            }
        }
    }
    roots
}

/// Reject secret-looking paths even inside an allow-listed directory.
pub fn is_secret_path(path: &Path) -> bool {
    let blocked_names = [
        ".ssh",
        ".gnupg",
        ".aws",
        ".env",
        "id_rsa",
        "id_ed25519",
        "owner.key",
        "phone.key",
        "cloud-keys.env",
        "credentials.json",
    ];
    for comp in path.components() {
        if let Component::Normal(os) = comp {
            let s = os.to_string_lossy().to_lowercase();
            if blocked_names.contains(&s.as_str()) || s.ends_with(".pem") || s.ends_with(".key") {
                return true;
            }
        }
    }
    false
}

/// Read-only allow-listed directories loaded from `~/.openjarvis/projects.json` and `HOWARD_READONLY_DIRS`.
pub fn read_only_roots() -> Vec<PathBuf> {
    let home = PathBuf::from(super::home_dir());
    let mut roots: Vec<PathBuf> = Vec::new();
    let cfg_path = std::env::var("HOWARD_PROJECTS_CONFIG")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".openjarvis").join("projects.json"));
    if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            let items = val
                .get("projects")
                .and_then(|v| v.as_array())
                .or_else(|| val.as_array());
            if let Some(arr) = items {
                for item in arr {
                    if let Some(r) = item.get("root").and_then(|v| v.as_str()) {
                        let expanded = if let Some(rest) = r.strip_prefix("~/") {
                            home.join(rest)
                        } else {
                            PathBuf::from(r)
                        };
                        if expanded.is_dir() {
                            roots.push(expanded);
                        }
                    }
                }
            }
        }
    }
    if let Ok(extra) = std::env::var("HOWARD_READONLY_DIRS") {
        for part in extra.split(':') {
            let trimmed = part.trim();
            if !trimmed.is_empty() {
                roots.push(PathBuf::from(trimmed));
            }
        }
    }
    roots.into_iter().filter(|p| p.exists()).collect()
}

/// Resolve a user-supplied path strictly within `allowed_roots()`, or
/// `read_only_roots()` when `allow_read_only` is true.
pub fn resolve_sandboxed_path_with_mode(
    raw: &str,
    allow_read_only: bool,
) -> Result<PathBuf, String> {
    let expanded = if let Some(rest) = raw.strip_prefix("~/") {
        PathBuf::from(super::home_dir()).join(rest)
    } else if raw == "~" {
        PathBuf::from(super::home_dir())
    } else {
        PathBuf::from(raw)
    };
    if expanded.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("Path traversal ('..') is not allowed.".into());
    }
    if is_secret_path(&expanded) {
        return Err("Access to secret/credential paths is blocked.".into());
    }
    let candidate = if expanded.exists() {
        expanded
            .canonicalize()
            .map_err(|e| format!("Failed to resolve path: {e}"))?
    } else {
        let parent = expanded
            .parent()
            .ok_or_else(|| "Invalid path.".to_string())?;
        let canon_parent = parent
            .canonicalize()
            .unwrap_or_else(|_| parent.to_path_buf());
        let name = expanded
            .file_name()
            .ok_or_else(|| "Invalid file name.".to_string())?;
        canon_parent.join(name)
    };
    if is_secret_path(&candidate) {
        return Err("Access to secret/credential paths is blocked.".into());
    }
    for root in allowed_roots() {
        let canon_root = root.canonicalize().unwrap_or(root);
        if candidate.starts_with(&canon_root) {
            return Ok(candidate);
        }
    }
    for root in read_only_roots() {
        let canon_root = root.canonicalize().unwrap_or(root);
        if candidate.starts_with(&canon_root) {
            if allow_read_only {
                return Ok(candidate);
            }
            return Err(format!(
                "Project directory '{}' is read-only in this phase (write, mkdir, delete, and shell execution are disabled).",
                canon_root.display()
            ));
        }
    }
    Err("Path is outside allow-listed folders (Desktop, Documents, Downloads, ~/.openjarvis/workspace).".into())
}

/// Resolve a user-supplied path strictly within `allowed_roots()`.
pub fn resolve_sandboxed_path(raw: &str) -> Result<PathBuf, String> {
    resolve_sandboxed_path_with_mode(raw, false)
}

/// Return true if a shell command requires explicit user confirmation.
pub fn shell_requires_confirmation(command: &str) -> bool {
    let low = command.to_lowercase();
    let trimmed = low.trim();
    if trimmed.starts_with("sudo ") || low.contains(" sudo ") || low.contains(";sudo ") || low.contains("&&sudo ") {
        return true;
    }
    for pattern in ["rm -rf", "rm -fr", "rm -r ", "rmdir ", "unlink ", "shred ", "mkfs", "dd if="] {
        if low.contains(pattern) {
            return true;
        }
    }
    false
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc::runtime::{Object, BOOL, NO};
    use objc::{class, msg_send, sel, sel_impl};
    use std::ffi::{CStr, CString};
    use std::os::raw::{c_char, c_void};
    use std::process::Command;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
        fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> *mut c_void;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFArrayGetCount(arr: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(arr: *const c_void, idx: isize) -> *const c_void;
        fn CFDictionaryGetValue(dict: *const c_void, key: *const c_void) -> *const c_void;
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            c_str: *const c_char,
            encoding: u32,
        ) -> *mut c_void;
        fn CFStringGetCString(
            the_string: *const c_void,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> bool;
        fn CFNumberGetValue(num: *const c_void, the_type: isize, value_ptr: *mut c_void) -> bool;
        fn CFRelease(cf: *const c_void);
    }

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_SINT32_TYPE: isize = 3;
    const K_CF_NUMBER_FLOAT64_TYPE: isize = 6;
    const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
    const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;

    unsafe fn nsstring(s: &str) -> *mut Object {
        let obj: *mut Object = msg_send![class!(NSString), alloc];
        msg_send![obj, initWithBytes: s.as_ptr() length: s.len() encoding: 4usize]
    }

    unsafe fn obj_to_string(obj: *mut Object) -> String {
        if obj.is_null() {
            return String::new();
        }
        let c: *const c_char = msg_send![obj, UTF8String];
        if c.is_null() {
            return String::new();
        }
        CStr::from_ptr(c).to_string_lossy().into_owned()
    }

    unsafe fn cf_dict_string(dict: *const c_void, key: &str) -> String {
        let ckey = match CString::new(key) {
            Ok(c) => c,
            Err(_) => return String::new(),
        };
        let cf_key = CFStringCreateWithCString(std::ptr::null(), ckey.as_ptr(), K_CF_STRING_ENCODING_UTF8);
        if cf_key.is_null() {
            return String::new();
        }
        let val = CFDictionaryGetValue(dict, cf_key);
        CFRelease(cf_key);
        if val.is_null() {
            return String::new();
        }
        let mut buf = [0u8; 512];
        if CFStringGetCString(val, buf.as_mut_ptr() as *mut c_char, buf.len() as isize, K_CF_STRING_ENCODING_UTF8) {
            CStr::from_ptr(buf.as_ptr() as *const c_char)
                .to_string_lossy()
                .into_owned()
        } else {
            String::new()
        }
    }

    unsafe fn cf_dict_i32(dict: *const c_void, key: &str) -> i32 {
        let ckey = match CString::new(key) {
            Ok(c) => c,
            Err(_) => return 0,
        };
        let cf_key = CFStringCreateWithCString(std::ptr::null(), ckey.as_ptr(), K_CF_STRING_ENCODING_UTF8);
        if cf_key.is_null() {
            return 0;
        }
        let val = CFDictionaryGetValue(dict, cf_key);
        CFRelease(cf_key);
        if val.is_null() {
            return 0;
        }
        let mut out: i32 = 0;
        CFNumberGetValue(val, K_CF_NUMBER_SINT32_TYPE, &mut out as *mut _ as *mut c_void);
        out
    }

    unsafe fn cf_dict_f64(dict: *const c_void, key: &str) -> f64 {
        let ckey = match CString::new(key) {
            Ok(c) => c,
            Err(_) => return 0.0,
        };
        let cf_key = CFStringCreateWithCString(std::ptr::null(), ckey.as_ptr(), K_CF_STRING_ENCODING_UTF8);
        if cf_key.is_null() {
            return 0.0;
        }
        let val = CFDictionaryGetValue(dict, cf_key);
        CFRelease(cf_key);
        if val.is_null() {
            return 0.0;
        }
        let mut out: f64 = 0.0;
        CFNumberGetValue(val, K_CF_NUMBER_FLOAT64_TYPE, &mut out as *mut _ as *mut c_void);
        out
    }

    pub fn check_permissions() -> Vec<PermissionState> {
        let ax_ok = unsafe { AXIsProcessTrusted() != 0 };
        let screen_ok = unsafe { CGPreflightScreenCaptureAccess() };
        let automation_ok = Command::new("/usr/bin/osascript")
            .args(["-e", r#"tell application "System Events" to get name of first process"#])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        let fda_probe = PathBuf::from(crate::home_dir()).join("Library/Safari");
        let fda_ok = std::fs::read_dir(&fda_probe).is_ok();

        vec![
            PermissionState {
                id: "accessibility".into(),
                label: "Accessibility".into(),
                granted: ax_ok,
                settings_url: PRIVACY_ACCESSIBILITY.into(),
                hint: "Required for Pilot Mode, window focus, clicking, and typing.".into(),
            },
            PermissionState {
                id: "screen_recording".into(),
                label: "Screen Recording".into(),
                granted: screen_ok,
                settings_url: PRIVACY_SCREEN_CAPTURE.into(),
                hint: "Required for read_screen, OCR, and Vision screenshots.".into(),
            },
            PermissionState {
                id: "automation".into(),
                label: "Automation (System Events & Apple Apps)".into(),
                granted: automation_ok,
                settings_url: PRIVACY_AUTOMATION.into(),
                hint: "Required for Mail, Calendar, Reminders, Notes, and Dark Mode.".into(),
            },
            PermissionState {
                id: "full_disk_access".into(),
                label: "Full Disk Access (optional)".into(),
                granted: fda_ok,
                settings_url: PRIVACY_FULL_DISK.into(),
                hint: "Only needed if searching protected macOS app folders.".into(),
            },
        ]
    }

    pub fn request_screen_capture() -> bool {
        unsafe { CGRequestScreenCaptureAccess() }
    }

    pub fn open_settings(pane: &str) -> Result<String, String> {
        let url = match pane {
            "accessibility" => PRIVACY_ACCESSIBILITY,
            "screen_recording" => PRIVACY_SCREEN_CAPTURE,
            "automation" => PRIVACY_AUTOMATION,
            "full_disk_access" => PRIVACY_FULL_DISK,
            other => return Err(format!("Unknown permission pane: {other}")),
        };
        unsafe {
            let ws: *mut Object = msg_send![class!(NSWorkspace), sharedWorkspace];
            let nsurl: *mut Object = msg_send![class!(NSURL), URLWithString: nsstring(url)];
            let ok: BOOL = msg_send![ws, openURL: nsurl];
            if ok != NO {
                Ok(url.into())
            } else {
                Err(format!("Failed to open {url}"))
            }
        }
    }

    pub fn list_running_apps() -> Vec<RunningApp> {
        let mut out = Vec::new();
        unsafe {
            let ws: *mut Object = msg_send![class!(NSWorkspace), sharedWorkspace];
            let apps: *mut Object = msg_send![ws, runningApplications];
            if apps.is_null() {
                return out;
            }
            let count: usize = msg_send![apps, count];
            for i in 0..count {
                let app: *mut Object = msg_send![apps, objectAtIndex: i];
                if app.is_null() {
                    continue;
                }
                let policy: i64 = msg_send![app, activationPolicy];
                // 0 = NSApplicationActivationPolicyRegular (GUI apps only)
                if policy != 0 {
                    continue;
                }
                let pid: i32 = msg_send![app, processIdentifier];
                let name_obj: *mut Object = msg_send![app, localizedName];
                let bid_obj: *mut Object = msg_send![app, bundleIdentifier];
                let active: BOOL = msg_send![app, isActive];
                out.push(RunningApp {
                    pid,
                    name: obj_to_string(name_obj),
                    bundle_id: obj_to_string(bid_obj),
                    active: active != NO,
                });
            }
        }
        out
    }

    pub fn list_windows() -> Vec<WindowInfo> {
        let mut out = Vec::new();
        unsafe {
            let opts = K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY
                | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS;
            let arr = CGWindowListCopyWindowInfo(opts, 0);
            if arr.is_null() {
                return out;
            }
            let count = CFArrayGetCount(arr);
            for i in 0..count {
                let dict = CFArrayGetValueAtIndex(arr, i);
                if dict.is_null() {
                    continue;
                }
                let layer = cf_dict_i32(dict, "kCGWindowLayer");
                if layer != 0 {
                    continue;
                }
                let owner = cf_dict_string(dict, "kCGWindowOwnerName");
                let title = cf_dict_string(dict, "kCGWindowName");
                let pid = cf_dict_i32(dict, "kCGWindowOwnerPID");
                let bounds_key = CString::new("kCGWindowBounds").unwrap();
                let cf_bk = CFStringCreateWithCString(
                    std::ptr::null(),
                    bounds_key.as_ptr(),
                    K_CF_STRING_ENCODING_UTF8,
                );
                let bounds = CFDictionaryGetValue(dict, cf_bk);
                CFRelease(cf_bk);
                let (mut x, mut y, mut w, mut h) = (0.0, 0.0, 0.0, 0.0);
                if !bounds.is_null() {
                    x = cf_dict_f64(bounds, "X");
                    y = cf_dict_f64(bounds, "Y");
                    w = cf_dict_f64(bounds, "Width");
                    h = cf_dict_f64(bounds, "Height");
                }
                if w >= 50.0 && h >= 50.0 {
                    out.push(WindowInfo {
                        pid,
                        owner,
                        title,
                        x,
                        y,
                        width: w,
                        height: h,
                    });
                }
            }
            CFRelease(arr);
        }
        out
    }

    pub fn launch_app(name: &str) -> Result<String, String> {
        let status = Command::new("/usr/bin/open")
            .args(["-a", name])
            .status()
            .map_err(|e| format!("Failed to launch {name}: {e}"))?;
        if status.success() {
            Ok(format!("Launched {name}."))
        } else {
            Err(format!("Could not launch app '{name}'."))
        }
    }

    pub fn quit_app(name: &str, force: bool, confirmed: bool) -> AutomationResult {
        if force && !confirmed {
            return AutomationResult {
                ok: false,
                requires_confirmation: true,
                message: format!("Force-quitting '{name}' may lose unsaved work. Confirm to proceed."),
                data: serde_json::json!({ "action": "force_quit", "app": name }),
            };
        }
        let target_low = name.to_lowercase();
        let apps = list_running_apps();
        let Some(found) = apps.into_iter().find(|a| {
            a.name.to_lowercase() == target_low || a.bundle_id.to_lowercase() == target_low
        }) else {
            return AutomationResult {
                ok: false,
                requires_confirmation: false,
                message: format!("App '{name}' is not running."),
                data: serde_json::json!({}),
            };
        };
        unsafe {
            let app: *mut Object = msg_send![
                class!(NSRunningApplication),
                runningApplicationWithProcessIdentifier: found.pid
            ];
            if app.is_null() {
                return AutomationResult {
                    ok: false,
                    requires_confirmation: false,
                    message: format!("App '{name}' disappeared."),
                    data: serde_json::json!({}),
                };
            }
            let ok: BOOL = if force {
                msg_send![app, forceTerminate]
            } else {
                msg_send![app, terminate]
            };
            AutomationResult {
                ok: ok != NO,
                requires_confirmation: false,
                message: if ok != NO {
                    format!("{} '{name}' (PID {}).", if force { "Force-quit" } else { "Quit" }, found.pid)
                } else {
                    format!("macOS declined to quit '{name}'.")
                },
                data: serde_json::json!({ "pid": found.pid }),
            }
        }
    }

    pub fn focus_app(name: &str) -> Result<String, String> {
        let target_low = name.to_lowercase();
        let apps = list_running_apps();
        let Some(found) = apps.into_iter().find(|a| {
            a.name.to_lowercase().contains(&target_low)
                || a.bundle_id.to_lowercase().contains(&target_low)
        }) else {
            return Err(format!("No running app matches '{name}'."));
        };
        unsafe {
            let app: *mut Object = msg_send![
                class!(NSRunningApplication),
                runningApplicationWithProcessIdentifier: found.pid
            ];
            if app.is_null() {
                return Err(format!("Could not locate PID {}.", found.pid));
            }
            // NSApplicationActivateIgnoringOtherApps = 1 << 1
            let ok: BOOL = msg_send![app, activateWithOptions: 2u64];
            if ok != NO {
                Ok(format!("Focused '{}' (PID {}).", found.name, found.pid))
            } else {
                Err(format!("Failed to focus '{}'.", found.name))
            }
        }
    }

    pub fn run_osascript(script: &str) -> Result<String, String> {
        let output = Command::new("/usr/bin/osascript")
            .args(["-e", script])
            .output()
            .map_err(|e| format!("osascript failed: {e}"))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).trim().into())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().into())
        }
    }
}

#[tauri::command]
pub fn macos_check_permissions() -> Vec<PermissionState> {
    #[cfg(target_os = "macos")]
    {
        return mac::check_permissions();
    }
    #[cfg(not(target_os = "macos"))]
    Vec::new()
}

#[tauri::command]
pub fn macos_request_permission(pane: String) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        if pane == "screen_recording" {
            return Ok(mac::request_screen_capture());
        }
        mac::open_settings(&pane).map(|_| true)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pane;
        Err("macOS only".into())
    }
}

#[tauri::command]
pub fn macos_open_permission_settings(pane: String) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        return mac::open_settings(&pane);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pane;
        Err("macOS only".into())
    }
}

#[tauri::command]
pub fn macos_list_running_apps() -> Vec<RunningApp> {
    #[cfg(target_os = "macos")]
    {
        return mac::list_running_apps();
    }
    #[cfg(not(target_os = "macos"))]
    Vec::new()
}

#[tauri::command]
pub fn macos_list_windows() -> Vec<WindowInfo> {
    #[cfg(target_os = "macos")]
    {
        return mac::list_windows();
    }
    #[cfg(not(target_os = "macos"))]
    Vec::new()
}

#[tauri::command]
pub fn macos_launch_app(name: String) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        return mac::launch_app(&name);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = name;
        Err("macOS only".into())
    }
}

#[tauri::command]
pub fn macos_quit_app(name: String, force: bool, confirmed: bool) -> AutomationResult {
    #[cfg(target_os = "macos")]
    {
        return mac::quit_app(&name, force, confirmed);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (name, force, confirmed);
        AutomationResult {
            ok: false,
            requires_confirmation: false,
            message: "macOS only".into(),
            data: serde_json::json!({}),
        }
    }
}

#[tauri::command]
pub fn macos_focus_window(name: String) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        return mac::focus_app(&name);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = name;
        Err("macOS only".into())
    }
}

#[tauri::command]
pub fn macos_system_control(action: String, value: Option<serde_json::Value>) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        match action.as_str() {
            "get_volume" => {
                let out = mac::run_osascript("output volume of (get volume settings)")?;
                let level = out.trim().parse::<i32>().unwrap_or(0);
                Ok(serde_json::json!({ "volume": level }))
            }
            "set_volume" => {
                let level = value
                    .and_then(|v| v.as_i64())
                    .ok_or("Missing numeric volume level (0..100)")?
                    .clamp(0, 100);
                mac::run_osascript(&format!(
                    "set volume output volume {level} without output muted"
                ))?;
                Ok(serde_json::json!({ "volume": level }))
            }
            "get_dark_mode" => {
                let out = mac::run_osascript(
                    r#"tell application "System Events" to get dark mode of appearance preferences"#,
                )?;
                Ok(serde_json::json!({ "dark_mode": out == "true" }))
            }
            "set_dark_mode" => {
                let on = value.and_then(|v| v.as_bool()).ok_or("Missing boolean value")?;
                mac::run_osascript(&format!(
                    r#"tell application "System Events" to set dark mode of appearance preferences to {on}"#
                ))?;
                Ok(serde_json::json!({ "dark_mode": on }))
            }
            "set_wifi" => {
                let on = value.and_then(|v| v.as_bool()).ok_or("Missing boolean value")?;
                let state = if on { "on" } else { "off" };
                let output = std::process::Command::new("/usr/sbin/networksetup")
                    .args(["-setairportpower", "en0", state])
                    .output()
                    .map_err(|e| format!("networksetup failed: {e}"))?;
                if !output.status.success() {
                    return Err(String::from_utf8_lossy(&output.stderr).trim().into());
                }
                Ok(serde_json::json!({ "wifi": on }))
            }
            other => Err(format!("Unsupported system control action: {other}")),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (action, value);
        Err("macOS only".into())
    }
}

#[tauri::command]
pub fn macos_file_action(
    action: String,
    path: String,
    content: Option<String>,
    confirmed: bool,
) -> AutomationResult {
    let allow_ro = matches!(action.as_str(), "list" | "read");
    let resolved = match resolve_sandboxed_path_with_mode(&path, allow_ro) {
        Ok(p) => p,
        Err(msg) => {
            return AutomationResult {
                ok: false,
                requires_confirmation: false,
                message: msg,
                data: serde_json::json!({}),
            };
        }
    };
    match action.as_str() {
        "list" => match std::fs::read_dir(&resolved) {
            Ok(rd) => {
                let items: Vec<String> = rd
                    .flatten()
                    .filter(|e| !is_secret_path(&e.path()))
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect();
                AutomationResult {
                    ok: true,
                    requires_confirmation: false,
                    message: format!("Listed {} item(s).", items.len()),
                    data: serde_json::json!({ "entries": items }),
                }
            }
            Err(e) => AutomationResult {
                ok: false,
                requires_confirmation: false,
                message: format!("Failed to list directory: {e}"),
                data: serde_json::json!({}),
            },
        },
        "read" => match std::fs::read_to_string(&resolved) {
            Ok(text) => AutomationResult {
                ok: true,
                requires_confirmation: false,
                message: "Read file.".into(),
                data: serde_json::json!({ "content": text }),
            },
            Err(e) => AutomationResult {
                ok: false,
                requires_confirmation: false,
                message: format!("Failed to read file: {e}"),
                data: serde_json::json!({}),
            },
        },
        "write" => {
            if let Some(parent) = resolved.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            match std::fs::write(&resolved, content.unwrap_or_default()) {
                Ok(_) => AutomationResult {
                    ok: true,
                    requires_confirmation: false,
                    message: format!("Wrote {}.", resolved.display()),
                    data: serde_json::json!({ "path": resolved.to_string_lossy() }),
                },
                Err(e) => AutomationResult {
                    ok: false,
                    requires_confirmation: false,
                    message: format!("Failed to write file: {e}"),
                    data: serde_json::json!({}),
                },
            }
        }
        "delete" => {
            if !confirmed {
                return AutomationResult {
                    ok: false,
                    requires_confirmation: true,
                    message: format!("Deleting '{}' requires confirmation.", resolved.display()),
                    data: serde_json::json!({ "action": "delete", "path": resolved.to_string_lossy() }),
                };
            }
            let res = if resolved.is_dir() {
                std::fs::remove_dir_all(&resolved)
            } else {
                std::fs::remove_file(&resolved)
            };
            match res {
                Ok(_) => AutomationResult {
                    ok: true,
                    requires_confirmation: false,
                    message: format!("Deleted {}.", resolved.display()),
                    data: serde_json::json!({ "path": resolved.to_string_lossy() }),
                },
                Err(e) => AutomationResult {
                    ok: false,
                    requires_confirmation: false,
                    message: format!("Failed to delete: {e}"),
                    data: serde_json::json!({}),
                },
            }
        }
        other => AutomationResult {
            ok: false,
            requires_confirmation: false,
            message: format!("Unsupported file action: {other}"),
            data: serde_json::json!({}),
        },
    }
}

#[tauri::command]
pub fn macos_shell_exec(
    command: String,
    cwd: Option<String>,
    confirmed: bool,
) -> AutomationResult {
    if shell_requires_confirmation(&command) && !confirmed {
        return AutomationResult {
            ok: false,
            requires_confirmation: true,
            message: format!("Command requires confirmation: {command}"),
            data: serde_json::json!({ "action": "shell", "command": command }),
        };
    }
    let workdir = match cwd {
        Some(dir) => match resolve_sandboxed_path(&dir) {
            Ok(p) => p,
            Err(msg) => {
                return AutomationResult {
                    ok: false,
                    requires_confirmation: false,
                    message: msg,
                    data: serde_json::json!({}),
                };
            }
        },
        None => {
            let ws = PathBuf::from(super::home_dir())
                .join(".openjarvis")
                .join("workspace");
            let _ = std::fs::create_dir_all(&ws);
            ws
        }
    };
    match std::process::Command::new("/bin/zsh")
        .args(["-lc", &command])
        .current_dir(&workdir)
        .output()
    {
        Ok(out) => AutomationResult {
            ok: out.status.success(),
            requires_confirmation: false,
            message: if out.status.success() {
                "Command succeeded.".into()
            } else {
                format!("Command exited with code {:?}.", out.status.code())
            },
            data: serde_json::json!({
                "stdout": String::from_utf8_lossy(&out.stdout),
                "stderr": String::from_utf8_lossy(&out.stderr),
                "code": out.status.code(),
            }),
        },
        Err(e) => AutomationResult {
            ok: false,
            requires_confirmation: false,
            message: format!("Failed to spawn shell: {e}"),
            data: serde_json::json!({}),
        },
    }
}

#[tauri::command]
pub fn macos_apple_app(
    app: String,
    action: String,
    args: Option<serde_json::Value>,
    confirmed: bool,
) -> AutomationResult {
    #[cfg(target_os = "macos")]
    {
        let a = args.unwrap_or_else(|| serde_json::json!({}));
        let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        match (app.as_str(), action.as_str()) {
            ("mail", "send") if !confirmed => AutomationResult {
                ok: false,
                requires_confirmation: true,
                message: "Sending an email requires confirmation.".into(),
                data: serde_json::json!({ "action": "send_email", "args": a }),
            },
            ("mail", "list") | ("mail", "unread") => {
                let script = r#"tell application "Mail"
set accts to name of accounts
set msgs to messages of inbox
set totalInbox to count of msgs
set unreadInbox to unread count of inbox
set lim to 5
if totalInbox < lim then set lim to totalInbox
set out to {}
repeat with i from 1 to lim
set m to item i of msgs
set end of out to (sender of m) & " | " & (subject of m)
end repeat
set AppleScript's text item delimiters to ", "
return "accounts=" & (accts as text) & "; total=" & totalInbox & "; unread=" & unreadInbox & "; recent=" & (out as text)
end tell"#;
                match mac::run_osascript(script) {
                    Ok(out) => AutomationResult {
                        ok: true,
                        requires_confirmation: false,
                        message: "Read Mail.app inbox.".into(),
                        data: serde_json::json!({ "mail": out }),
                    },
                    Err(e) => AutomationResult {
                        ok: false,
                        requires_confirmation: false,
                        message: e,
                        data: serde_json::json!({}),
                    },
                }
            }
            ("notes", "list") => {
                let script = r#"tell application "Notes"
set c to count of notes
if c is 0 then return ""
if c > 10 then set c to 10
return name of notes 1 thru c
end tell"#;
                match mac::run_osascript(script) {
                    Ok(out) => AutomationResult {
                        ok: true,
                        requires_confirmation: false,
                        message: "Listed notes.".into(),
                        data: serde_json::json!({ "notes": out }),
                    },
                    Err(e) => AutomationResult {
                        ok: false,
                        requires_confirmation: false,
                        message: e,
                        data: serde_json::json!({}),
                    },
                }
            }
            ("notes", "create") => {
                let title = esc(a.get("title").and_then(|v| v.as_str()).unwrap_or("Howard Note"));
                let body = esc(a.get("body").and_then(|v| v.as_str()).unwrap_or(""));
                let script = format!(
                    r#"tell application "Notes" to make new note at folder "Notes" with properties {{name:"{title}", body:"{body}"}}"#
                );
                match mac::run_osascript(&script) {
                    Ok(_) => AutomationResult {
                        ok: true,
                        requires_confirmation: false,
                        message: format!("Created note '{title}'."),
                        data: serde_json::json!({}),
                    },
                    Err(e) => AutomationResult {
                        ok: false,
                        requires_confirmation: false,
                        message: e,
                        data: serde_json::json!({}),
                    },
                }
            }
            ("reminders", "list") => {
                let script = r#"tell application "Reminders" to get name of reminders whose completed is false"#;
                match mac::run_osascript(script) {
                    Ok(out) => AutomationResult {
                        ok: true,
                        requires_confirmation: false,
                        message: "Listed incomplete reminders.".into(),
                        data: serde_json::json!({ "reminders": out }),
                    },
                    Err(e) => AutomationResult {
                        ok: false,
                        requires_confirmation: false,
                        message: e,
                        data: serde_json::json!({}),
                    },
                }
            }
            ("calendar", "list") => {
                let script = r#"tell application "Calendar"
set calNames to name of calendars
set nowDate to current date
set endDate to nowDate + (30 * days)
set out to {}
repeat with c in calendars
set evs to (events of c whose start date >= nowDate and start date <= endDate)
repeat with e in evs
if (count of out) >= 10 then exit repeat
set end of out to (summary of e) & " @ " & (start date of e as string)
end repeat
if (count of out) >= 10 then exit repeat
end repeat
set AppleScript's text item delimiters to ", "
return "calendars=" & (calNames as text) & "; events=" & (out as text)
end tell"#;
                match mac::run_osascript(script) {
                    Ok(out) => AutomationResult {
                        ok: true,
                        requires_confirmation: false,
                        message: "Listed calendars and upcoming events.".into(),
                        data: serde_json::json!({ "events": out }),
                    },
                    Err(e) => AutomationResult {
                        ok: false,
                        requires_confirmation: false,
                        message: e,
                        data: serde_json::json!({}),
                    },
                }
            }
            _ => AutomationResult {
                ok: false,
                requires_confirmation: false,
                message: format!("Unsupported Apple app action: {app}.{action}"),
                data: serde_json::json!({}),
            },
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, action, args, confirmed);
        AutomationResult {
            ok: false,
            requires_confirmation: false,
            message: "macOS only".into(),
            data: serde_json::json!({}),
        }
    }
}

/// Headless CLI modes for TCC inspection (`--dump-permissions <path>`) and
/// single-source-of-truth RPC delegation (`--macos-rpc <json>`).
pub fn handle_cli_args() -> bool {
    let args: Vec<String> = std::env::args().collect();
    if let Some(idx) = args.iter().position(|a| a == "--dump-permissions") {
        let out_path = args.get(idx + 1).cloned();
        let bundle_id = current_bundle_id();
        let payload = serde_json::json!({
            "bundle_id": bundle_id,
            "executable": std::env::current_exe().ok().map(|p| p.to_string_lossy().into_owned()),
            "pid": std::process::id(),
            "permissions": macos_check_permissions(),
        });
        let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".into());
        if let Some(path) = out_path {
            let _ = std::fs::write(&path, &text);
        }
        println!("{text}");
        return true;
    }
    if let Some(idx) = args.iter().position(|a| a == "--macos-rpc") {
        let Some(raw) = args.get(idx + 1) else {
            eprintln!("missing JSON argument for --macos-rpc");
            return true;
        };
        let parsed: serde_json::Value = match serde_json::from_str(raw) {
            Ok(v) => v,
            Err(e) => {
                println!("{}", serde_json::json!({ "ok": false, "message": format!("bad json: {e}") }));
                return true;
            }
        };
        let cmd = parsed.get("cmd").and_then(|v| v.as_str()).unwrap_or("");
        let a = parsed.get("args").cloned().unwrap_or_else(|| serde_json::json!({}));
        let out = dispatch_rpc(cmd, &a);
        println!("{out}");
        return true;
    }
    false
}

fn current_bundle_id() -> Option<String> {
    #[cfg(target_os = "macos")]
    unsafe {
        use objc::{class, msg_send, sel, sel_impl};
        use std::ffi::CStr;
        use std::os::raw::c_char;
        let bundle: *mut objc::runtime::Object = msg_send![class!(NSBundle), mainBundle];
        if bundle.is_null() {
            return None;
        }
        let bid: *mut objc::runtime::Object = msg_send![bundle, bundleIdentifier];
        if bid.is_null() {
            return None;
        }
        let c: *const c_char = msg_send![bid, UTF8String];
        if c.is_null() {
            return None;
        }
        return Some(CStr::from_ptr(c).to_string_lossy().into_owned());
    }
    #[cfg(not(target_os = "macos"))]
    None
}

fn dispatch_rpc(cmd: &str, a: &serde_json::Value) -> serde_json::Value {
    let s = |k: &str| a.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let b = |k: &str| a.get(k).and_then(|v| v.as_bool()).unwrap_or(false);
    match cmd {
        "macos_check_permissions" => serde_json::json!({
            "bundle_id": current_bundle_id(),
            "permissions": macos_check_permissions(),
        }),
        "macos_list_running_apps" => serde_json::to_value(macos_list_running_apps()).unwrap_or_default(),
        "macos_list_windows" => serde_json::to_value(macos_list_windows()).unwrap_or_default(),
        "macos_launch_app" => match macos_launch_app(s("name")) {
            Ok(msg) => serde_json::json!({ "ok": true, "message": msg }),
            Err(msg) => serde_json::json!({ "ok": false, "message": msg }),
        },
        "macos_quit_app" => serde_json::to_value(macos_quit_app(s("name"), b("force"), b("confirmed"))).unwrap_or_default(),
        "macos_focus_window" => match macos_focus_window(s("name")) {
            Ok(msg) => serde_json::json!({ "ok": true, "message": msg }),
            Err(msg) => serde_json::json!({ "ok": false, "message": msg }),
        },
        "macos_system_control" => match macos_system_control(s("action"), a.get("value").cloned()) {
            Ok(data) => serde_json::json!({ "ok": true, "data": data }),
            Err(msg) => serde_json::json!({ "ok": false, "message": msg }),
        },
        "macos_file_action" => serde_json::to_value(macos_file_action(
            s("action"),
            s("path"),
            a.get("content").and_then(|v| v.as_str()).map(String::from),
            b("confirmed"),
        ))
        .unwrap_or_default(),
        "macos_shell_exec" => serde_json::to_value(macos_shell_exec(
            s("command"),
            a.get("cwd").and_then(|v| v.as_str()).map(String::from),
            b("confirmed"),
        ))
        .unwrap_or_default(),
        "macos_apple_app" => serde_json::to_value(macos_apple_app(
            s("app"),
            s("action"),
            a.get("args").cloned(),
            b("confirmed"),
        ))
        .unwrap_or_default(),
        other => serde_json::json!({ "ok": false, "message": format!("Unknown RPC cmd: {other}") }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_paths_are_blocked() {
        assert!(is_secret_path(Path::new("/Users/test/.ssh/id_rsa")));
        assert!(is_secret_path(Path::new("/Users/test/Documents/.env")));
        assert!(is_secret_path(Path::new("/Users/test/Desktop/cert.pem")));
        assert!(!is_secret_path(Path::new("/Users/test/Documents/notes.txt")));
    }

    #[test]
    fn traversal_and_outside_roots_are_rejected() {
        assert!(resolve_sandboxed_path("/etc/passwd").is_err());
        assert!(resolve_sandboxed_path("~/Desktop/../.ssh/config").is_err());
    }

    #[test]
    fn destructive_shell_commands_require_confirmation() {
        assert!(shell_requires_confirmation("sudo ls /"));
        assert!(shell_requires_confirmation("rm -rf ./tmp"));
        assert!(shell_requires_confirmation("echo ok && sudo id"));
        assert!(!shell_requires_confirmation("ls -la"));
        assert!(!shell_requires_confirmation("sw_vers"));
    }

    #[test]
    fn read_only_roots_allow_read_and_reject_write() {
        let tmp = std::env::temp_dir().join("howard_ro_sandbox_test");
        let _ = std::fs::create_dir_all(&tmp);
        let sample = tmp.join("README.md");
        let _ = std::fs::write(&sample, "hello");
        let prev = std::env::var("HOWARD_READONLY_DIRS").ok();
        std::env::set_var("HOWARD_READONLY_DIRS", tmp.to_string_lossy().as_ref());

        let ro_ok = resolve_sandboxed_path_with_mode(sample.to_string_lossy().as_ref(), true);
        let rw_err = resolve_sandboxed_path_with_mode(sample.to_string_lossy().as_ref(), false);
        let shell_err = macos_shell_exec("pwd".into(), Some(tmp.to_string_lossy().into_owned()), false);

        match prev {
            Some(v) => std::env::set_var("HOWARD_READONLY_DIRS", v),
            None => std::env::remove_var("HOWARD_READONLY_DIRS"),
        }
        let _ = std::fs::remove_dir_all(&tmp);

        assert!(ro_ok.is_ok(), "read-only access should succeed: {ro_ok:?}");
        assert!(
            rw_err.as_ref().err().is_some_and(|m| m.contains("read-only")),
            "write access should be blocked as read-only: {rw_err:?}"
        );
        assert!(!shell_err.ok && shell_err.message.contains("read-only"));
    }
}
