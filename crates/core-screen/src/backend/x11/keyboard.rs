//! Typing Unicode text through XTest. A character the active layout has
//! (unshifted or with Shift) is typed with its key. Any other gets a keycode
//! no key uses, mapped to its keysym, as xdotool does; unlike xdotool the
//! keycode keeps that keysym until the backend closes (borrowed keycodes are
//! reused oldest first once none is free), so an application that reads the
//! key late still finds the character it was typed with. Modifier keys Cogpit
//! holds and Caps Lock are let go while typing and put back after. Modifiers
//! the person holds are theirs: text is refused until they let go, since it
//! would come out changed.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use x11rb::connection::Connection;
use x11rb::cookie::VoidCookie;
use x11rb::protocol::xproto::{ConnectionExt as _, KEY_PRESS_EVENT, KEY_RELEASE_EVENT, Window};
use x11rb::protocol::xtest::ConnectionExt as _;

use super::connect::XConnection;
use super::{lock, lost, refused};
use crate::error::ScreenError;

const SHIFT_L: u32 = 0xffe1;
const CAPS_LOCK: u32 = 0xffe5;
const NUM_LOCK: u32 = 0xff7f;
const LOCK_MASK: u16 = 1 << 1;
/// Shift, Lock, Control and Mod1-5 in a key event's state.
const MODIFIERS_MASK: u16 = 0xff;
/// How long clients get to take in a changed keyboard map before the key
/// typed with it arrives.
const REMAP_SETTLE: Duration = Duration::from_millis(15);
/// How long ago a borrowed keycode must last have typed before it is given
/// another keysym, so a slow application has read its key by then.
const REUSE_AFTER: Duration = Duration::from_secs(2);
/// How often to pick again when other clients keep taking the keycode picked.
const PICK_ATTEMPTS: usize = 3;

/// The keysym that types `character`, or `None` for a control character
/// nothing types.
pub(super) fn keysym_for(character: char) -> Option<u32> {
    let code = u32::from(character);
    Some(match character {
        '\n' => 0xff0d,
        '\t' => 0xff09,
        '\u{8}' => 0xff08,
        '\u{1b}' => 0xff1b,
        ' '..='~' | '\u{a0}'..='\u{ff}' => code,
        _ if character.is_control() => return None,
        _ => 0x0100_0000 + code,
    })
}

/// The core keyboard map: `per_keycode` keysyms for each keycode from `min`.
/// On an XKB server columns 0-1 are the first layout's two levels and
/// columns 2-3 the second's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct KeyMap {
    pub min: u8,
    pub per_keycode: u8,
    pub keysyms: Vec<u32>,
}

impl KeyMap {
    pub fn fetch(connection: &XConnection) -> Result<Self, ScreenError> {
        let setup = connection.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let reply = connection
            .get_keyboard_mapping(min, max - min + 1)
            .map_err(lost)?
            .reply()
            .map_err(refused)?;
        Ok(Self {
            min,
            per_keycode: reply.keysyms_per_keycode,
            keysyms: reply.keysyms,
        })
    }

    fn width(&self) -> usize {
        usize::from(self.per_keycode.max(1))
    }

    fn keycodes(&self) -> impl DoubleEndedIterator<Item = (u8, &[u32])> {
        self.keysyms
            .chunks(self.width())
            .enumerate()
            .map(|(index, syms)| (self.min + index as u8, syms))
    }

    fn syms(&self, keycode: u8) -> &[u32] {
        let at = usize::from(keycode.saturating_sub(self.min)) * self.width();
        self.keysyms.get(at..at + self.width()).unwrap_or_default()
    }

    /// A keycode that types `keysym` in layout `group` unshifted (`false`)
    /// or with Shift (`true`). Only the first two layouts are in the core map.
    pub fn find(&self, keysym: u32, group: usize) -> Option<(u8, bool)> {
        let column = |column: usize| {
            self.keycodes()
                .find(|(_, syms)| syms.get(column) == Some(&keysym))
                .map(|(keycode, _)| keycode)
        };
        let base = 2 * group;
        if group > 1 || base + 1 >= self.width() {
            return None;
        }
        column(base)
            .map(|keycode| (keycode, false))
            .or_else(|| column(base + 1).map(|keycode| (keycode, true)))
    }

    /// A keycode no key uses: no keysym at all.
    pub fn spare(&self) -> Option<u8> {
        self.keycodes()
            .rev()
            .find(|(_, syms)| syms.iter().all(|&sym| sym == 0))
            .map(|(keycode, _)| keycode)
    }

