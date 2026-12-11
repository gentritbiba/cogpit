//! `SendInput`, and whether the desktop that has the keyboard is ours.

use std::mem::size_of;
use std::time::Duration;

use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, FALSE, GetLastError};
use windows_sys::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_READOBJECTS, GetUserObjectInformationW, OpenInputDesktop, UOI_NAME,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
    KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
    MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, MOUSEINPUT,
    SendInput,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON};

use super::displays;
use super::logic::{self, Stroke, wide_str};
use crate::error::ScreenError;
use crate::input::{InputEvent, to_pixel};

const _: () = {
    assert!(logic::KEYEVENTF_EXTENDEDKEY == KEYEVENTF_EXTENDEDKEY);
    assert!(logic::KEYEVENTF_KEYUP == KEYEVENTF_KEYUP);
    assert!(logic::KEYEVENTF_UNICODE == KEYEVENTF_UNICODE);
    assert!(logic::KEYEVENTF_SCANCODE == KEYEVENTF_SCANCODE);
    assert!(logic::MOUSEEVENTF_MOVE == MOUSEEVENTF_MOVE);
    assert!(logic::MOUSEEVENTF_LEFTDOWN == MOUSEEVENTF_LEFTDOWN);
    assert!(logic::MOUSEEVENTF_LEFTUP == MOUSEEVENTF_LEFTUP);
    assert!(logic::MOUSEEVENTF_RIGHTDOWN == MOUSEEVENTF_RIGHTDOWN);
    assert!(logic::MOUSEEVENTF_RIGHTUP == MOUSEEVENTF_RIGHTUP);
    assert!(logic::MOUSEEVENTF_MIDDLEDOWN == MOUSEEVENTF_MIDDLEDOWN);
    assert!(logic::MOUSEEVENTF_MIDDLEUP == MOUSEEVENTF_MIDDLEUP);
    assert!(logic::MOUSEEVENTF_XDOWN == MOUSEEVENTF_XDOWN);
    assert!(logic::MOUSEEVENTF_XUP == MOUSEEVENTF_XUP);
    assert!(logic::MOUSEEVENTF_WHEEL == MOUSEEVENTF_WHEEL);
    assert!(logic::MOUSEEVENTF_HWHEEL == MOUSEEVENTF_HWHEEL);
    assert!(logic::MOUSEEVENTF_VIRTUALDESK == MOUSEEVENTF_VIRTUALDESK);
    assert!(logic::MOUSEEVENTF_ABSOLUTE == MOUSEEVENTF_ABSOLUTE);
};

/// Long text goes in batches so the focused app's input queue keeps up.
const BATCH: usize = 256;
const BATCH_PAUSE: Duration = Duration::from_millis(2);

/// `Locked` while another desktop (the secure desktop) has the keyboard.
pub fn reachable() -> Result<(), ScreenError> {
    let name = match input_desktop() {
        Ok(name) => Some(name),
        Err(ERROR_ACCESS_DENIED) => None,
        // Nothing says it is locked; let the call itself fail if it must.
        Err(_) => return Ok(()),
    };
    match logic::locked_reason(name.as_deref()) {
        Some(reason) => Err(ScreenError::Locked(reason)),
        None => Ok(()),
    }
}

fn input_desktop() -> Result<String, u32> {
    let desktop = unsafe { OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS) };
    if desktop.is_null() {
        return Err(unsafe { GetLastError() });
    }
    let mut name = [0u16; 64];
    let mut needed = 0;
    let read = unsafe {
        GetUserObjectInformationW(
            desktop,
            UOI_NAME,
            name.as_mut_ptr().cast(),
            size_of::<[u16; 64]>() as u32,
            &mut needed,
        )
    };
    let error = unsafe { GetLastError() };
    unsafe { CloseDesktop(desktop) };
    if read == 0 {
        return Err(error);
    }
    Ok(wide_str(&name))
}

pub fn inject(display: &str, event: &InputEvent) -> Result<(), ScreenError> {
    reachable()?;
    let strokes = match event {
        InputEvent::Move { x, y } => {
            let area = displays::find(display)?.area;
            let x = area.x + to_pixel(*x, area.width.max(0) as u32) as i32;
            let y = area.y + to_pixel(*y, area.height.max(0) as u32) as i32;
            vec![logic::move_stroke(x, y, displays::virtual_desktop())]
        }
        InputEvent::Button { button, action } => {
            let swapped = unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0;
            vec![logic::button_stroke(*button, *action, swapped)]
        }
        InputEvent::Scroll { dx, dy } => logic::scroll_strokes(*dx, *dy),
        InputEvent::Key { code, action } => {
            vec![logic::key_stroke(*code, *action).ok_or(ScreenError::Unsupported)?]
        }
        InputEvent::Text { text } => logic::text_strokes(text),
    };
    let inputs: Vec<INPUT> = strokes.iter().map(to_input).collect();
    for (index, batch) in inputs.chunks(BATCH).enumerate() {
        if index > 0 {
            std::thread::sleep(BATCH_PAUSE);
        }
        send(batch)?;
    }
    Ok(())
}

/// Input of no distance, which wakes every monitor. Windows cannot say
/// when they are back, so it returns once the input is taken.
pub fn wake(display: &str) -> Result<(), ScreenError> {
    displays::find(display)?;
    reachable()?;
    send(&[to_input(&logic::wake_stroke())])
}

fn send(inputs: &[INPUT]) -> Result<(), ScreenError> {
    let count = inputs.len() as u32;
    let sent = unsafe { SendInput(count, inputs.as_ptr(), size_of::<INPUT>() as i32) };
    if sent == count {
        return Ok(());
    }
    let error = unsafe { GetLastError() };
    reachable()?;
    Err(ScreenError::Other(format!(
        "Windows took {sent} of {count} input events (error {error})"
    )))
}

fn to_input(stroke: &Stroke) -> INPUT {
    match *stroke {
        Stroke::Key { vk, scan, flags } => INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        },
        Stroke::Mouse {
            dx,
            dy,
            data,
            flags,
        } => INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    mouseData: data as u32,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        },
    }
}

#[cfg(test)]
pub fn cursor_position() -> (i32, i32) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut point = POINT { x: 0, y: 0 };
    unsafe { GetCursorPos(&mut point) };
    (point.x, point.y)
}

#[cfg(test)]
pub fn is_down(vk: i32) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    (unsafe { GetAsyncKeyState(vk) } as u16) & 0x8000 != 0
}
