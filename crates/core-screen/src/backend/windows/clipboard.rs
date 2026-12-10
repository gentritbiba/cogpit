//! Plain text on the Win32 clipboard (`CF_UNICODETEXT`). Windows keeps what
//! is set until another program replaces it, so nothing has to stay running.

use std::ptr::null_mut;
use std::time::Duration;

use windows_sys::Win32::Foundation::{GetLastError, GlobalFree};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    SetClipboardData,
};
use windows_sys::Win32::System::Memory::{
    GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
};
use windows_sys::Win32::System::Ole::CF_UNICODETEXT;

use super::logic;
use crate::error::ScreenError;

const OPEN_ATTEMPTS: u32 = 20;
const OPEN_RETRY: Duration = Duration::from_millis(10);

/// The clipboard, open until dropped.
struct Open;

impl Open {
    /// Another program may hold it for a moment; give up after ~200 ms.
    fn new() -> Result<Self, ScreenError> {
        for _ in 0..OPEN_ATTEMPTS {
            if unsafe { OpenClipboard(null_mut()) } != 0 {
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

pub fn get() -> Result<Option<String>, ScreenError> {
    let _open = Open::new()?;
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
    let _open = Open::new()?;
    if unsafe { EmptyClipboard() } == 0 {
        return Err(failed("empty"));
    }
    let memory = unsafe { GlobalAlloc(GMEM_MOVEABLE, units.len() * 2) };
    if memory.is_null() {
        return Err(failed("allocate"));
    }
    let target = unsafe { GlobalLock(memory) }.cast::<u16>();
    if target.is_null() {
        unsafe { GlobalFree(memory) };
        return Err(failed("write"));
    }
    unsafe {
        std::ptr::copy_nonoverlapping(units.as_ptr(), target, units.len());
        GlobalUnlock(memory);
    }
    // On success the clipboard owns the memory.
    if unsafe { SetClipboardData(u32::from(CF_UNICODETEXT), memory) }.is_null() {
        let error = failed("set");
        unsafe { GlobalFree(memory) };
        return Err(error);
    }
    Ok(())
}

fn failed(what: &str) -> ScreenError {
    let error = unsafe { GetLastError() };
    ScreenError::Other(format!(
        "Windows could not {what} the clipboard (error {error})"
    ))
}
