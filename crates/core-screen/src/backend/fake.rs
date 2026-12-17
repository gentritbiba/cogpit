//! The test backend: two synthetic displays whose frames change when input
//! arrives (they draw the pointer, the typed text and an event log), an
//! in-memory clipboard, a record of every injected event for tests to
//! check, and displays that sleep until woken. Chosen only by the boot
//! config (`screenBackend: "fake"`).

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use font8x8::{BASIC_FONTS, LATIN_FONTS, UnicodeFonts};
use serde::Serialize;

use super::{Backend, Capture};
use crate::error::ScreenError;
use crate::input::{Action, Button, InputEvent, to_pixel};
use crate::types::{BackendStatus, CaptureOptions, DisplayInfo, Frame, PixelFormat};

struct FakeDisplay {
    id: &'static str,
    name: &'static str,
    x: i32,
    width: u32,
    height: u32,
    scale: f64,
    background: [u8; 3],
}

const DISPLAYS: [FakeDisplay; 2] = [
    FakeDisplay {
        id: "fake-1",
        name: "Fake display 1",
        x: 0,
        width: 1280,
        height: 800,
        scale: 1.0,
        background: [0x20, 0x30, 0x4a],
    },
    FakeDisplay {
        id: "fake-2",
        name: "Fake display 2",
        x: 1280,
        width: 1920,
        height: 1080,
        scale: 1.5,
        background: [0x2a, 0x40, 0x30],
    },
];

const LOG_LINES: usize = 16;

/// An event the fake received, and on which display.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RecordedEvent {
    pub display: String,
    pub event: InputEvent,
}

#[derive(Default)]
struct FakeState {
    /// Bumped per display whenever its picture changes.
    versions: [u64; 2],
    pointer: Option<(usize, u32, u32)>,
    buttons: BTreeSet<Button>,
    typed: [String; 2],
    events: Vec<RecordedEvent>,
    clipboard: Option<String>,
    /// Bumped per display each time the person stops its open captures.
    stops: [u64; 2],
    /// Displays switched off to save power.
    asleep: [bool; 2],
    wakes: usize,
}

#[derive(Default)]
struct Shared {
    state: Mutex<FakeState>,
    changed: Condvar,
    captures: AtomicUsize,
    /// How long `release` takes, as a platform's close would.
    release_takes: Mutex<Duration>,
    releases: AtomicUsize,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, FakeState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[derive(Default)]
pub struct FakeBackend {
    shared: Arc<Shared>,
}

impl FakeBackend {
    pub fn new() -> Self {
        Self::default()
    }

    /// Every event injected so far, oldest first.
    pub fn events(&self) -> Vec<RecordedEvent> {
        self.shared.lock().events.clone()
    }

    /// Captures open right now.
    pub fn active_captures(&self) -> usize {
        self.shared.captures.load(Ordering::SeqCst)
    }

    /// Makes `release` take `takes`, as a slow platform close would.
    pub fn slow_release(&self, takes: Duration) {
        *self
            .shared
            .release_takes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = takes;
    }

    /// How many times sharing going off finished ending what it kept open.
    pub fn releases(&self) -> usize {
        self.shared.releases.load(Ordering::SeqCst)
    }

    /// What the person at a real computer does from the system's own control:
    /// the captures of `display` (every display without one) open now end
    /// with [`ScreenError::Stopped`]. Captures opened later run normally.
    pub fn stop_captures(&self, display: Option<&str>) -> Result<(), ScreenError> {
        let only = display.map(|display| self.index(display)).transpose()?;
        let mut state = self.shared.lock();
        for (index, stops) in state.stops.iter_mut().enumerate() {
            if only.is_none_or(|only| only == index) {
                *stops += 1;
            }
        }
        self.shared.changed.notify_all();
        Ok(())
    }

    /// Switches `display` (every display without one) off to save power:
    /// its captures, open and new, answer [`ScreenError::Asleep`] until it
    /// is woken.
    pub fn sleep(&self, display: Option<&str>) -> Result<(), ScreenError> {
        let only = display.map(|display| self.index(display)).transpose()?;
        let mut state = self.shared.lock();
        for (index, asleep) in state.asleep.iter_mut().enumerate() {
            if only.is_none_or(|only| only == index) {
                *asleep = true;
            }
        }
        self.shared.changed.notify_all();
        Ok(())
    }

    /// How many times a display was woken from sleep.
    pub fn wakes(&self) -> usize {
        self.shared.lock().wakes
    }

