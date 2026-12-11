//! Input through `CGEventPost` at the HID level, in global points.

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use objc2_core_foundation::{CFRetained, CGPoint};
use objc2_core_graphics::{
    CGEvent, CGEventField, CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventTapLocation,
    CGEventType, CGMouseButton, CGScrollEventUnit,
};

use super::display::Target;
use crate::error::ScreenError;
use crate::input::{Action, Button, InputEvent, to_pixel};
use crate::keys::Key;

/// macOS's default double-click interval.
const DOUBLE_CLICK: Duration = Duration::from_millis(500);
/// How far apart, in points, two presses still count as one double click.
const DOUBLE_CLICK_SLOP: f64 = 4.0;
/// How long the system may take to apply a posted move to the cursor it
/// reports back.
const MOVE_SETTLE: Duration = Duration::from_millis(500);
/// How close, in points, the reported cursor must be to count as unmoved.
const CURSOR_SLOP: f64 = 0.5;
/// `CGEventKeyboardSetUnicodeString` takes at most 20 UTF-16 units an event.
const TEXT_CHUNK: usize = 20;

pub(super) struct Injector {
    source: Option<CFRetained<CGEventSource>>,
    moved: Option<Moved>,
    buttons: BTreeSet<Button>,
    modifiers: BTreeSet<Key>,
    clicks: Clicks,
}

// SAFETY: the event source is a CF object, safe to use from any thread; the
// backend only touches the injector under its mutex.
unsafe impl Send for Injector {}

fn failed() -> ScreenError {
    ScreenError::Other("macOS could not create the input event".into())
}

impl Injector {
    pub fn new() -> Self {
        let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState);
        // Without this, the person's own mouse and keyboard freeze for a
        // quarter second after every injected event.
        CGEventSource::set_local_events_suppression_interval(source.as_deref(), 0.0);
        Self {
            source,
            moved: None,
            buttons: BTreeSet::new(),
            modifiers: BTreeSet::new(),
            clicks: Clicks::default(),
        }
    }

    pub fn inject(&mut self, target: &Target, event: &InputEvent) -> Result<(), ScreenError> {
        match *event {
            InputEvent::Move { x, y } => {
                let point = point_for(target, x, y);
                self.moved = Some(Moved {
                    from: cursor_location(),
                    to: point,
                    at: Instant::now(),
                });
                let (kind, button) = match self.buttons.first() {
                    Some(&held) => {
                        let mouse = Mouse::of(held);
                        (mouse.dragged, mouse.button)
                    }
                    None => (CGEventType::MouseMoved, CGMouseButton::Left),
                };
                self.mouse(kind, point, button, None)
            }
            InputEvent::Button { button, action } => {
                let point = self.press_target(cursor_location(), Instant::now());
                let mouse = Mouse::of(button);
                let (kind, count) = match action {
                    Action::Down => {
                        self.buttons.insert(button);
                        let count = self.clicks.down(button, point, Instant::now());
                        (mouse.down, count)
                    }
                    Action::Up => {
                        self.buttons.remove(&button);
                        (mouse.up, self.clicks.up(button))
                    }
                };
                self.mouse(kind, point, mouse.button, Some(count))
            }
            InputEvent::Scroll { dx, dy } => {
                let (vertical, horizontal) = wheel(dx, dy);
                let event = CGEvent::new_scroll_wheel_event2(
                    self.source.as_deref(),
                    CGScrollEventUnit::Line,
                    2,
                    vertical,
                    horizontal,
                    0,
                )
                .ok_or_else(failed)?;
                CGEvent::set_flags(Some(&event), self.flags());
                post(&event);
                Ok(())
            }
            InputEvent::Key { code, action } => self.key(code, action == Action::Down),
            InputEvent::Text { ref text } => self.text(text),
        }
    }

    /// A pending move's target, or the cursor; a cursor that left the
    /// move's start shows the move applied, so it is forgotten.
    fn press_target(&mut self, cursor: CGPoint, now: Instant) -> CGPoint {
        match pending_move(self.moved, cursor, now) {
            Some(to) => to,
            None => {
                self.moved = None;
                cursor
            }
        }
    }

    fn flags(&self) -> CGEventFlags {
        self.modifiers
            .iter()
            .filter_map(|&key| modifier_flag(key))
            .fold(CGEventFlags::empty(), |flags, flag| flags | flag)
    }

    fn mouse(
        &self,
        kind: CGEventType,
        point: CGPoint,
        button: CGMouseButton,
        clicks: Option<i64>,
    ) -> Result<(), ScreenError> {
        let event = CGEvent::new_mouse_event(self.source.as_deref(), kind, point, button)
            .ok_or_else(failed)?;
        if let Some(clicks) = clicks {
            CGEvent::set_integer_value_field(
                Some(&event),
                CGEventField::MouseEventClickState,
                clicks,
            );
        }
        CGEvent::set_flags(Some(&event), self.flags());
        post(&event);
        Ok(())
    }

    fn key(&mut self, key: Key, down: bool) -> Result<(), ScreenError> {
        let code = key.mac().ok_or(ScreenError::Unsupported)?;
        let modifier = modifier_flag(key).is_some();
        if modifier {
            if down {
                self.modifiers.insert(key);
            } else {
                self.modifiers.remove(&key);
            }
        }
        let event =
            CGEvent::new_keyboard_event(self.source.as_deref(), code, down).ok_or_else(failed)?;
        if modifier {
            CGEvent::set_type(Some(&event), CGEventType::FlagsChanged);
        }
        CGEvent::set_flags(Some(&event), self.flags() | key_flags(key));
        post(&event);
        Ok(())
    }

    /// Types `text` whatever the keyboard layout and the modifiers held.
    fn text(&mut self, text: &str) -> Result<(), ScreenError> {
        for piece in pieces(text) {
            match piece {
                Piece::Key(key) => {
                    let code = key.mac().ok_or(ScreenError::Unsupported)?;
                    for down in [true, false] {
                        let event = CGEvent::new_keyboard_event(self.source.as_deref(), code, down)
                            .ok_or_else(failed)?;
                        CGEvent::set_flags(Some(&event), CGEventFlags::empty());
                        post(&event);
                    }
                }
                Piece::Units(units) => {
                    for down in [true, false] {
                        let event = CGEvent::new_keyboard_event(self.source.as_deref(), 0, down)
                            .ok_or_else(failed)?;
                        CGEvent::set_flags(Some(&event), CGEventFlags::empty());
                        // SAFETY: `units` holds `units.len()` UTF-16 code units.
                        unsafe {
                            CGEvent::keyboard_set_unicode_string(
                                Some(&event),
                                units.len() as _,
                                units.as_ptr(),
                            );
                        }
                        post(&event);
                    }
                }
            }
        }
        Ok(())
    }
}

