//! The macOS column of the key table: `Key` → virtual key code (`kVK_*` in
//! HIToolbox's `Events.h`), following Chromium's `dom_code_data.inc`. Keys a
//! Mac keyboard does not have map to `None`. Compiled on every platform so
//! its tests run anywhere.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use super::Key;

impl Key {
    /// The macOS virtual key code, when a Mac keyboard has this key.
    pub(crate) fn mac(self) -> Option<u16> {
        let code = match self {
            Key::KeyA => 0x00,
            Key::KeyS => 0x01,
            Key::KeyD => 0x02,
            Key::KeyF => 0x03,
            Key::KeyH => 0x04,
            Key::KeyG => 0x05,
            Key::KeyZ => 0x06,
            Key::KeyX => 0x07,
            Key::KeyC => 0x08,
            Key::KeyV => 0x09,
            Key::IntlBackslash => 0x0A,
            Key::KeyB => 0x0B,
            Key::KeyQ => 0x0C,
            Key::KeyW => 0x0D,
            Key::KeyE => 0x0E,
            Key::KeyR => 0x0F,
            Key::KeyY => 0x10,
            Key::KeyT => 0x11,
            Key::Digit1 => 0x12,
            Key::Digit2 => 0x13,
            Key::Digit3 => 0x14,
            Key::Digit4 => 0x15,
            Key::Digit6 => 0x16,
            Key::Digit5 => 0x17,
            Key::Equal => 0x18,
            Key::Digit9 => 0x19,
            Key::Digit7 => 0x1A,
            Key::Minus => 0x1B,
            Key::Digit8 => 0x1C,
            Key::Digit0 => 0x1D,
            Key::BracketRight => 0x1E,
            Key::KeyO => 0x1F,
            Key::KeyU => 0x20,
            Key::BracketLeft => 0x21,
            Key::KeyI => 0x22,
            Key::KeyP => 0x23,
            Key::Enter => 0x24,
            Key::KeyL => 0x25,
            Key::KeyJ => 0x26,
            Key::Quote => 0x27,
            Key::KeyK => 0x28,
            Key::Semicolon => 0x29,
            Key::Backslash => 0x2A,
            Key::Comma => 0x2B,
            Key::Slash => 0x2C,
            Key::KeyN => 0x2D,
            Key::KeyM => 0x2E,
            Key::Period => 0x2F,
            Key::Tab => 0x30,
            Key::Space => 0x31,
            Key::Backquote => 0x32,
            Key::Backspace => 0x33,
            Key::Escape => 0x35,
            Key::MetaRight => 0x36,
            Key::MetaLeft => 0x37,
            Key::ShiftLeft => 0x38,
            Key::CapsLock => 0x39,
            Key::AltLeft => 0x3A,
            Key::ControlLeft => 0x3B,
            Key::ShiftRight => 0x3C,
            Key::AltRight => 0x3D,
            Key::ControlRight => 0x3E,
            Key::F17 => 0x40,
            Key::NumpadDecimal => 0x41,
            Key::NumpadMultiply => 0x43,
            Key::NumpadAdd => 0x45,
            Key::NumLock => 0x47,
            Key::AudioVolumeUp => 0x48,
            Key::AudioVolumeDown => 0x49,
            Key::AudioVolumeMute => 0x4A,
            Key::NumpadDivide => 0x4B,
            Key::NumpadEnter => 0x4C,
            Key::NumpadSubtract => 0x4E,
            Key::F18 => 0x4F,
            Key::F19 => 0x50,
            Key::NumpadEqual => 0x51,
            Key::Numpad0 => 0x52,
            Key::Numpad1 => 0x53,
            Key::Numpad2 => 0x54,
            Key::Numpad3 => 0x55,
            Key::Numpad4 => 0x56,
            Key::Numpad5 => 0x57,
            Key::Numpad6 => 0x58,
            Key::Numpad7 => 0x59,
            Key::F20 => 0x5A,
            Key::Numpad8 => 0x5B,
            Key::Numpad9 => 0x5C,
            Key::IntlYen => 0x5D,
            Key::IntlRo => 0x5E,
            Key::NumpadComma => 0x5F,
            Key::F5 => 0x60,
            Key::F6 => 0x61,
            Key::F7 => 0x62,
            Key::F3 => 0x63,
            Key::F8 => 0x64,
            Key::F9 => 0x65,
            Key::Lang2 => 0x66,
            Key::F11 => 0x67,
            Key::Lang1 => 0x68,
            Key::F13 => 0x69,
            Key::F16 => 0x6A,
            Key::F14 => 0x6B,
            Key::F10 => 0x6D,
            Key::ContextMenu => 0x6E,
            Key::F12 => 0x6F,
            Key::F15 => 0x71,
            // The Help key sits where PC keyboards have Insert, and browsers
            // on a Mac report it as `Insert`.
            Key::Insert => 0x72,
            Key::Home => 0x73,
            Key::PageUp => 0x74,
            Key::Delete => 0x75,
            Key::F4 => 0x76,
            Key::End => 0x77,
            Key::F2 => 0x78,
            Key::PageDown => 0x79,
            Key::F1 => 0x7A,
            Key::ArrowLeft => 0x7B,
            Key::ArrowRight => 0x7C,
            Key::ArrowDown => 0x7D,
            Key::ArrowUp => 0x7E,
            _ => return None,
        };
        Some(code)
    }