    fn index(&self, display: &str) -> Result<usize, ScreenError> {
        DISPLAYS
            .iter()
            .position(|candidate| candidate.id == display)
            .ok_or_else(|| ScreenError::DisplayNotFound(display.into()))
    }
}

impl Backend for FakeBackend {
    fn name(&self) -> &'static str {
        "fake"
    }

    fn status(&self) -> BackendStatus {
        BackendStatus::ready(true)
    }

    fn displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
        Ok(DISPLAYS
            .iter()
            .enumerate()
            .map(|(index, display)| DisplayInfo {
                id: display.id.into(),
                name: display.name.into(),
                x: display.x,
                y: 0,
                width: display.width,
                height: display.height,
                scale: display.scale,
                primary: index == 0,
            })
            .collect())
    }

    fn open_capture(
        &self,
        display: &str,
        _options: &CaptureOptions,
    ) -> Result<Box<dyn Capture>, ScreenError> {
        let index = self.index(display)?;
        let stops = {
            let state = self.shared.lock();
            if state.asleep[index] {
                return Err(asleep(index));
            }
            state.stops[index]
        };
        self.shared.captures.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(FakeCapture {
            shared: self.shared.clone(),
            index,
            seen: None,
            stops,
        }))
    }

    fn inject(&self, display: &str, event: &InputEvent) -> Result<(), ScreenError> {
        let index = self.index(display)?;
        let mut state = self.shared.lock();
        match event {
            InputEvent::Move { x, y } => {
                if let Some((previous, ..)) = state.pointer {
                    state.versions[previous] += 1;
                }
                let screen = &DISPLAYS[index];
                state.pointer = Some((
                    index,
                    to_pixel(*x, screen.width),
                    to_pixel(*y, screen.height),
                ));
            }
            InputEvent::Button { button, action } => {
                match action {
                    Action::Down => state.buttons.insert(*button),
                    Action::Up => state.buttons.remove(button),
                };
            }
            InputEvent::Text { text } => state.typed[index].push_str(text),
            InputEvent::Scroll { .. } | InputEvent::Key { .. } => {}
        }
        state.versions[index] += 1;
        state.events.push(RecordedEvent {
            display: display.into(),
            event: event.clone(),
        });
        self.shared.changed.notify_all();
        Ok(())
    }

    fn clipboard_get(&self) -> Result<Option<String>, ScreenError> {
        Ok(self.shared.lock().clipboard.clone())
    }

    fn clipboard_set(&self, text: &str) -> Result<(), ScreenError> {
        self.shared.lock().clipboard = Some(text.into());
        Ok(())
    }

    fn wake(&self, display: &str) -> Result<(), ScreenError> {
        let index = self.index(display)?;
        let mut state = self.shared.lock();
        if std::mem::take(&mut state.asleep[index]) {
            state.wakes += 1;
            state.versions[index] += 1;
        }
        self.shared.changed.notify_all();
        Ok(())
    }

    fn release(&self) {
        let takes = *self
            .shared
            .release_takes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        std::thread::sleep(takes);
        self.shared.releases.fetch_add(1, Ordering::SeqCst);
    }
}

struct FakeCapture {
    shared: Arc<Shared>,
    index: usize,
    seen: Option<u64>,
    /// `FakeState::stops` when it opened.
    stops: u64,
}

impl Capture for FakeCapture {
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, ScreenError> {
        let (index, seen, stops) = (self.index, self.seen, self.stops);
        let state = self.shared.lock();
        let (state, _) = self
            .shared
            .changed
            .wait_timeout_while(state, timeout, |state| {
                state.stops[index] == stops
                    && !state.asleep[index]
                    && Some(state.versions[index]) == seen
            })
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.stops[index] != stops {
            return Err(ScreenError::Stopped(
                "The person at this computer stopped the capture".into(),
            ));
        }
        if state.asleep[index] {
            return Err(asleep(index));
        }
        if Some(state.versions[index]) == seen {
            return Ok(None);
        }
        self.seen = Some(state.versions[index]);
        Ok(Some(render(&state, index)))
    }
}

impl Drop for FakeCapture {
    fn drop(&mut self) {
        self.shared.captures.fetch_sub(1, Ordering::SeqCst);
    }
}

fn asleep(index: usize) -> ScreenError {
    ScreenError::Asleep(format!(
        "The display {} is switched off to save power; wake it to show it again",
        DISPLAYS[index].id
    ))
}

fn describe(event: &InputEvent, display: &FakeDisplay) -> String {
    match event {
        InputEvent::Move { x, y } => format!(
            "move {},{}",
            to_pixel(*x, display.width),
            to_pixel(*y, display.height)
        ),
        InputEvent::Button { button, action } => format!("{button:?} {action:?}").to_lowercase(),
        InputEvent::Scroll { dx, dy } => format!("scroll {dx} {dy}"),
        InputEvent::Key { code, action } => format!("key {code} {action:?}").to_lowercase(),
        InputEvent::Text { text } => format!("text \"{text}\""),
    }
}