fn post(event: &CGEvent) {
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(event));
}

fn cursor_location() -> CGPoint {
    let event = CGEvent::new(None);
    CGEvent::location(event.as_deref())
}

/// The last injected move: where the cursor was, where it was sent, when.
#[derive(Clone, Copy)]
struct Moved {
    from: CGPoint,
    to: CGPoint,
    at: Instant,
}

/// The target of a move just posted that the system has not applied yet:
/// the reported cursor still sits where it was before the move.
fn pending_move(moved: Option<Moved>, cursor: CGPoint, now: Instant) -> Option<CGPoint> {
    let near = |a: CGPoint, b: CGPoint| {
        (a.x - b.x).abs() <= CURSOR_SLOP && (a.y - b.y).abs() <= CURSOR_SLOP
    };
    moved
        .filter(|moved| {
            now.saturating_duration_since(moved.at) < MOVE_SETTLE && near(cursor, moved.from)
        })
        .map(|moved| moved.to)
}

/// The global point under a normalized position on `target`.
fn point_for(target: &Target, x: f64, y: f64) -> CGPoint {
    let x = f64::from(to_pixel(x, target.width)) / target.scale;
    let y = f64::from(to_pixel(y, target.height)) / target.scale;
    CGPoint {
        x: target.bounds.origin.x + x,
        y: target.bounds.origin.y + y,
    }
}

/// Wheel lines for notches: macOS counts up and left as positive.
fn wheel(dx: i32, dy: i32) -> (i32, i32) {
    (-dy, -dx)
}

struct Mouse {
    down: CGEventType,
    up: CGEventType,
    dragged: CGEventType,
    button: CGMouseButton,
}

impl Mouse {
    fn of(button: Button) -> Self {
        let other = |number| Self {
            down: CGEventType::OtherMouseDown,
            up: CGEventType::OtherMouseUp,
            dragged: CGEventType::OtherMouseDragged,
            button: CGMouseButton(number),
        };
        match button {
            Button::Left => Self {
                down: CGEventType::LeftMouseDown,
                up: CGEventType::LeftMouseUp,
                dragged: CGEventType::LeftMouseDragged,
                button: CGMouseButton::Left,
            },
            Button::Right => Self {
                down: CGEventType::RightMouseDown,
                up: CGEventType::RightMouseUp,
                dragged: CGEventType::RightMouseDragged,
                button: CGMouseButton::Right,
            },
            Button::Middle => other(CGMouseButton::Center.0),
            Button::Back => other(3),
            Button::Forward => other(4),
        }
    }
}