    pub fn holds_only(&self, keycode: u8, keysym: u32) -> bool {
        holds_only(self.syms(keycode), keysym)
    }

    fn set(&mut self, keycode: u8, keysym: u32) {
        let width = self.width();
        let at = usize::from(keycode - self.min) * width;
        self.keysyms[at..at + width].fill(keysym);
    }
}

/// Whether a keycode's keysyms are only `keysym` (0: none at all), as Cogpit
/// maps them. The server keeps the columns its layouts use and empties the rest.
fn holds_only(syms: &[u32], keysym: u32) -> bool {
    syms.first() == Some(&keysym) && syms.iter().all(|&sym| sym == keysym || sym == 0)
}

/// Gives `keycode` only `keysym` (0: none) if it still holds only `expected`,
/// with the server grabbed so no other client changes the map in between.
/// Whether it did.
fn swap_keysym(
    connection: &XConnection,
    keycode: u8,
    expected: u32,
    keysym: u32,
) -> Result<bool, ScreenError> {
    connection.grab_server().map_err(lost)?;
    let swapped = (|| {
        let current = connection
            .get_keyboard_mapping(keycode, 1)
            .map_err(lost)?
            .reply()
            .map_err(refused)?;
        if !holds_only(&current.keysyms, expected) {
            return Ok(false);
        }
        let width = current.keysyms_per_keycode.max(1);
        connection
            .change_keyboard_mapping(1, keycode, width, &vec![keysym; usize::from(width)])
            .map_err(lost)?
            .check()
            .map_err(refused)?;
        Ok(true)
    })();
    let ungrabbed = connection
        .ungrab_server()
        .map_err(lost)
        .and_then(|_| connection.flush().map_err(lost));
    let swapped = swapped?;
    ungrabbed?;
    Ok(swapped)
}

/// A keycode Cogpit mapped to a keysym, and when it last typed with it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Borrowed {
    keycode: u8,
    keysym: u32,
    used: Instant,
}

/// The keycode to map `keysym` onto: a free one, else the borrowed one used
/// longest ago, with how long to wait before it may change.
fn pick(map: &KeyMap, borrowed: &[Borrowed], now: Instant) -> Option<(u8, Duration)> {
    if let Some(keycode) = map.spare() {
        return Some((keycode, Duration::ZERO));
    }
    let oldest = borrowed.iter().min_by_key(|borrowed| borrowed.used)?;
    let idle = now.saturating_duration_since(oldest.used);
    Some((oldest.keycode, REUSE_AFTER.saturating_sub(idle)))
}

/// Requests sent while typing, checked together at the end.
struct Sender<'c> {
    connection: &'c XConnection,
    root: Window,
    sent: Vec<VoidCookie<'c, XConnection>>,
}

impl<'c> Sender<'c> {
    fn key(&mut self, keycode: u8, down: bool) -> Result<(), ScreenError> {
        let kind = if down {
            KEY_PRESS_EVENT
        } else {
            KEY_RELEASE_EVENT
        };
        let cookie = self
            .connection
            .xtest_fake_input(kind, keycode, x11rb::CURRENT_TIME, self.root, 0, 0, 0)
            .map_err(lost)?;
        self.sent.push(cookie);
        Ok(())
    }

    fn tap(&mut self, keycode: u8) -> Result<(), ScreenError> {
        self.key(keycode, true)?;
        self.key(keycode, false)
    }

    fn check(self) -> Result<(), ScreenError> {
        for cookie in self.sent {
            cookie.check().map_err(refused)?;
        }
        Ok(())
    }
}

/// What typing let go of, to put back afterwards.
struct Released {
    keys: Vec<u8>,
    caps_lock: Option<u8>,
}

impl Released {
    /// Lets go of the modifier keys among `held` (keys Cogpit pressed) and
    /// turns Caps Lock off. Returns the state the keyboard is left in and
    /// Num Lock's modifier, which typing ignores.
    fn modifiers(
        connection: &XConnection,
        root: Window,
        map: &KeyMap,
        held: &[u8],
        sender: &mut Sender<'_>,
    ) -> Result<(Self, u16, u16), ScreenError> {
        let modifiers = connection
            .get_modifier_mapping()
            .map_err(lost)?
            .reply()
            .map_err(refused)?;
        let keys: Vec<u8> = held
            .iter()
            .copied()
            .filter(|keycode| modifiers.keycodes.contains(keycode))
            .collect();
        for &keycode in &keys {
            sender.key(keycode, false)?;
        }
        let num_lock = modifiers
            .keycodes
            .chunks(usize::from(modifiers.keycodes_per_modifier().max(1)))
            .enumerate()
            .filter(|(_, row)| {
                row.iter()
                    .any(|&keycode| keycode != 0 && map.syms(keycode).contains(&NUM_LOCK))
            })
            .fold(0, |mask, (index, _)| mask | 1 << index);
        let state = keyboard_state(connection, root)?;
        let caps_lock = if state & LOCK_MASK != 0 {
            map.keycodes()
                .find(|(_, syms)| syms.contains(&CAPS_LOCK))
                .map(|(keycode, _)| keycode)
        } else {
            None
        };
        if let Some(keycode) = caps_lock {
            sender.tap(keycode)?;
        }
        Ok((Self { keys, caps_lock }, state & !LOCK_MASK, num_lock))
    }

