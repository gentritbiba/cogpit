//! Keys by their W3C `KeyboardEvent.code` name, the one list every backend
//! maps from. The evdev column lives here: X11 keycodes are evdev + 8, and the
//! wlr and portal backends send evdev codes as they are. `mac.rs` holds the
//! macOS column and `win.rs` the Windows one.

use std::fmt;

use serde::de::{self, Deserializer};
use serde::{Deserialize, Serialize, Serializer};

mod mac;
mod win;

macro_rules! keys {
    ($($code:ident = $evdev:literal,)*) => {
        /// A physical key, named by its W3C `code`.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub enum Key {
            $($code,)*
        }

        impl Key {
            pub const ALL: &[Key] = &[$(Key::$code,)*];

            /// The W3C `code` name.
            pub fn code(self) -> &'static str {
                match self {
                    $(Key::$code => stringify!($code),)*
                }
            }

            pub fn from_code(code: &str) -> Option<Key> {
                match code {
                    $(stringify!($code) => Some(Key::$code),)*
                    _ => None,
                }
            }

            /// The Linux input event code (`KEY_*` in `linux/input-event-codes.h`).
            pub fn evdev(self) -> u16 {
                match self {
                    $(Key::$code => $evdev,)*
                }
            }
        }
    };
}

keys! {
    // Writing system keys
    Backquote = 41,
    Backslash = 43,
    BracketLeft = 26,
    BracketRight = 27,
    Comma = 51,
    Digit0 = 11,
    Digit1 = 2,
    Digit2 = 3,
    Digit3 = 4,
    Digit4 = 5,
    Digit5 = 6,
    Digit6 = 7,
    Digit7 = 8,
    Digit8 = 9,
    Digit9 = 10,
    Equal = 13,
    IntlBackslash = 86,
    IntlRo = 89,
    IntlYen = 124,
    KeyA = 30,
    KeyB = 48,
    KeyC = 46,
    KeyD = 32,
    KeyE = 18,
    KeyF = 33,
    KeyG = 34,
    KeyH = 35,
    KeyI = 23,
    KeyJ = 36,
    KeyK = 37,
    KeyL = 38,
    KeyM = 50,
    KeyN = 49,
    KeyO = 24,
    KeyP = 25,
    KeyQ = 16,
    KeyR = 19,
    KeyS = 31,
    KeyT = 20,
    KeyU = 22,
    KeyV = 47,
    KeyW = 17,
    KeyX = 45,
    KeyY = 21,
    KeyZ = 44,
    Minus = 12,
    Period = 52,
    Quote = 40,
    Semicolon = 39,
    Slash = 53,
    // Functional keys
    AltLeft = 56,
    AltRight = 100,
    Backspace = 14,
    CapsLock = 58,
    ContextMenu = 127,
    ControlLeft = 29,
    ControlRight = 97,
    Enter = 28,
    MetaLeft = 125,
    MetaRight = 126,
    ShiftLeft = 42,
    ShiftRight = 54,
    Space = 57,
    Tab = 15,
    Convert = 92,
    KanaMode = 93,
    Lang1 = 122,
    Lang2 = 123,
    Lang3 = 90,
    Lang4 = 91,
    Lang5 = 85,
    NonConvert = 94,
    // Control pad and arrows
    Delete = 111,
    End = 107,
    Help = 138,
    Home = 102,
    Insert = 110,
    PageDown = 109,
    PageUp = 104,
    ArrowDown = 108,
    ArrowLeft = 105,
    ArrowRight = 106,
    ArrowUp = 103,
    // Numpad
    NumLock = 69,
    Numpad0 = 82,
    Numpad1 = 79,
    Numpad2 = 80,
    Numpad3 = 81,
    Numpad4 = 75,
    Numpad5 = 76,
    Numpad6 = 77,
    Numpad7 = 71,
    Numpad8 = 72,
    Numpad9 = 73,
    NumpadAdd = 78,
    NumpadComma = 121,
    NumpadDecimal = 83,
    NumpadDivide = 98,
    NumpadEnter = 96,
    NumpadEqual = 117,
    NumpadMultiply = 55,
    NumpadParenLeft = 179,
    NumpadParenRight = 180,
    NumpadSubtract = 74,
    // Function section
    Escape = 1,
    F1 = 59,
    F2 = 60,
    F3 = 61,
    F4 = 62,
    F5 = 63,
    F6 = 64,
    F7 = 65,
    F8 = 66,
    F9 = 67,
    F10 = 68,
    F11 = 87,
    F12 = 88,
    F13 = 183,
    F14 = 184,
    F15 = 185,
    F16 = 186,
    F17 = 187,
    F18 = 188,
    F19 = 189,
    F20 = 190,
    F21 = 191,
    F22 = 192,
    F23 = 193,
    F24 = 194,
    PrintScreen = 99,
    ScrollLock = 70,
    Pause = 119,
    // Media and application keys
    AudioVolumeMute = 113,
    AudioVolumeDown = 114,
    AudioVolumeUp = 115,
    MediaPlayPause = 164,
    MediaStop = 166,
    MediaTrackNext = 163,
    MediaTrackPrevious = 165,
    BrowserBack = 158,
    BrowserFavorites = 156,
    BrowserForward = 159,
    BrowserHome = 172,
    BrowserRefresh = 173,
    BrowserSearch = 217,
    BrowserStop = 128,
    LaunchMail = 155,
    Eject = 161,
    Power = 116,
    Sleep = 142,
    WakeUp = 143,
    // Legacy editing keys
    Again = 129,
    Copy = 133,
    Cut = 137,
    Find = 136,
    Open = 134,
    Paste = 135,
    Props = 130,
    Undo = 131,
}

