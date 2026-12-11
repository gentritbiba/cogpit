//! The Windows column of the key table: `Key` → scan code (with its extended
//! flag) and virtual key. Filled by the Windows backend; compiled on every
//! platform so its tests run anywhere.
//!
//! Keys go in by scan code (`KEYEVENTF_SCANCODE`), so they name the physical
//! key whatever the layout, as `code` does. Media, browser, Help, Pause and
//! NumLock go in by virtual key: Windows acts on those keys through their VK.

use super::Key;

/// How `SendInput` presses one key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WinKey {
    /// Set 1 scan code, without its `E0` prefix.
    pub scan: u16,
    /// The `E0` prefix (`KEYEVENTF_EXTENDEDKEY`).
    pub extended: bool,
    /// Non-zero: send this virtual key, with `scan` as a hint.
    pub vk: u16,
}

const fn s(scan: u16) -> Option<WinKey> {
    Some(WinKey {
        scan,
        extended: false,
        vk: 0,
    })
}

const fn e(scan: u16) -> Option<WinKey> {
    Some(WinKey {
        scan,
        extended: true,
        vk: 0,
    })
}

const fn v(vk: u16, scan: u16, extended: bool) -> Option<WinKey> {
    Some(WinKey { scan, extended, vk })
}

impl Key {
    /// The Windows key, or `None` when Windows has no key for this code.
    pub fn windows(self) -> Option<WinKey> {
        match self {
            Key::Backquote => s(0x29),
            Key::Backslash => s(0x2B),
            Key::BracketLeft => s(0x1A),
            Key::BracketRight => s(0x1B),
            Key::Comma => s(0x33),
            Key::Digit0 => s(0x0B),
            Key::Digit1 => s(0x02),
            Key::Digit2 => s(0x03),
            Key::Digit3 => s(0x04),
            Key::Digit4 => s(0x05),
            Key::Digit5 => s(0x06),
            Key::Digit6 => s(0x07),
            Key::Digit7 => s(0x08),
            Key::Digit8 => s(0x09),
            Key::Digit9 => s(0x0A),
            Key::Equal => s(0x0D),
            Key::IntlBackslash => s(0x56),
            Key::IntlRo => s(0x73),
            Key::IntlYen => s(0x7D),
            Key::KeyA => s(0x1E),
            Key::KeyB => s(0x30),
            Key::KeyC => s(0x2E),
            Key::KeyD => s(0x20),
            Key::KeyE => s(0x12),
            Key::KeyF => s(0x21),
            Key::KeyG => s(0x22),
            Key::KeyH => s(0x23),
            Key::KeyI => s(0x17),
            Key::KeyJ => s(0x24),
            Key::KeyK => s(0x25),
            Key::KeyL => s(0x26),
            Key::KeyM => s(0x32),
            Key::KeyN => s(0x31),
            Key::KeyO => s(0x18),
            Key::KeyP => s(0x19),
            Key::KeyQ => s(0x10),
            Key::KeyR => s(0x13),
            Key::KeyS => s(0x1F),
            Key::KeyT => s(0x14),
            Key::KeyU => s(0x16),
            Key::KeyV => s(0x2F),
            Key::KeyW => s(0x11),
            Key::KeyX => s(0x2D),
            Key::KeyY => s(0x15),
            Key::KeyZ => s(0x2C),
            Key::Minus => s(0x0C),
            Key::Period => s(0x34),
            Key::Quote => s(0x28),
            Key::Semicolon => s(0x27),
            Key::Slash => s(0x35),
            Key::AltLeft => s(0x38),
            Key::AltRight => e(0x38),
            Key::Backspace => s(0x0E),
            Key::CapsLock => s(0x3A),
            Key::ContextMenu => e(0x5D),
            Key::ControlLeft => s(0x1D),
            Key::ControlRight => e(0x1D),
            Key::Enter => s(0x1C),
            Key::MetaLeft => e(0x5B),
            Key::MetaRight => e(0x5C),
            Key::ShiftLeft => s(0x2A),
            Key::ShiftRight => s(0x36),
            Key::Space => s(0x39),
            Key::Tab => s(0x0F),
            Key::Convert => s(0x79),
            Key::KanaMode => s(0x70),
            Key::Lang1 => s(0x72),
            Key::Lang2 => s(0x71),
            Key::Lang3 => s(0x78),
            Key::Lang4 => s(0x77),
            Key::NonConvert => s(0x7B),
            Key::Delete => e(0x53),
            Key::End => e(0x4F),
            Key::Help => v(0x2F, 0, false),
            Key::Home => e(0x47),
            Key::Insert => e(0x52),
            Key::PageDown => e(0x51),
            Key::PageUp => e(0x49),
            Key::ArrowDown => e(0x50),
            Key::ArrowLeft => e(0x4B),
            Key::ArrowRight => e(0x4D),
            Key::ArrowUp => e(0x48),
            Key::NumLock => v(0x90, 0x45, true),
            Key::Numpad0 => s(0x52),
            Key::Numpad1 => s(0x4F),
            Key::Numpad2 => s(0x50),
            Key::Numpad3 => s(0x51),
            Key::Numpad4 => s(0x4B),
            Key::Numpad5 => s(0x4C),
            Key::Numpad6 => s(0x4D),
            Key::Numpad7 => s(0x47),
            Key::Numpad8 => s(0x48),
            Key::Numpad9 => s(0x49),
            Key::NumpadAdd => s(0x4E),
            Key::NumpadComma => s(0x7E),
            Key::NumpadDecimal => s(0x53),
            Key::NumpadDivide => e(0x35),
            Key::NumpadEnter => e(0x1C),
            Key::NumpadEqual => s(0x59),
            Key::NumpadMultiply => s(0x37),
            Key::NumpadSubtract => s(0x4A),
            Key::Escape => s(0x01),
            Key::F1 => s(0x3B),
            Key::F2 => s(0x3C),
            Key::F3 => s(0x3D),
            Key::F4 => s(0x3E),
            Key::F5 => s(0x3F),
            Key::F6 => s(0x40),
            Key::F7 => s(0x41),
            Key::F8 => s(0x42),
            Key::F9 => s(0x43),
            Key::F10 => s(0x44),
            Key::F11 => s(0x57),
            Key::F12 => s(0x58),
            Key::F13 => s(0x64),
            Key::F14 => s(0x65),
            Key::F15 => s(0x66),
            Key::F16 => s(0x67),
            Key::F17 => s(0x68),
            Key::F18 => s(0x69),
            Key::F19 => s(0x6A),
            Key::F20 => s(0x6B),
            Key::F21 => s(0x6C),
            Key::F22 => s(0x6D),
            Key::F23 => s(0x6E),
            Key::F24 => s(0x76),
            Key::PrintScreen => e(0x37),
            Key::ScrollLock => s(0x46),
            Key::Pause => v(0x13, 0x45, false),
            Key::AudioVolumeMute => v(0xAD, 0x20, true),
            Key::AudioVolumeDown => v(0xAE, 0x2E, true),
            Key::AudioVolumeUp => v(0xAF, 0x30, true),
            Key::MediaPlayPause => v(0xB3, 0x22, true),
            Key::MediaStop => v(0xB2, 0x24, true),
            Key::MediaTrackNext => v(0xB0, 0x19, true),
            Key::MediaTrackPrevious => v(0xB1, 0x10, true),
            Key::BrowserBack => v(0xA6, 0x6A, true),
            Key::BrowserFavorites => v(0xAB, 0x66, true),
            Key::BrowserForward => v(0xA7, 0x69, true),
            Key::BrowserHome => v(0xAC, 0x32, true),
            Key::BrowserRefresh => v(0xA8, 0x67, true),
            Key::BrowserSearch => v(0xAA, 0x65, true),
            Key::BrowserStop => v(0xA9, 0x68, true),
            Key::LaunchMail => v(0xB4, 0x6C, true),
            Key::Power => e(0x5E),
            Key::Sleep => v(0x5F, 0x5F, true),
            Key::WakeUp => e(0x63),
            // No Windows scan code or virtual key.
            Key::Lang5
            | Key::NumpadParenLeft
            | Key::NumpadParenRight
            | Key::Eject
            | Key::Again
            | Key::Copy
            | Key::Cut
            | Key::Find
            | Key::Open
            | Key::Paste
            | Key::Props
            | Key::Undo => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    #[test]
    fn scan_codes_are_set_one_and_never_shared() {
        let mut seen = HashMap::new();
        for &key in Key::ALL {
            let Some(win) = key.windows() else { continue };
            assert!(
                win.scan < 0x80,
                "{key}: {:#x} is not a set 1 make code",
                win.scan
            );
            if win.vk != 0 {
                continue;
            }
            assert_ne!(win.scan, 0, "{key} has neither a scan code nor a VK");
            if let Some(other) = seen.insert((win.scan, win.extended), key) {
                panic!("{key} and {other} share a scan code");
            }
        }
    }

    #[test]
    fn the_main_block_matches_the_evdev_column() {
        // evdev numbers the AT keys by their set 1 make codes.
        let mut checked = 0;
        for &key in Key::ALL {
            if let Some(WinKey {
                scan,
                extended: false,
                vk: 0,
            }) = key.windows()
                && scan <= 0x58
            {
                assert_eq!(key.evdev(), scan, "{key}");
                checked += 1;
            }
        }
        assert!(checked > 80, "only {checked} keys checked");
    }

    #[test]
    fn known_keys() {
        assert_eq!(key(Key::KeyA), (0x1E, false, 0));
        assert_eq!(key(Key::ArrowUp), (0x48, true, 0));
        assert_eq!(key(Key::Numpad8), (0x48, false, 0));
        assert_eq!(key(Key::NumpadEnter), (0x1C, true, 0));
        assert_eq!(key(Key::ControlRight), (0x1D, true, 0));
        assert_eq!(key(Key::MetaLeft), (0x5B, true, 0));
        assert_eq!(key(Key::F24), (0x76, false, 0));
        assert_eq!(key(Key::Pause), (0x45, false, 0x13));
        assert_eq!(key(Key::NumLock), (0x45, true, 0x90));
        assert_eq!(key(Key::MediaPlayPause), (0x22, true, 0xB3));
    }

    #[test]
    fn only_keys_windows_lacks_are_unmapped() {
        let unmapped: Vec<_> = Key::ALL
            .iter()
            .filter(|key| key.windows().is_none())
            .map(|key| key.code())
            .collect();
        assert_eq!(
            unmapped,
            [
                "Lang5",
                "NumpadParenLeft",
                "NumpadParenRight",
                "Eject",
                "Again",
                "Copy",
                "Cut",
                "Find",
                "Open",
                "Paste",
                "Props",
                "Undo"
            ]
        );
    }

    fn key(key: Key) -> (u16, bool, u16) {
        let win = key.windows().unwrap();
        (win.scan, win.extended, win.vk)
    }
}