    /// Keys whose real events carry the numeric-pad flag.
    pub(crate) fn mac_numeric_pad(self) -> bool {
        matches!(
            self,
            Key::NumLock
                | Key::Numpad0
                | Key::Numpad1
                | Key::Numpad2
                | Key::Numpad3
                | Key::Numpad4
                | Key::Numpad5
                | Key::Numpad6
                | Key::Numpad7
                | Key::Numpad8
                | Key::Numpad9
                | Key::NumpadAdd
                | Key::NumpadComma
                | Key::NumpadDecimal
                | Key::NumpadDivide
                | Key::NumpadEnter
                | Key::NumpadEqual
                | Key::NumpadMultiply
                | Key::NumpadSubtract
                | Key::ArrowLeft
                | Key::ArrowRight
                | Key::ArrowDown
                | Key::ArrowUp
        )
    }

    /// Keys whose real events carry the Fn flag: arrows, the navigation
    /// block and the function row.
    pub(crate) fn mac_function(self) -> bool {
        matches!(
            self,
            Key::ArrowLeft
                | Key::ArrowRight
                | Key::ArrowDown
                | Key::ArrowUp
                | Key::Insert
                | Key::Home
                | Key::End
                | Key::PageUp
                | Key::PageDown
                | Key::Delete
                | Key::F1
                | Key::F2
                | Key::F3
                | Key::F4
                | Key::F5
                | Key::F6
                | Key::F7
                | Key::F8
                | Key::F9
                | Key::F10
                | Key::F11
                | Key::F12
                | Key::F13
                | Key::F14
                | Key::F15
                | Key::F16
                | Key::F17
                | Key::F18
                | Key::F19
                | Key::F20
        )
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    #[test]
    fn no_two_keys_share_a_mac_code() {
        let mut seen = HashMap::new();
        for &key in Key::ALL {
            if let Some(code) = key.mac() {
                assert!(code <= 0x7F, "{key} maps outside the kVK range");
                if let Some(other) = seen.insert(code, key) {
                    panic!("{key} and {other} share the mac code {code:#04x}");
                }
            }
        }
    }

    #[test]
    fn known_mac_codes() {
        assert_eq!(Key::KeyA.mac(), Some(0x00));
        assert_eq!(Key::KeyZ.mac(), Some(0x06));
        assert_eq!(Key::Digit0.mac(), Some(0x1D));
        assert_eq!(Key::Enter.mac(), Some(0x24));
        assert_eq!(Key::Backspace.mac(), Some(0x33));
        assert_eq!(Key::Delete.mac(), Some(0x75));
        assert_eq!(Key::MetaLeft.mac(), Some(0x37));
        assert_eq!(Key::AltRight.mac(), Some(0x3D));
        assert_eq!(Key::ArrowUp.mac(), Some(0x7E));
        assert_eq!(Key::F1.mac(), Some(0x7A));
        assert_eq!(Key::NumpadEnter.mac(), Some(0x4C));
    }

    #[test]
    fn every_key_a_typist_needs_has_a_mac_code() {
        let unmapped: Vec<_> = Key::ALL
            .iter()
            .filter(|key| key.mac().is_none())
            .map(|key| key.code())
            .collect();
        for code in unmapped.iter() {
            let key = Key::from_code(code).unwrap();
            assert!(
                !key.is_modifier()
                    && !code.starts_with("Key")
                    && !code.starts_with("Digit")
                    && !code.starts_with("Arrow"),
                "{code} has no mac code"
            );
        }
        // What a Mac keyboard does not have.
        assert_eq!(
            unmapped,
            [
                "Convert",
                "KanaMode",
                "Lang3",
                "Lang4",
                "Lang5",
                "NonConvert",
                "Help",
                "NumpadParenLeft",
                "NumpadParenRight",
                "F21",
                "F22",
                "F23",
                "F24",
                "PrintScreen",
                "ScrollLock",
                "Pause",
                "MediaPlayPause",
                "MediaStop",
                "MediaTrackNext",
                "MediaTrackPrevious",
                "BrowserBack",
                "BrowserFavorites",
                "BrowserForward",
                "BrowserHome",
                "BrowserRefresh",
                "BrowserSearch",
                "BrowserStop",
                "LaunchMail",
                "Eject",
                "Power",
                "Sleep",
                "WakeUp",
                "Again",
                "Copy",
                "Cut",
                "Find",
                "Open",
                "Paste",
                "Props",
                "Undo",
            ]
        );
    }

    #[test]
    fn flags_only_go_to_mapped_keys() {
        for &key in Key::ALL {
            if key.mac_numeric_pad() || key.mac_function() {
                assert!(key.mac().is_some(), "{key} is flagged but unmapped");
            }
        }
        assert!(Key::ArrowUp.mac_numeric_pad() && Key::ArrowUp.mac_function());
        assert!(!Key::KeyA.mac_numeric_pad() && !Key::KeyA.mac_function());
    }
}