    fn restore(self, sender: &mut Sender<'_>) -> Result<(), ScreenError> {
        if let Some(keycode) = self.caps_lock {
            sender.tap(keycode)?;
        }
        for keycode in self.keys {
            sender.key(keycode, true)?;
        }
        Ok(())
    }
}

/// The modifier and layout state key events carry; answered after the
/// server has handled everything sent before it.
fn keyboard_state(connection: &XConnection, root: Window) -> Result<u16, ScreenError> {
    Ok(u16::from(
        connection
            .query_pointer(root)
            .map_err(lost)?
            .reply()
            .map_err(refused)?
            .mask,
    ))
}

/// The keycodes text borrowed, across calls.
#[derive(Default)]
pub(super) struct Keyboard {
    borrowed: Mutex<Vec<Borrowed>>,
}

impl Keyboard {
    /// Types `text`; `held` are the keys Cogpit pressed and has not let go.
    pub fn type_text(
        &self,
        connection: &XConnection,
        root: Window,
        text: &str,
        held: &[u8],
    ) -> Result<(), ScreenError> {
        let mut borrowed = lock(&self.borrowed);
        let mut map = KeyMap::fetch(connection)?;
        // A layout change replaces the whole map, borrowed keycodes included.
        borrowed.retain(|entry| map.holds_only(entry.keycode, entry.keysym));
        let mut sender = Sender {
            connection,
            root,
            sent: Vec::new(),
        };
        let (released, state, num_lock) =
            Released::modifiers(connection, root, &map, held, &mut sender)?;
        let mut typist = Typist {
            sender: &mut sender,
            map: &mut map,
            borrowed: &mut borrowed,
            group: usize::from((state >> 13) & 3),
            ignored: num_lock,
        };
        let typed = text
            .chars()
            .filter_map(keysym_for)
            .try_for_each(|keysym| typist.type_keysym(keysym));
        let restored = released.restore(&mut sender);
        let checked = sender.check();
        typed.and(restored).and(checked)
    }

    /// Gives borrowed keycodes that still hold Cogpit's keysym their empty
    /// mapping back.
    pub fn restore(&self, connection: &XConnection) -> Result<(), ScreenError> {
        let borrowed = std::mem::take(&mut *lock(&self.borrowed));
        for entry in borrowed {
            swap_keysym(connection, entry.keycode, entry.keysym, 0)?;
        }
        Ok(())
    }
}

struct Typist<'a, 'c> {
    sender: &'a mut Sender<'c>,
    map: &'a mut KeyMap,
    borrowed: &'a mut Vec<Borrowed>,
    group: usize,
    /// Modifiers typing ignores (Num Lock's).
    ignored: u16,
}

impl Typist<'_, '_> {
    /// Fails while the person holds a modifier or has turned Caps Lock on:
    /// the next key would come out changed, or as a shortcut.
    fn nothing_held(&self) -> Result<(), ScreenError> {
        let state = keyboard_state(self.sender.connection, self.sender.root)?;
        if state & MODIFIERS_MASK & !self.ignored == 0 {
            return Ok(());
        }
        Err(ScreenError::Other(
            "Someone is holding a modifier key (Shift, Ctrl, Alt…) or has Caps Lock on \
             on that computer; Cogpit types text once it is let go"
                .into(),
        ))
    }

    fn type_keysym(&mut self, keysym: u32) -> Result<(), ScreenError> {
        self.nothing_held()?;
        if let Some(entry) = self
            .borrowed
            .iter_mut()
            .find(|entry| entry.keysym == keysym)
        {
            entry.used = Instant::now();
            return self.sender.tap(entry.keycode);
        }
        let shift = self
            .map
            .find(SHIFT_L, self.group)
            .map(|(keycode, _)| keycode);
        match (self.map.find(keysym, self.group), shift) {
            (Some((keycode, false)), _) => return self.sender.tap(keycode),
            (Some((keycode, true)), Some(shift)) => {
                self.sender.key(shift, true)?;
                self.sender.tap(keycode)?;
                return self.sender.key(shift, false);
            }
            _ => {}
        }
        let keycode = self.borrow(keysym)?;
        std::thread::sleep(REMAP_SETTLE);
        self.nothing_held()?;
        self.sender.tap(keycode)
    }

