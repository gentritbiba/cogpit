//! Monitors: geometry from `EnumDisplayMonitors`, names from the display
//! configuration, scale from the monitor's effective DPI.

use std::collections::HashMap;
use std::mem::size_of;
use std::ptr::{null, null_mut};
use std::sync::Once;

use windows_sys::Win32::Devices::Display::{
    DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
    DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SOURCE_DEVICE_NAME,
    DISPLAYCONFIG_TARGET_DEVICE_NAME, DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes,
    QDC_ONLY_ACTIVE_PATHS, QueryDisplayConfig,
};
use windows_sys::Win32::Foundation::{
    ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, LPARAM, RECT, TRUE,
};
use windows_sys::Win32::Graphics::Gdi::{
    DISPLAY_DEVICEW, EnumDisplayDevicesW, EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR,
    MONITORINFO, MONITORINFOEXW,
};
use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows_sys::Win32::System::Threading::GetCurrentProcessId;
use windows_sys::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, DPI_AWARENESS_PER_MONITOR_AWARE,
    GetAwarenessFromDpiAwarenessContext, GetDpiForMonitor, GetThreadDpiAwarenessContext,
    MDT_EFFECTIVE_DPI, SetProcessDpiAwarenessContext,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, MONITORINFOF_PRIMARY, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};
use windows_sys::core::BOOL;

use super::logic::{Area, wide_str};
use crate::error::ScreenError;
use crate::types::DisplayInfo;

pub struct Monitor {
    pub handle: HMONITOR,
    /// `\\.\DISPLAY1`: the display's id.
    pub device: String,
    pub area: Area,
    pub primary: bool,
}

/// Makes the whole process per-monitor-v2 DPI aware, once. Nothing in the
/// core draws windows, and DPI awareness is per process, so the terminals'
/// ConPTY hosts are unaffected.
pub fn become_dpi_aware() -> Result<(), String> {
    static SET: Once = Once::new();
    SET.call_once(|| {
        // Fails when the awareness was already set; the check below decides.
        unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    });
    if is_per_monitor_aware() {
        Ok(())
    } else {
        Err("Windows did not let Cogpit become per-monitor DPI aware, so it cannot map the screen's pixels".into())
    }
}

pub fn is_per_monitor_aware() -> bool {
    let awareness = unsafe { GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()) };
    awareness == DPI_AWARENESS_PER_MONITOR_AWARE
}

/// Session 0 is where services run; it has no desktop a person sees.
pub fn in_service_session() -> bool {
    let mut session = u32::MAX;
    let known = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session) } != 0;
    known && session == 0
}

pub fn monitors() -> Vec<Monitor> {
    unsafe extern "system" fn each(handle: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
        let found = unsafe { &mut *(data as *mut Vec<Monitor>) };
        let mut info: MONITORINFOEXW = unsafe { std::mem::zeroed() };
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        let info_ptr = (&raw mut info).cast::<MONITORINFO>();
        if unsafe { GetMonitorInfoW(handle, info_ptr) } != 0 {
            let rect = info.monitorInfo.rcMonitor;
            found.push(Monitor {
                handle,
                device: wide_str(&info.szDevice),
                area: Area {
                    x: rect.left,
                    y: rect.top,
                    width: rect.right - rect.left,
                    height: rect.bottom - rect.top,
                },
                primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
            });
        }
        TRUE
    }
    let mut found: Vec<Monitor> = Vec::new();
    let data = (&raw mut found) as LPARAM;
    unsafe { EnumDisplayMonitors(null_mut(), null(), Some(each), data) };
    found
}

pub fn find(id: &str) -> Result<Monitor, ScreenError> {
    monitors()
        .into_iter()
        .find(|monitor| monitor.device == id)
        .ok_or_else(|| ScreenError::DisplayNotFound(id.into()))
}