fn render(state: &FakeState, index: usize) -> Frame {
    let display = &DISPLAYS[index];
    let mut canvas = Canvas::new(display.width, display.height, display.background);
    let grid = display
        .background
        .map(|channel| channel.saturating_add(0x18));
    for x in (0..display.width).step_by(64) {
        canvas.fill(x, 0, 1, display.height, grid);
    }
    for y in (0..display.height).step_by(64) {
        canvas.fill(0, y, display.width, 1, grid);
    }

    let white = [0xf0, 0xf0, 0xf0];
    let dim = [0xa0, 0xb0, 0xc0];
    canvas.text(
        24,
        24,
        4,
        white,
        &format!("{}  {}x{}", display.id, display.width, display.height),
    );
    let typed: String = {
        let chars: Vec<char> = state.typed[index].chars().collect();
        chars[chars.len().saturating_sub(60)..].iter().collect()
    };
    canvas.text(24, 80, 3, white, &format!("typed: {typed}"));
    let mine: Vec<&RecordedEvent> = state
        .events
        .iter()
        .filter(|recorded| recorded.display == display.id)
        .collect();
    canvas.text(
        24,
        116,
        2,
        dim,
        &format!(
            "{} events, clipboard: {}",
            mine.len(),
            state.clipboard.as_deref().unwrap_or("-")
        ),
    );
    for (line, recorded) in mine.iter().rev().take(LOG_LINES).enumerate() {
        canvas.text(
            24,
            150 + line as u32 * 22,
            2,
            dim,
            &describe(&recorded.event, display),
        );
    }

    if let Some((on, x, y)) = state.pointer
        && on == index
    {
        let color = if state.buttons.is_empty() {
            white
        } else {
            [0xff, 0x40, 0x40]
        };
        canvas.fill(x.saturating_sub(12), y, 25, 1, color);
        canvas.fill(x, y.saturating_sub(12), 1, 25, color);
        canvas.fill(x.saturating_sub(3), y.saturating_sub(3), 7, 7, color);
    }
    canvas.into_frame()
}

/// A BGRA picture to draw the fake's frames on.
struct Canvas {
    width: u32,
    height: u32,
    data: Vec<u8>,
}

impl Canvas {
    fn new(width: u32, height: u32, [r, g, b]: [u8; 3]) -> Self {
        let data = [b, g, r, 0xff].repeat(width as usize * height as usize);
        Self {
            width,
            height,
            data,
        }
    }

    fn fill(&mut self, x: u32, y: u32, width: u32, height: u32, [r, g, b]: [u8; 3]) {
        let right = (x + width).min(self.width);
        let bottom = (y + height).min(self.height);
        for row in y..bottom {
            for column in x..right {
                let at = (row as usize * self.width as usize + column as usize) * 4;
                self.data[at..at + 3].copy_from_slice(&[b, g, r]);
            }
        }
    }

    fn text(&mut self, x: u32, y: u32, scale: u32, color: [u8; 3], text: &str) {
        for (column, character) in text.chars().enumerate() {
            let glyph = BASIC_FONTS
                .get(character)
                .or_else(|| LATIN_FONTS.get(character))
                .or_else(|| BASIC_FONTS.get('?'))
                .unwrap_or_default();
            let left = x + column as u32 * 8 * scale;
            for (row, bits) in glyph.iter().enumerate() {
                for bit in 0..8 {
                    if bits & (1 << bit) != 0 {
                        self.fill(
                            left + bit * scale,
                            y + row as u32 * scale,
                            scale,
                            scale,
                            color,
                        );
                    }
                }
            }
        }
    }

