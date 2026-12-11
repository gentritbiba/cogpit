//! Plain text on the Win32 clipboard (`CF_UNICODETEXT`). Windows keeps what
//! is set until another program replaces it, so nothing has to stay running.

use std::ptr::{null, null_mut};
use std::time::Duration;

use windows_sys::Win32::Foundation::{GetLastError, GlobalFree, HGLOBAL, HWND};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    SetClipboardData,
};
use windows_sys::Win32::System::Memory::{
    GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
};
use windows_sys::Win32::System::Ole::CF_UNICODETEXT;
use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, HWND_MESSAGE};

use super::logic;
use crate::error::ScreenError;

const OPEN_ATTEMPTS: u32 = 20;
const OPEN_RETRY: Duration = Duration::from_millis(10);

/// The clipboard, open until dropped.
struct Open;

impl Open {
    /// Another program may hold it for a moment; give up after ~200 ms.
    fn new(owner: HWND) -> Result<Self, ScreenError> {
        for _ in 0..OPEN_ATTEMPTS {
            if unsafe { OpenClipboard(owner) } != 0 {
                return Ok(Self);
            }
            std::thread::sleep(OPEN_RETRY);
        }
        Err(ScreenError::Other(
            "Another program is holding the Windows clipboard".into(),
        ))
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        unsafe { CloseClipboard() };
    }
}

/// A message-only window to own what we put on the clipboard: opened
/// without an owner, `EmptyClipboard` leaves `SetClipboardData` failing.
struct Owner(HWND);

impl Owner {
    fn new() -> Result<Self, ScreenError> {
        let class: Vec<u16> = "STATIC".encode_utf16().chain([0]).collect();
        let window = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                null(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                null_mut(),
                null_mut(),
                null(),
            )
        };
        if window.is_null() {
            return Err(failed("create a window for"));
        }
        Ok(Self(window))
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        unsafe { DestroyWindow(self.0) };
    }
}

/// Global memory freed when dropped, unless the clipboard took it.
struct Memory(HGLOBAL);

impl Drop for Memory {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { GlobalFree(self.0) };
        }
    }
}

pub fn get() -> Result<Option<String>, ScreenError> {
    let _open = Open::new(null_mut())?;
    let format = u32::from(CF_UNICODETEXT);
    if unsafe { IsClipboardFormatAvailable(format) } == 0 {
        return Ok(None);
    }
    let handle = unsafe { GetClipboardData(format) };
    if handle.is_null() {
        return Ok(None);
    }
    let units = unsafe { GlobalSize(handle) } / 2;
    let data = unsafe { GlobalLock(handle) }.cast::<u16>();
    if data.is_null() {
        return Err(failed("read"));
    }
    let text = logic::clipboard_text(unsafe { std::slice::from_raw_parts(data, units) });
    unsafe { GlobalUnlock(handle) };
    Ok(Some(text))
}

pub fn set(text: &str) -> Result<(), ScreenError> {
    let units = logic::clipboard_units(text);
    let mut memory = Memory(unsafe { GlobalAlloc(GMEM_MOVEABLE, units.len() * 2) });
    if memory.0.is_null() {
        return Err(failed("allocate memory for"));
    }
    let target = unsafe { GlobalLock(memory.0) }.cast::<u16>();
    if target.is_null() {
        return Err(failed("write"));
    }
    unsafe {
        std::ptr::copy_nonoverlapping(units.as_ptr(), target, units.len());
        GlobalUnlock(memory.0);
    }
    let owner = Owner::new()?;
    let _open = Open::new(owner.0)?;
    if unsafe { EmptyClipboard() } == 0 {
        return Err(failed("empty"));
    }
    if unsafe { SetClipboardData(u32::from(CF_UNICODETEXT), memory.0) }.is_null() {
        return Err(failed("set"));
    }
    memory.0 = null_mut();
    Ok(())
}

fn failed(what: &str) -> ScreenError {
    let error = unsafe { GetLastError() };
    ScreenError::Other(format!(
        "Windows could not {what} the clipboard (error {error})"
    ))
}
