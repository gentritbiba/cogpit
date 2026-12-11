//! Input events. Callers send primitives and composites; the crate validates
//! them and expands composites into the primitives a backend implements.
//! Coordinates are normalized to the display's captured frame: `0..=1`.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::keys::Key;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Button {
    Left,
    Right,
    Middle,
    Back,
    Forward,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Down,
    Up,
}

/// What a backend implements.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum InputEvent {
    Move {
        x: f64,
        y: f64,
    },
    Button {
        button: Button,
        action: Action,
    },
    /// Wheel notches; positive is down and right.
    Scroll {
        dx: i32,
        dy: i32,
    },
    Key {
        code: Key,
        action: Action,
    },
    /// Unicode text typed whatever the keyboard layout.
    Text {
        text: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// What callers send: the primitives plus the composites the crate expands.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum RequestEvent {
    Move {
        x: f64,
        y: f64,
    },
    Button {
        button: Button,
        action: Action,
    },
    Scroll {
        dx: i32,
        dy: i32,
    },
    Key {
        code: Key,
        action: Action,
    },
    Text {
        text: String,
    },
    Click {
        x: f64,
        y: f64,
        #[serde(default)]
        button: Option<Button>,
        #[serde(default)]
        count: Option<u32>,
    },
    Drag {
        from: Point,
        to: Point,
        #[serde(default)]
        button: Option<Button>,
    },
    /// A chord: down in order, up in reverse.
    Press {
        keys: Vec<Key>,
    },
}

pub const MAX_EVENTS: usize = 1000;
pub const MAX_TEXT_CHARS: usize = 10_000;
/// Text is typed in steps of at most this many characters, so a cancel
/// lands between them.
const TEXT_STEP: usize = 32;
const MAX_SCROLL: i32 = 100;
const MAX_CHORD: usize = 8;
const MAX_CLICKS: u32 = 3;
const DRAG_STEPS: u32 = 10;
const DRAG_HOLD: Duration = Duration::from_millis(30);
const DRAG_STEP: Duration = Duration::from_millis(10);
/// The pauses one request may hold the input lock for, in drags.
const MAX_WAIT: Duration = Duration::from_secs(5);

/// One step of an expanded request.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Inject(InputEvent),
    /// Some apps only see a drag when the pointer pauses between its parts.
    Wait(Duration),
}

/// Validates `events` and expands composites. The error names the first bad event.
pub fn expand(events: Vec<RequestEvent>) -> Result<Vec<Step>, String> {
    if events.is_empty() {
        return Err("events is empty".into());
    }
    if events.len() > MAX_EVENTS {
        return Err(format!("at most {MAX_EVENTS} events per request"));
    }
    let mut steps = Vec::with_capacity(events.len());
    for (index, event) in events.into_iter().enumerate() {
        expand_one(event, &mut steps).map_err(|error| format!("events[{index}]: {error}"))?;
    }
    let waits: Duration = steps
        .iter()
        .filter_map(|step| match step {
            Step::Wait(pause) => Some(*pause),
            Step::Inject(_) => None,
        })
        .sum();
    if waits > MAX_WAIT {
        return Err(format!(
            "too many drags in one request: they would take {} ms, at most {} ms",
            waits.as_millis(),
            MAX_WAIT.as_millis()
        ));
    }
    Ok(steps)
}