    /// Maps a free or reusable keycode to `keysym`.
    fn borrow(&mut self, keysym: u32) -> Result<u8, ScreenError> {
        for _ in 0..PICK_ATTEMPTS {
            let (keycode, wait) =
                pick(self.map, self.borrowed, Instant::now()).ok_or_else(|| {
                    ScreenError::Other("The X keyboard map has no free keycode to type with".into())
                })?;
            std::thread::sleep(wait);
            let expected = self
                .borrowed
                .iter()
                .find(|entry| entry.keycode == keycode)
                .map_or(0, |entry| entry.keysym);
            if swap_keysym(self.sender.connection, keycode, expected, keysym)? {
                self.map.set(keycode, keysym);
                self.borrowed.retain(|entry| entry.keycode != keycode);
                self.borrowed.push(Borrowed {
                    keycode,
                    keysym,
                    used: Instant::now(),
                });
                return Ok(keycode);
            }
            // Another client changed the map since it was read.
            *self.map = KeyMap::fetch(self.sender.connection)?;
            let map = &*self.map;
            self.borrowed
                .retain(|entry| map.holds_only(entry.keycode, entry.keysym));
        }
        Err(ScreenError::Other(
            "The X keyboard map kept changing while Cogpit typed".into(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map() -> KeyMap {
        // Keycodes 8..=11 with two layouts: (a A ф Ф), (1 ! 1 !), nothing,
        // (é É é É).
        KeyMap {
            min: 8,
            per_keycode: 4,
            keysyms: vec![
                0x61, 0x41, 0x6c6, 0x6e6, 0x31, 0x21, 0x31, 0x21, 0, 0, 0, 0, 0xe9, 0xc9, 0xe9,
                0xc9,
            ],
        }
    }

    #[test]
    fn keysyms_follow_the_x11_rules() {
        assert_eq!(keysym_for('a'), Some(0x61));
        assert_eq!(keysym_for('é'), Some(0xe9));
        assert_eq!(keysym_for('✓'), Some(0x0100_2713));
        assert_eq!(keysym_for('😀'), Some(0x0101_f600));
        assert_eq!(keysym_for('\n'), Some(0xff0d));
        assert_eq!(keysym_for('\t'), Some(0xff09));
        assert_eq!(keysym_for('\u{7}'), None);
    }

    #[test]
    fn the_map_finds_keys_in_the_active_layout() {
        let map = map();
        assert_eq!(map.find(0x61, 0), Some((8, false)));
        assert_eq!(map.find(0x21, 0), Some((9, true)));
        assert_eq!(map.find(0xc9, 0), Some((11, true)));
        // In the second layout the first key types ф, not a.
        assert_eq!(map.find(0x61, 1), None);
        assert_eq!(map.find(0x6c6, 1), Some((8, false)));
        assert_eq!(map.find(0x21, 1), Some((9, true)));
        // A third layout is not in the core map.
        assert_eq!(map.find(0x31, 2), None);
        assert_eq!(map.find(0x0100_2713, 0), None);
    }

    #[test]
    fn borrowing_takes_a_free_keycode_then_the_one_idle_longest() {
        let mut map = map();
        let now = Instant::now();
        assert_eq!(map.spare(), Some(10));
        assert_eq!(pick(&map, &[], now), Some((10, Duration::ZERO)));
        map.set(10, 0x0100_2713);
        assert!(map.holds_only(10, 0x0100_2713));
        // What the server keeps of it: the first layout's columns.
        map.keysyms[10..12].fill(0);
        assert!(map.holds_only(10, 0x0100_2713));
        assert!(!map.holds_only(8, 0x61));
        assert_eq!(map.spare(), None);
        assert_eq!(pick(&map, &[], now), None);

        let borrowed = [
            Borrowed {
                keycode: 10,
                keysym: 0x0100_2713,
                used: now - Duration::from_millis(100),
            },
            Borrowed {
                keycode: 11,
                keysym: 0xe9,
                used: now - Duration::from_secs(2),
            },
        ];
        assert_eq!(pick(&map, &borrowed, now), Some((11, Duration::ZERO)));
        assert_eq!(
            pick(&map, &borrowed[..1], now),
            Some((10, Duration::from_millis(1900)))
        );
    }
}
