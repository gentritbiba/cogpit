//! XKB keymaps for the virtual keyboard, as text the compositor compiles:
//! the base keymap `key` events use (the seat's own, or a US fallback), the
//! modifier bits each key sets in it, and throwaway keymaps that put the
//! characters of a `text` event on keys (the approach `wtype` takes).

use std::collections::{BTreeMap, HashMap};

/// Used when the seat has no keyboard to copy a keymap from.
pub(super) const FALLBACK: &str = "xkb_keymap {
xkb_keycodes { include \"evdev+aliases(qwerty)\" };
xkb_types { include \"complete\" };
xkb_compat { include \"complete\" };
xkb_symbols { include \"pc+us+inet(evdev)\" };
};
";

const XKB_OFFSET: u16 = 8;
const SHIFT: u32 = 1 << 0;
const LOCK: u32 = 1 << 1;
const CONTROL: u32 = 1 << 2;
const MOD1: u32 = 1 << 3;
const MOD2: u32 = 1 << 4;
const MOD4: u32 = 1 << 6;

const CAPS_LOCK: u16 = 58;
const NUM_LOCK: u16 = 69;

/// The real modifier bits each key sets, by evdev code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Modmap(HashMap<u16, u32>);

impl Modmap {
    /// What `pc+us` sets.
    pub fn fallback() -> Self {
        Self(HashMap::from([
            (42, SHIFT),
            (54, SHIFT),
            (29, CONTROL),
            (97, CONTROL),
            (56, MOD1),
            (100, MOD1),
            (125, MOD4),
            (126, MOD4),
            (CAPS_LOCK, LOCK),
            (NUM_LOCK, MOD2),
        ]))
    }

    /// Reads the `modifier_map` lines of a compiled keymap (as compositors
    /// send it), resolving key names through its `xkb_keycodes` section.
    pub fn parse(keymap: &str) -> Option<Self> {
        let mut codes: HashMap<&str, u16> = HashMap::new();
        let mut aliases: Vec<(&str, &str)> = Vec::new();
        let mut maps: Vec<(u32, &str)> = Vec::new();
        for statement in keymap.split(';') {
            let statement = statement.trim();
            if let Some(rest) = statement.strip_prefix("alias ") {
                if let Some((alias, real)) = rest.split_once('=') {
                    aliases.push((alias.trim(), real.trim()));
                }
            } else if let Some(rest) = statement.strip_prefix("modifier_map ") {
                let Some((name, keys)) = rest.split_once('{') else {
                    continue;
                };
                let Some(bit) = modifier_bit(name.trim()) else {
                    continue;
                };
                for key in keys.trim_end_matches('}').split(',') {
                    maps.push((bit, key.trim()));
                }
            } else if statement.starts_with('<')
                && let Some((name, code)) = statement.split_once('=')
                && let Ok(code) = code.trim().parse::<u16>()
            {
                codes.insert(name.trim(), code);
            }
        }
        for (alias, real) in aliases {
            if let Some(&code) = codes.get(real) {
                codes.entry(alias).or_insert(code);
            }
        }
        let mut masks: HashMap<u16, u32> = HashMap::new();
        for (bit, key) in maps {
            if let Some(&code) = codes.get(key)
                && code >= XKB_OFFSET
            {
                *masks.entry(code - XKB_OFFSET).or_default() |= bit;
            }
        }
        (!masks.is_empty()).then_some(Self(masks))
    }

    fn mask(&self, evdev: u16) -> u32 {
        self.0.get(&evdev).copied().unwrap_or(0)
    }
}

fn modifier_bit(name: &str) -> Option<u32> {
    let index = match name.to_ascii_lowercase().as_str() {
        "shift" => 0,
        "lock" => 1,
        "control" => 2,
        "mod1" => 3,
        "mod2" => 4,
        "mod3" => 5,
        "mod4" => 6,
        "mod5" => 7,
        _ => return None,
    };
    Some(1 << index)
}

/// The modifier state the virtual keyboard reports, which a virtual
/// keyboard must send itself: compositors do not derive it from its keys.
#[derive(Debug, Default)]
pub(super) struct Modifiers {
    held: BTreeMap<u16, u32>,
    locked: u32,
}

impl Modifiers {
    /// Records a key; returns the new `(depressed, locked)` masks when they changed.
    pub fn key(&mut self, modmap: &Modmap, evdev: u16, down: bool) -> Option<(u32, u32)> {
        let mask = modmap.mask(evdev);
        if mask == 0 {
            return None;
        }
        let before = self.masks();
        if matches!(evdev, CAPS_LOCK | NUM_LOCK) {
            if down {
                self.locked ^= mask;
            }
        } else if down {
            self.held.insert(evdev, mask);
        } else {
            self.held.remove(&evdev);
        }
        let after = self.masks();
        (after != before).then_some(after)
    }

    pub fn masks(&self) -> (u32, u32) {
        (
            self.held.values().fold(0, |all, mask| all | mask),
            self.locked,
        )
    }
}

/// Keys whose codes clients treat as ordinary characters, so a text
/// keymap never lands on Escape or a function key (`wtype`'s list).
const TEXT_KEYS: [u16; 48] = [
    2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 30, 31,
    32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 57,
];

/// A run of text and the keymap that types it: one key press per evdev code.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Batch {
    pub keymap: String,
    pub keys: Vec<u16>,
}

/// Splits `text` into batches of at most [`TEXT_KEYS`] distinct characters.
/// Newline types Return and tab types Tab (the crate has already turned
/// `\r\n` and `\r` into `\n`); other control characters are dropped.
pub(super) fn text_batches(text: &str) -> Vec<Batch> {
    let mut batches = Vec::new();
    let mut slots: Vec<String> = Vec::new();
    let mut keys = Vec::new();
    for character in text.chars() {
        let Some(keysym) = keysym_name(character) else {
            continue;
        };
        let slot = match slots.iter().position(|name| *name == keysym) {
            Some(slot) => slot,
            None => {
                if slots.len() == TEXT_KEYS.len() {
                    batches.push(batch(
                        &std::mem::take(&mut slots),
                        std::mem::take(&mut keys),
                    ));
                }
                slots.push(keysym);
                slots.len() - 1
            }
        };
        keys.push(TEXT_KEYS[slot]);
    }
    if !keys.is_empty() {
        batches.push(batch(&slots, keys));
    }
    batches
}

fn batch(keysyms: &[String], keys: Vec<u16>) -> Batch {
    let mut keymap =
        String::from("xkb_keymap {\nxkb_keycodes \"cogpit\" {\nminimum = 8;\nmaximum = 255;\n");
    for (slot, _) in keysyms.iter().enumerate() {
        keymap.push_str(&format!("<T{slot}> = {};\n", TEXT_KEYS[slot] + XKB_OFFSET));
    }
    keymap.push_str("};\nxkb_types \"cogpit\" { include \"complete\" };\n");
    keymap.push_str("xkb_compatibility \"cogpit\" { include \"complete\" };\n");
    keymap.push_str("xkb_symbols \"cogpit\" {\n");
    for (slot, keysym) in keysyms.iter().enumerate() {
        keymap.push_str(&format!("key <T{slot}> {{[ {keysym} ]}};\n"));
    }
    keymap.push_str("};\n};\n");
    Batch { keymap, keys }
}

/// The XKB keysym name that types `character`.
fn keysym_name(character: char) -> Option<String> {
    let name = match character {
        '\n' => "Return".into(),
        '\t' => "Tab".into(),
        character if character.is_control() => return None,
        character => format!("U{:04X}", u32::from(character)),
    };
    Some(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What xkbcommon writes for `pc+us` (shortened), plus an AltGr layout's line.
    const COMPILED: &str = "xkb_keymap {
xkb_keycodes \"evdev_aliases(qwerty)\" {
	minimum = 8;
	maximum = 255;
	<ESC>                = 9;
	<LFSH>               = 50;
	<RTSH>               = 62;
	<LCTL>               = 37;
	<LALT>               = 64;
	<CAPS>               = 66;
	<RALT>               = 108;
	<LWIN>               = 133;
	indicator 1 = \"Caps Lock\";
	alias <MENU>         = <COMP>;
	alias <LMTA>         = <LWIN>;
};
xkb_symbols \"pc_us\" {
	key <LFSH>               {	[         Shift_L ] };
	modifier_map Shift { <LFSH> };
	modifier_map Shift { <RTSH> };
	modifier_map Lock { <CAPS> };
	modifier_map Control { <LCTL> };
	modifier_map Mod1 { <LALT> };
	modifier_map Mod5 { <RALT> };
	modifier_map Mod4 { <LMTA>, <LWIN> };
};
};";

    #[test]
    fn a_compiled_keymaps_modifier_map_is_read() {
        let modmap = Modmap::parse(COMPILED).unwrap();
        assert_eq!(modmap.mask(42), SHIFT);
        assert_eq!(modmap.mask(54), SHIFT);
        assert_eq!(modmap.mask(29), CONTROL);
        assert_eq!(modmap.mask(56), MOD1);
        assert_eq!(modmap.mask(100), 1 << 7);
        assert_eq!(modmap.mask(125), MOD4);
        assert_eq!(modmap.mask(CAPS_LOCK), LOCK);
        assert_eq!(modmap.mask(1), 0);
        assert_eq!(Modmap::parse(FALLBACK), None);
    }

    #[test]
    fn modifiers_follow_held_keys_and_locks_toggle() {
        let modmap = Modmap::fallback();
        let mut modifiers = Modifiers::default();
        assert_eq!(modifiers.key(&modmap, 29, true), Some((CONTROL, 0)));
        assert_eq!(modifiers.key(&modmap, 42, true), Some((CONTROL | SHIFT, 0)));
        assert_eq!(modifiers.key(&modmap, 30, true), None);
        assert_eq!(modifiers.key(&modmap, 42, true), None);
        assert_eq!(modifiers.key(&modmap, 29, false), Some((SHIFT, 0)));
        assert_eq!(modifiers.key(&modmap, CAPS_LOCK, true), Some((SHIFT, LOCK)));
        assert_eq!(modifiers.key(&modmap, CAPS_LOCK, false), None);
        assert_eq!(modifiers.key(&modmap, CAPS_LOCK, true), Some((SHIFT, 0)));
        assert_eq!(modifiers.key(&modmap, 42, false), Some((0, 0)));
    }

    #[test]
    fn text_becomes_keys_on_a_keymap_of_its_characters() {
        let batches = text_batches("héé ✓\n\u{7}\u{1b}");
        assert_eq!(batches.len(), 1);
        let batch = &batches[0];
        assert_eq!(batch.keys, [2, 3, 3, 4, 5, 6]);
        for line in [
            "<T0> = 10;",
            "key <T0> {[ U0068 ]};",
            "key <T1> {[ U00E9 ]};",
            "key <T2> {[ U0020 ]};",
            "key <T3> {[ U2713 ]};",
            "key <T4> {[ Return ]};",
        ] {
            assert!(batch.keymap.contains(line), "{line} in {}", batch.keymap);
        }
        assert!(!batch.keymap.contains("<T5>"));
        assert!(text_batches("\u{7}").is_empty());
    }

    #[test]
    fn many_distinct_characters_split_into_batches() {
        let text: String = ('a'..='z').chain('A'..='Z').chain(['a']).collect();
        let batches = text_batches(&text);
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].keys.len(), 48);
        assert_eq!(batches[0].keys[47], 57);
        // Batch two starts over: W, X, Y, Z, then a again.
        assert_eq!(batches[1].keys, [2, 3, 4, 5, 6]);
        assert!(batches[1].keymap.contains("key <T4> {[ U0061 ]};"));
    }
}