fn expand_one(event: RequestEvent, steps: &mut Vec<Step>) -> Result<(), String> {
    let mut inject = |event| steps.push(Step::Inject(event));
    match event {
        RequestEvent::Move { x, y } => {
            check_point(x, y)?;
            inject(InputEvent::Move { x, y });
        }
        RequestEvent::Button { button, action } => inject(InputEvent::Button { button, action }),
        RequestEvent::Scroll { dx, dy } => {
            let notches = -MAX_SCROLL..=MAX_SCROLL;
            if !notches.contains(&dx) || !notches.contains(&dy) {
                return Err(format!("scroll at most {MAX_SCROLL} notches at once"));
            }
            inject(InputEvent::Scroll { dx, dy });
        }
        RequestEvent::Key { code, action } => inject(InputEvent::Key { code, action }),
        RequestEvent::Text { text } => {
            if text.chars().count() > MAX_TEXT_CHARS {
                return Err(format!("text is longer than {MAX_TEXT_CHARS} characters"));
            }
            // Every line break reaches backends as `\n`, which they type as Enter.
            let text: Vec<char> = text
                .replace("\r\n", "\n")
                .replace('\r', "\n")
                .chars()
                .collect();
            for step in text.chunks(TEXT_STEP) {
                inject(InputEvent::Text {
                    text: step.iter().collect(),
                });
            }
        }
        RequestEvent::Click {
            x,
            y,
            button,
            count,
        } => {
            check_point(x, y)?;
            let count = count.unwrap_or(1);
            if !(1..=MAX_CLICKS).contains(&count) {
                return Err(format!("count must be 1 to {MAX_CLICKS}"));
            }
            let button = button.unwrap_or(Button::Left);
            inject(InputEvent::Move { x, y });
            for _ in 0..count {
                inject(InputEvent::Button {
                    button,
                    action: Action::Down,
                });
                inject(InputEvent::Button {
                    button,
                    action: Action::Up,
                });
            }
        }
        RequestEvent::Drag { from, to, button } => {
            check_point(from.x, from.y)?;
            check_point(to.x, to.y)?;
            let button = button.unwrap_or(Button::Left);
            steps.push(Step::Inject(InputEvent::Move {
                x: from.x,
                y: from.y,
            }));
            steps.push(Step::Inject(InputEvent::Button {
                button,
                action: Action::Down,
            }));
            steps.push(Step::Wait(DRAG_HOLD));
            for step in 1..=DRAG_STEPS {
                let t = f64::from(step) / f64::from(DRAG_STEPS);
                steps.push(Step::Inject(InputEvent::Move {
                    x: from.x + (to.x - from.x) * t,
                    y: from.y + (to.y - from.y) * t,
                }));
                steps.push(Step::Wait(DRAG_STEP));
            }
            steps.push(Step::Inject(InputEvent::Button {
                button,
                action: Action::Up,
            }));
        }
        RequestEvent::Press { keys } => {
            if keys.is_empty() || keys.len() > MAX_CHORD {
                return Err(format!("press takes 1 to {MAX_CHORD} keys"));
            }
            if keys.iter().collect::<BTreeSet<_>>().len() != keys.len() {
                return Err("press names a key twice".into());
            }
            for &code in &keys {
                inject(InputEvent::Key {
                    code,
                    action: Action::Down,
                });
            }
            for &code in keys.iter().rev() {
                inject(InputEvent::Key {
                    code,
                    action: Action::Up,
                });
            }
        }
    }
    Ok(())
}

fn check_point(x: f64, y: f64) -> Result<(), String> {
    let inside = |v: f64| v.is_finite() && (0.0..=1.0).contains(&v);
    if inside(x) && inside(y) {
        Ok(())
    } else {
        Err(format!(
            "x and y are normalized to the display and must be 0 to 1, got {x}, {y}"
        ))
    }
}

/// The pixel a normalized coordinate falls on, across `extent` pixels.
pub fn to_pixel(normalized: f64, extent: u32) -> u32 {
    if extent == 0 {
        return 0;
    }
    ((normalized * f64::from(extent)).floor() as u32).min(extent - 1)
}

/// Keys and buttons a source holds down, and the display each went down
/// on, so they can be let go there when the source leaves.
#[derive(Debug, Default)]
pub struct Held {
    keys: BTreeMap<Key, String>,
    buttons: BTreeMap<Button, String>,
}

impl Held {
    /// Records an event that reached the backend on `display`.
    pub fn record(&mut self, display: &str, event: &InputEvent) {
        match *event {
            InputEvent::Key { code, action } => match action {
                Action::Down => {
                    self.keys.insert(code, display.into());
                }
                Action::Up => {
                    self.keys.remove(&code);
                }
            },
            InputEvent::Button { button, action } => match action {
                Action::Down => {
                    self.buttons.insert(button, display.into());
                }
                Action::Up => {
                    self.buttons.remove(&button);
                }
            },
            _ => {}
        }
    }