pub fn list() -> Vec<DisplayInfo> {
    let names = friendly_names();
    monitors()
        .into_iter()
        .map(|monitor| DisplayInfo {
            name: names
                .get(&monitor.device)
                .cloned()
                .or_else(|| adapter_name(&monitor.device))
                .unwrap_or_else(|| monitor.device.clone()),
            x: monitor.area.x,
            y: monitor.area.y,
            width: monitor.area.width.max(0) as u32,
            height: monitor.area.height.max(0) as u32,
            scale: scale(monitor.handle),
            primary: monitor.primary,
            id: monitor.device,
        })
        .collect()
}

/// The bounding box of every monitor, in physical pixels.
pub fn virtual_desktop() -> Area {
    unsafe {
        Area {
            x: GetSystemMetrics(SM_XVIRTUALSCREEN),
            y: GetSystemMetrics(SM_YVIRTUALSCREEN),
            width: GetSystemMetrics(SM_CXVIRTUALSCREEN),
            height: GetSystemMetrics(SM_CYVIRTUALSCREEN),
        }
    }
}

fn scale(monitor: HMONITOR) -> f64 {
    let (mut x, mut y) = (0, 0);
    let result = unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y) };
    if result == 0 && x > 0 {
        f64::from(x) / 96.0
    } else {
        1.0
    }
}

/// Monitor names ("DELL U2720Q") by display device, from the active paths.
fn friendly_names() -> HashMap<String, String> {
    let mut names = HashMap::new();
    let Some(paths) = active_paths() else {
        return names;
    };
    for path in paths {
        let mut source: DISPLAYCONFIG_SOURCE_DEVICE_NAME = unsafe { std::mem::zeroed() };
        source.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
        source.header.size = size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32;
        source.header.adapterId = path.sourceInfo.adapterId;
        source.header.id = path.sourceInfo.id;
        let mut target: DISPLAYCONFIG_TARGET_DEVICE_NAME = unsafe { std::mem::zeroed() };
        target.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
        target.header.size = size_of::<DISPLAYCONFIG_TARGET_DEVICE_NAME>() as u32;
        target.header.adapterId = path.targetInfo.adapterId;
        target.header.id = path.targetInfo.id;
        let found = unsafe {
            DisplayConfigGetDeviceInfo(&mut source.header) == 0
                && DisplayConfigGetDeviceInfo(&mut target.header) == 0
        };
        let name = wide_str(&target.monitorFriendlyDeviceName);
        if found && !name.is_empty() {
            names
                .entry(wide_str(&source.viewGdiDeviceName))
                .or_insert(name);
        }
    }
    names
}

fn active_paths() -> Option<Vec<DISPLAYCONFIG_PATH_INFO>> {
    // The layout can change between asking for the sizes and the query.
    for _ in 0..3 {
        let (mut path_count, mut mode_count) = (0, 0);
        let sized = unsafe {
            GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
        };
        if sized != ERROR_SUCCESS {
            return None;
        }
        let mut paths: Vec<DISPLAYCONFIG_PATH_INFO> =
            vec![unsafe { std::mem::zeroed() }; path_count as usize];
        let mut modes: Vec<DISPLAYCONFIG_MODE_INFO> =
            vec![unsafe { std::mem::zeroed() }; mode_count as usize];
        let result = unsafe {
            QueryDisplayConfig(
                QDC_ONLY_ACTIVE_PATHS,
                &mut path_count,
                paths.as_mut_ptr(),
                &mut mode_count,
                modes.as_mut_ptr(),
                null_mut(),
            )
        };
        match result {
            ERROR_SUCCESS => {
                paths.truncate(path_count as usize);
                return Some(paths);
            }
            ERROR_INSUFFICIENT_BUFFER => continue,
            _ => return None,
        }
    }
    None
}

/// The name of the monitor on a display device, as Device Manager shows it.
fn adapter_name(device: &str) -> Option<String> {
    let wide: Vec<u16> = device.encode_utf16().chain([0]).collect();
    let mut info: DISPLAY_DEVICEW = unsafe { std::mem::zeroed() };
    info.cb = size_of::<DISPLAY_DEVICEW>() as u32;
    let found = unsafe { EnumDisplayDevicesW(wide.as_ptr(), 0, &mut info, 0) } != 0;
    let name = wide_str(&info.DeviceString);
    (found && !name.is_empty()).then_some(name)
}