    fn into_frame(self) -> Frame {
        Frame {
            width: self.width,
            height: self.height,
            stride: self.width as usize * 4,
            format: PixelFormat::Bgra8,
            data: self.data,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::Key;

    const NO_WAIT: Duration = Duration::from_millis(0);

    #[test]
    fn frames_change_only_when_input_reaches_their_display() {
        let fake = FakeBackend::new();
        let mut first = fake
            .open_capture("fake-1", &CaptureOptions::default())
            .unwrap();
        let mut second = fake
            .open_capture("fake-2", &CaptureOptions::default())
            .unwrap();
        let initial = first
            .next_frame(NO_WAIT)
            .unwrap()
            .expect("the first call returns a frame");
        assert_eq!((initial.width, initial.height), (1280, 800));
        assert_eq!(second.next_frame(NO_WAIT).unwrap().unwrap().width, 1920);
        assert!(first.next_frame(NO_WAIT).unwrap().is_none());

        fake.inject("fake-1", &InputEvent::Move { x: 0.5, y: 0.5 })
            .unwrap();
        let moved = first
            .next_frame(NO_WAIT)
            .unwrap()
            .expect("a frame after input");
        assert_eq!(moved.rgb_at(640, 400), [0xf0, 0xf0, 0xf0]);
        assert!(second.next_frame(NO_WAIT).unwrap().is_none());

        // Moving to the other display redraws both.
        fake.inject("fake-2", &InputEvent::Move { x: 0.0, y: 0.0 })
            .unwrap();
        assert!(first.next_frame(NO_WAIT).unwrap().is_some());
        assert!(second.next_frame(NO_WAIT).unwrap().is_some());
    }

    #[test]
    fn a_sleeping_display_answers_asleep_until_woken() {
        let fake = Arc::new(FakeBackend::new());
        let mut capture = fake
            .open_capture("fake-1", &CaptureOptions::default())
            .unwrap();
        capture.next_frame(NO_WAIT).unwrap();
        let sleeper = {
            let fake = fake.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(50));
                fake.sleep(Some("fake-1")).unwrap();
            })
        };
        // An open capture hears it at once.
        let error = capture.next_frame(Duration::from_secs(10)).unwrap_err();
        sleeper.join().unwrap();
        assert!(matches!(error, ScreenError::Asleep(_)), "{error:?}");
        assert_eq!(error.code(), "SCREEN_DISPLAY_ASLEEP");
        assert!(matches!(
            fake.open_capture("fake-1", &CaptureOptions::default()),
            Err(ScreenError::Asleep(_))
        ));
        // The other display is awake.
        let mut other = fake
            .open_capture("fake-2", &CaptureOptions::default())
            .unwrap();
        assert!(other.next_frame(NO_WAIT).unwrap().is_some());

        fake.wake("fake-1").unwrap();
        fake.wake("fake-1").unwrap();
        assert_eq!(fake.wakes(), 1);
        let mut capture = fake
            .open_capture("fake-1", &CaptureOptions::default())
            .unwrap();
        assert!(capture.next_frame(NO_WAIT).unwrap().is_some());
        assert!(matches!(
            fake.wake("nope"),
            Err(ScreenError::DisplayNotFound(_))
        ));
        fake.sleep(None).unwrap();
        assert!(matches!(
            capture.next_frame(NO_WAIT),
            Err(ScreenError::Asleep(_))
        ));
    }

    #[test]
    fn a_waiting_capture_wakes_on_input() {
        let fake = Arc::new(FakeBackend::new());
        let mut capture = fake
            .open_capture("fake-1", &CaptureOptions::default())
            .unwrap();
        capture.next_frame(NO_WAIT).unwrap();
        let injector = {
            let fake = fake.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(50));
                fake.inject("fake-1", &InputEvent::Text { text: "hi".into() })
                    .unwrap();
            })
        };
        let frame = capture.next_frame(Duration::from_secs(10)).unwrap();
        assert!(frame.is_some());
        injector.join().unwrap();
    }

    #[test]
    fn it_records_events_counts_captures_and_keeps_a_clipboard() {
        let fake = FakeBackend::new();
        let key = InputEvent::Key {
            code: Key::KeyA,
            action: Action::Down,
        };
        fake.inject("fake-2", &key).unwrap();
        assert_eq!(
            fake.events(),
            vec![RecordedEvent {
                display: "fake-2".into(),
                event: key.clone()
            }]
        );
        assert_eq!(
            fake.inject("nope", &key),
            Err(ScreenError::DisplayNotFound("nope".into()))
        );
        assert!(
            fake.open_capture("nope", &CaptureOptions::default())
                .is_err()
        );

        let capture = fake
            .open_capture("fake-1", &CaptureOptions::default())
            .unwrap();
        assert_eq!(fake.active_captures(), 1);
        drop(capture);
        assert_eq!(fake.active_captures(), 0);

        assert_eq!(fake.clipboard_get().unwrap(), None);
        fake.clipboard_set("copied ✓").unwrap();
        assert_eq!(fake.clipboard_get().unwrap().as_deref(), Some("copied ✓"));
    }

    #[test]
    fn displays_list_the_primary_first() {
        let displays = FakeBackend::new().displays().unwrap();
        assert_eq!(displays.len(), 2);
        assert!(displays[0].primary && !displays[1].primary);
        assert_eq!(displays[1].x, 1280);
    }
}