    /// The next up event for something still held, buttons first, with the
    /// display it went down on. It stays held until [`Held::record`]ed.
    pub fn next_up(&self) -> Option<(String, InputEvent)> {
        if let Some((&button, display)) = self.buttons.first_key_value() {
            let up = InputEvent::Button {
                button,
                action: Action::Up,
            };
            return Some((display.clone(), up));
        }
        let (&code, display) = self.keys.last_key_value()?;
        let up = InputEvent::Key {
            code,
            action: Action::Up,
        };
        Some((display.clone(), up))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn parse(value: serde_json::Value) -> Result<Vec<Step>, String> {
        let events: Vec<RequestEvent> =
            serde_json::from_value(value).map_err(|error| error.to_string())?;
        expand(events)
    }

    fn injected(steps: &[Step]) -> Vec<InputEvent> {
        steps
            .iter()
            .filter_map(|step| match step {
                Step::Inject(event) => Some(event.clone()),
                Step::Wait(_) => None,
            })
            .collect()
    }

    fn button(button: Button, action: Action) -> InputEvent {
        InputEvent::Button { button, action }
    }

    #[test]
    fn primitives_pass_through() {
        let steps = parse(json!([
            { "type": "move", "x": 0.5, "y": 1 },
            { "type": "button", "button": "middle", "action": "down" },
            { "type": "scroll", "dx": -2, "dy": 3 },
            { "type": "key", "code": "KeyA", "action": "up" },
            { "type": "text", "text": "héllo ✓" },
        ]))
        .unwrap();
        assert_eq!(
            injected(&steps),
            vec![
                InputEvent::Move { x: 0.5, y: 1.0 },
                button(Button::Middle, Action::Down),
                InputEvent::Scroll { dx: -2, dy: 3 },
                InputEvent::Key {
                    code: Key::KeyA,
                    action: Action::Up
                },
                InputEvent::Text {
                    text: "héllo ✓".into()
                },
            ]
        );
    }

    #[test]
    fn text_line_breaks_all_become_newlines() {
        let steps = parse(json!([{ "type": "text", "text": "a\r\nb\rc\nd" }])).unwrap();
        assert_eq!(
            injected(&steps),
            vec![InputEvent::Text {
                text: "a\nb\nc\nd".into()
            }]
        );
    }

    #[test]
    fn long_text_is_typed_in_steps_a_cancel_can_land_between() {
        let text: String = "漢字かな".repeat(17);
        let steps = parse(json!([{ "type": "text", "text": text }])).unwrap();
        let typed: Vec<String> = injected(&steps)
            .into_iter()
            .map(|event| match event {
                InputEvent::Text { text } => text,
                other => panic!("not text: {other:?}"),
            })
            .collect();
        let sizes: Vec<usize> = typed.iter().map(|step| step.chars().count()).collect();
        assert_eq!(sizes, [32, 32, 4]);
        assert_eq!(typed.concat(), text);
    }

    #[test]
    fn a_double_click_moves_then_clicks_twice() {
        let steps = parse(json!([{ "type": "click", "x": 0.4, "y": 0.2, "count": 2 }])).unwrap();
        assert_eq!(
            injected(&steps),
            vec![
                InputEvent::Move { x: 0.4, y: 0.2 },
                button(Button::Left, Action::Down),
                button(Button::Left, Action::Up),
                button(Button::Left, Action::Down),
                button(Button::Left, Action::Up),
            ]
        );
        let right = parse(json!([{ "type": "click", "x": 0, "y": 0, "button": "right" }])).unwrap();
        assert_eq!(injected(&right)[1], button(Button::Right, Action::Down));
    }

    #[test]
    fn a_drag_holds_the_button_across_intermediate_moves() {
        let steps = parse(json!([{
            "type": "drag", "from": { "x": 0.1, "y": 0.1 }, "to": { "x": 0.6, "y": 0.6 }
        }]))
        .unwrap();
        let events = injected(&steps);
        assert_eq!(events[0], InputEvent::Move { x: 0.1, y: 0.1 });
        assert_eq!(events[1], button(Button::Left, Action::Down));
        assert_eq!(events.len(), 3 + DRAG_STEPS as usize);
        assert_eq!(
            events[events.len() - 2],
            InputEvent::Move { x: 0.6, y: 0.6 }
        );
        assert_eq!(events[events.len() - 1], button(Button::Left, Action::Up));
        assert!(steps.iter().any(|step| matches!(step, Step::Wait(_))));
    }

    #[test]
    fn a_chord_goes_down_in_order_and_up_in_reverse() {
        let steps =
            parse(json!([{ "type": "press", "keys": ["ControlLeft", "ShiftLeft", "KeyT"] }]))
                .unwrap();
        let key = |code, action| InputEvent::Key { code, action };
        assert_eq!(
            injected(&steps),
            vec![
                key(Key::ControlLeft, Action::Down),
                key(Key::ShiftLeft, Action::Down),
                key(Key::KeyT, Action::Down),
                key(Key::KeyT, Action::Up),
                key(Key::ShiftLeft, Action::Up),
                key(Key::ControlLeft, Action::Up),
            ]
        );
    }

    #[test]
    fn bad_events_are_refused_with_their_index() {
        let cases = [
            (json!([]), "empty"),
            (
                json!([{ "type": "move", "x": 1.5, "y": 0 }]),
                "events[0]: x and y",
            ),
            (
                json!([{ "type": "click", "x": -0.1, "y": 0 }]),
                "must be 0 to 1",
            ),
            (
                json!([{ "type": "click", "x": 0, "y": 0, "count": 4 }]),
                "count",
            ),
            (json!([{ "type": "scroll", "dx": 0, "dy": 500 }]), "notches"),
            (
                json!([{ "type": "scroll", "dx": i32::MIN, "dy": 0 }]),
                "notches",
            ),
            (json!([{ "type": "press", "keys": [] }]), "1 to 8"),
            (
                json!([{ "type": "press", "keys": ["KeyA", "KeyA"] }]),
                "twice",
            ),
            (
                json!([{ "type": "key", "code": "Hyper", "action": "down" }]),
                "unknown key code `Hyper`",
            ),
            (json!([{ "type": "warp" }]), "unknown variant"),
            (json!([{ "type": "move", "x": 0 }]), "missing field `y`"),
        ];
        for (events, expected) in cases {
            let error = parse(events.clone()).unwrap_err();
            assert!(error.contains(expected), "{events}: {error}");
        }
        let mut many = vec![json!({ "type": "scroll", "dx": 0, "dy": 1 }); MAX_EVENTS];
        assert!(parse(json!(many.clone())).is_ok());
        many.push(json!({ "type": "scroll", "dx": 0, "dy": 1 }));
        assert!(parse(json!(many)).unwrap_err().contains("at most"));
        let drag = json!({ "type": "drag", "from": { "x": 0, "y": 0 }, "to": { "x": 1, "y": 1 } });
        assert!(parse(json!(vec![drag.clone(); 30])).is_ok());
        assert!(
            parse(json!(vec![drag; 40]))
                .unwrap_err()
                .contains("too many drags")
        );
        let long = "x".repeat(MAX_TEXT_CHARS + 1);
        assert!(parse(json!([{ "type": "text", "text": long }])).is_err());
    }

    #[test]
    fn normalized_coordinates_land_on_pixels() {
        assert_eq!(to_pixel(0.0, 1280), 0);
        assert_eq!(to_pixel(1.0, 1280), 1279);
        assert_eq!(to_pixel(0.5, 1280), 640);
        // The centre of pixel 7 maps back to pixel 7.
        assert_eq!(to_pixel(7.5 / 800.0, 800), 7);
        assert_eq!(to_pixel(0.5, 0), 0);
    }

    #[test]
    fn held_keys_and_buttons_are_released_where_they_went_down() {
        let mut held = Held::default();
        let key = |code, action| InputEvent::Key { code, action };
        held.record("a", &key(Key::ShiftLeft, Action::Down));
        held.record("a", &key(Key::KeyA, Action::Down));
        held.record("a", &key(Key::KeyA, Action::Up));
        held.record("b", &button(Button::Left, Action::Down));
        held.record("b", &InputEvent::Move { x: 0.0, y: 0.0 });
        let mut ups = Vec::new();
        while let Some((display, up)) = held.next_up() {
            assert_eq!(held.next_up(), Some((display.clone(), up.clone())));
            held.record(&display, &up);
            ups.push((display, up));
        }
        assert_eq!(
            ups,
            vec![
                ("b".to_owned(), button(Button::Left, Action::Up)),
                ("a".to_owned(), key(Key::ShiftLeft, Action::Up)),
            ]
        );
    }
}