/// Counts presses of one button close in time and place, so apps see
/// double and triple clicks.
#[derive(Default)]
struct Clicks {
    last: Option<(Button, Instant, CGPoint)>,
    count: i64,
}

impl Clicks {
    fn down(&mut self, button: Button, point: CGPoint, at: Instant) -> i64 {
        let repeated = self.last.is_some_and(|(last, then, near)| {
            last == button
                && at.saturating_duration_since(then) <= DOUBLE_CLICK
                && (near.x - point.x).abs() <= DOUBLE_CLICK_SLOP
                && (near.y - point.y).abs() <= DOUBLE_CLICK_SLOP
        });
        self.count = if repeated { self.count + 1 } else { 1 };
        self.last = Some((button, at, point));
        self.count
    }

    fn up(&self, button: Button) -> i64 {
        match self.last {
            Some((last, ..)) if last == button => self.count,
            _ => 1,
        }
    }
}

fn modifier_flag(key: Key) -> Option<CGEventFlags> {
    match key {
        Key::ShiftLeft | Key::ShiftRight => Some(CGEventFlags::MaskShift),
        Key::ControlLeft | Key::ControlRight => Some(CGEventFlags::MaskControl),
        Key::AltLeft | Key::AltRight => Some(CGEventFlags::MaskAlternate),
        Key::MetaLeft | Key::MetaRight => Some(CGEventFlags::MaskCommand),
        _ => None,
    }
}

/// The flags real events of `key` carry on their own.
fn key_flags(key: Key) -> CGEventFlags {
    let mut flags = CGEventFlags::empty();
    if key.mac_numeric_pad() {
        flags |= CGEventFlags::MaskNumericPad;
    }
    if key.mac_function() {
        flags |= CGEventFlags::MaskSecondaryFn;
    }
    flags
}

#[derive(Debug, PartialEq)]
enum Piece {
    /// Line breaks and tabs go as key presses: apps ignore them as text.
    Key(Key),
    Units(Vec<u16>),
}

fn pieces(text: &str) -> Vec<Piece> {
    let mut pieces = Vec::new();
    let mut units: Vec<u16> = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let key = match c {
            '\r' => {
                chars.next_if_eq(&'\n');
                Some(Key::Enter)
            }
            '\n' => Some(Key::Enter),
            '\t' => Some(Key::Tab),
            _ => None,
        };
        if (key.is_some() || units.len() + c.len_utf16() > TEXT_CHUNK) && !units.is_empty() {
            pieces.push(Piece::Units(std::mem::take(&mut units)));
        }
        match key {
            Some(key) => pieces.push(Piece::Key(key)),
            None => {
                let mut buffer = [0u16; 2];
                units.extend_from_slice(c.encode_utf16(&mut buffer));
            }
        }
    }
    if !units.is_empty() {
        pieces.push(Piece::Units(units));
    }
    pieces
}

#[cfg(test)]
mod tests {
    use objc2_core_foundation::{CGRect, CGSize};

    use super::*;

    fn retina_right_of_main() -> Target {
        Target {
            id: 2,
            bounds: CGRect {
                origin: CGPoint {
                    x: 1512.0,
                    y: -200.0,
                },
                size: CGSize {
                    width: 1512.0,
                    height: 982.0,
                },
            },
            width: 3024,
            height: 1964,
            scale: 2.0,
        }
    }

    #[test]
    fn normalized_positions_land_in_global_points() {
        let target = retina_right_of_main();
        let origin = point_for(&target, 0.0, 0.0);
        assert_eq!((origin.x, origin.y), (1512.0, -200.0));
        let middle = point_for(&target, 0.5, 0.5);
        assert_eq!((middle.x, middle.y), (1512.0 + 756.0, -200.0 + 491.0));
        let corner = point_for(&target, 1.0, 1.0);
        assert_eq!((corner.x, corner.y), (1512.0 + 1511.5, -200.0 + 981.5));
    }

    #[test]
    fn a_move_is_pending_until_the_cursor_leaves_its_start() {
        let at = Instant::now();
        let from = CGPoint { x: 100.0, y: 100.0 };
        let to = CGPoint { x: 5.0, y: 6.0 };
        let moved = Some(Moved { from, to, at });
        let soon = at + Duration::from_millis(10);
        assert_eq!(pending_move(moved, from, soon), Some(to));
        assert_eq!(pending_move(moved, to, soon), None);
        let elsewhere = CGPoint { x: 300.0, y: 40.0 };
        assert_eq!(pending_move(moved, elsewhere, soon), None);
        assert_eq!(pending_move(moved, from, at + MOVE_SETTLE), None);
        assert_eq!(pending_move(None, from, soon), None);
    }