impl Key {
    pub fn is_modifier(self) -> bool {
        matches!(
            self,
            Key::ShiftLeft
                | Key::ShiftRight
                | Key::ControlLeft
                | Key::ControlRight
                | Key::AltLeft
                | Key::AltRight
                | Key::MetaLeft
                | Key::MetaRight
        )
    }
}

impl fmt::Display for Key {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl Serialize for Key {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.code())
    }
}

impl<'de> Deserialize<'de> for Key {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let code = String::deserialize(deserializer)?;
        Key::from_code(&code).ok_or_else(|| de::Error::custom(format!("unknown key code `{code}`")))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn every_code_round_trips_and_maps_to_its_own_evdev_code() {
        let mut evdev = HashSet::new();
        for &key in Key::ALL {
            assert_eq!(Key::from_code(key.code()), Some(key));
            assert!(evdev.insert(key.evdev()), "{key} shares an evdev code");
            assert!(key.evdev() > 0 && key.evdev() < 0x2ff);
        }
        assert_eq!(Key::from_code("keya"), None);
        assert_eq!(Key::from_code("Ctrl"), None);
    }

    #[test]
    fn known_evdev_codes() {
        assert_eq!(Key::Escape.evdev(), 1);
        assert_eq!(Key::KeyA.evdev(), 30);
        assert_eq!(Key::Enter.evdev(), 28);
        assert_eq!(Key::ArrowUp.evdev(), 103);
        assert_eq!(Key::MetaLeft.evdev(), 125);
        assert_eq!(Key::F24.evdev(), 194);
    }

    #[test]
    fn serde_uses_the_code_name_and_names_an_unknown_one() {
        assert_eq!(
            serde_json::to_string(&Key::ControlLeft).unwrap(),
            "\"ControlLeft\""
        );
        let key: Key = serde_json::from_str("\"Numpad7\"").unwrap();
        assert_eq!(key, Key::Numpad7);
        let error = serde_json::from_str::<Key>("\"Hyper\"").unwrap_err();
        assert!(error.to_string().contains("unknown key code `Hyper`"));
    }
}