    #[test]
    fn a_press_that_sees_the_move_applied_forgets_it() {
        // A -> B posted, a press sees B, then the person returns to A.
        let mut injector = Injector {
            source: None,
            moved: None,
            buttons: BTreeSet::new(),
            modifiers: BTreeSet::new(),
            clicks: Clicks::default(),
        };
        let at = Instant::now();
        let a = CGPoint { x: 100.0, y: 100.0 };
        let b = CGPoint { x: 5.0, y: 6.0 };
        injector.moved = Some(Moved { from: a, to: b, at });
        assert_eq!(injector.press_target(b, at), b);
        assert_eq!(injector.press_target(a, at + Duration::from_millis(20)), a);
    }

    #[test]
    fn notches_down_and_right_are_negative_wheel_lines() {
        assert_eq!(wheel(0, 3), (-3, 0));
        assert_eq!(wheel(2, -1), (1, -2));
    }

    #[test]
    fn quick_presses_in_place_count_up_and_others_start_over() {
        let mut clicks = Clicks::default();
        let start = Instant::now();
        let here = CGPoint { x: 10.0, y: 10.0 };
        assert_eq!(clicks.down(Button::Left, here, start), 1);
        assert_eq!(clicks.up(Button::Left), 1);
        let near = CGPoint { x: 12.0, y: 9.0 };
        assert_eq!(
            clicks.down(Button::Left, near, start + Duration::from_millis(100)),
            2
        );
        assert_eq!(clicks.up(Button::Left), 2);
        assert_eq!(
            clicks.down(Button::Left, near, start + Duration::from_millis(200)),
            3
        );
        assert_eq!(
            clicks.down(Button::Right, near, start + Duration::from_millis(300)),
            1
        );
        assert_eq!(clicks.up(Button::Left), 1);
        let far = CGPoint { x: 40.0, y: 10.0 };
        assert_eq!(
            clicks.down(Button::Right, far, start + Duration::from_millis(400)),
            1
        );
        assert_eq!(
            clicks.down(Button::Right, far, start + Duration::from_secs(2)),
            1
        );
    }

    #[test]
    fn buttons_map_to_their_event_types() {
        let left = Mouse::of(Button::Left);
        assert_eq!(
            (left.down, left.up, left.dragged, left.button),
            (
                CGEventType::LeftMouseDown,
                CGEventType::LeftMouseUp,
                CGEventType::LeftMouseDragged,
                CGMouseButton::Left
            )
        );
        assert_eq!(Mouse::of(Button::Right).down, CGEventType::RightMouseDown);
        assert_eq!(Mouse::of(Button::Middle).button, CGMouseButton::Center);
        let back = Mouse::of(Button::Back);
        assert_eq!(
            (back.down, back.button),
            (CGEventType::OtherMouseDown, CGMouseButton(3))
        );
        assert_eq!(Mouse::of(Button::Forward).button, CGMouseButton(4));
    }

    #[test]
    fn modifiers_and_key_flags() {
        assert_eq!(
            modifier_flag(Key::MetaRight),
            Some(CGEventFlags::MaskCommand)
        );
        assert_eq!(
            modifier_flag(Key::AltLeft),
            Some(CGEventFlags::MaskAlternate)
        );
        assert_eq!(modifier_flag(Key::KeyA), None);
        assert_eq!(
            key_flags(Key::ArrowLeft),
            CGEventFlags::MaskNumericPad | CGEventFlags::MaskSecondaryFn
        );
        assert_eq!(key_flags(Key::Numpad5), CGEventFlags::MaskNumericPad);
        assert_eq!(key_flags(Key::F5), CGEventFlags::MaskSecondaryFn);
        assert_eq!(key_flags(Key::KeyQ), CGEventFlags::empty());
    }

    #[test]
    fn text_splits_into_chunks_and_line_breaks() {
        let units = |text: &str| Piece::Units(text.encode_utf16().collect());
        assert_eq!(
            pieces("hé\r\nl\tx\ny"),
            vec![
                units("hé"),
                Piece::Key(Key::Enter),
                units("l"),
                Piece::Key(Key::Tab),
                units("x"),
                Piece::Key(Key::Enter),
                units("y"),
            ]
        );
        let long = "a".repeat(19) + "😀" + "b";
        assert_eq!(
            pieces(&long),
            vec![units(&"a".repeat(19)), units("😀b")],
            "a surrogate pair stays in one chunk"
        );
        assert_eq!(pieces(""), vec![]);
        assert_eq!(
            pieces("\r\r"),
            vec![Piece::Key(Key::Enter), Piece::Key(Key::Enter)]
        );
    }
}
