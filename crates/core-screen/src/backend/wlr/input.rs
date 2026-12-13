//! Input through one virtual pointer spanning the whole layout and one
//! virtual keyboard carrying our keymap.
//!
//! The pointer is not bound to an output on purpose: for a bound one,
//! wlroots turns absolute motion by the output's transform (as for a
//! touchscreen) and Hyprland does not, so on a rotated output they would
//! disagree. Over the layout, both map it into logical space unturned.

use std::io::Write;
use std::os::fd::AsFd;
use std::time::{Duration, Instant};

use rustix::fs::MemfdFlags;
use wayland_client::protocol::wl_keyboard::KeymapFormat;
use wayland_client::protocol::wl_pointer::{Axis, AxisSource, ButtonState};
use wayland_client::protocol::wl_seat::Capability;
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1;
use wayland_protocols_wlr::virtual_pointer::v1::client::zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1;

use super::client::Client;
use super::keymap::{self, Modifiers, Modmap};
use crate::error::ScreenError;
use crate::input::{Action, Button, InputEvent, to_pixel};

const ROUNDTRIP: Duration = Duration::from_secs(2);
/// How long clients get to bind a pointer or keyboard the seat only gained
/// with ours, before its first event. Desktops with real devices never wait.
const NEW_CAPABILITY_GRACE: Duration = Duration::from_millis(200);
/// What one wheel notch scrolls, as `wl_pointer.axis` reports for a mouse.
const NOTCH: f64 = 15.0;
/// Sub-steps per logical pixel, so a fractionally scaled output's physical
/// pixels stay reachable.
const PRECISION: f64 = 16.0;

#[derive(Default)]
pub(super) struct Input {
    pointer: Option<ZwlrVirtualPointerV1>,
    keyboard: Option<Keyboard>,
    epoch: Option<Instant>,
}

struct Keyboard {
    proxy: ZwpVirtualKeyboardV1,
    base: String,
    modmap: Modmap,
    modifiers: Modifiers,
}

impl Input {
    pub fn inject(
        &mut self,
        client: &Client,
        display: &str,
        event: &InputEvent,
    ) -> Result<(), ScreenError> {
        let time = self.time();
        match event {
            InputEvent::Move { x, y } => {
                let (pointer, mapping) = self.pointer(client, display)?;
                let (x, y, x_extent, y_extent) = mapping.place(*x, *y);
                pointer.motion_absolute(time, x, y, x_extent, y_extent);
                pointer.frame();
            }
            InputEvent::Button { button, action } => {
                let (pointer, _) = self.pointer(client, display)?;
                let state = match action {
                    Action::Down => ButtonState::Pressed,
                    Action::Up => ButtonState::Released,
                };
                pointer.button(time, button_code(*button), state);
                pointer.frame();
            }
            InputEvent::Scroll { dx, dy } => {
                let (pointer, _) = self.pointer(client, display)?;
                pointer.axis_source(AxisSource::Wheel);
                for (axis, notches) in [(Axis::VerticalScroll, *dy), (Axis::HorizontalScroll, *dx)]
                {
                    if notches != 0 {
                        pointer.axis_discrete(time, axis, f64::from(notches) * NOTCH, notches);
                    }
                }
                pointer.frame();
            }
            InputEvent::Key { code, action } => {
                let keyboard = self.keyboard(client)?;
                let down = *action == Action::Down;
                keyboard
                    .proxy
                    .key(time, u32::from(code.evdev()), u32::from(down));
                if let Some((depressed, locked)) =
                    keyboard.modifiers.key(&keyboard.modmap, code.evdev(), down)
                {
                    keyboard.proxy.modifiers(depressed, 0, locked, 0);
                }
            }
            InputEvent::Text { text } => return self.type_text(client, text),
        }
        client.flush()
    }

    fn time(&mut self) -> u32 {
        self.epoch
            .get_or_insert_with(Instant::now)
            .elapsed()
            .as_millis() as u32
    }

    /// The pointer, and where `display` sits in the layout it spans.
    fn pointer(
        &mut self,
        client: &Client,
        display: &str,
    ) -> Result<(ZwlrVirtualPointerV1, Mapping), ScreenError> {
        let (_, output) = client.output(display)?;
        let not_found = || ScreenError::DisplayNotFound(display.into());
        let (width, height) = output.info.frame_size().ok_or_else(not_found)?;
        let output = output.info.logical_box().ok_or_else(not_found)?;
        let layout = client
            .shared
            .lock()
            .outputs
            .values()
            .filter_map(|output| output.info.logical_box())
            .reduce(|a, b| {
                let (left, top) = (a.0.min(b.0), a.1.min(b.1));
                let (right, bottom) = ((a.0 + a.2).max(b.0 + b.2), (a.1 + a.3).max(b.1 + b.3));
                (left, top, right - left, bottom - top)
            })
            .ok_or_else(not_found)?;
        let pointer = match &self.pointer {
            Some(pointer) => pointer.clone(),
            None => {
                let manager = client
                    .globals
                    .pointer
                    .as_ref()
                    .ok_or(ScreenError::Unsupported)?;
                let had = seat_offers(client, Capability::Pointer);
                let pointer =
                    manager.create_virtual_pointer(client.globals.seat.as_ref(), &client.qh, ());
                self.pointer = Some(pointer.clone());
                settle(client, had, Capability::Pointer)?;
                pointer
            }
        };
        Ok((
            pointer,
            Mapping {
                width,
                height,
                output,
                layout,
            },
        ))
    }

    fn keyboard(&mut self, client: &Client) -> Result<&mut Keyboard, ScreenError> {
        if self.keyboard.is_none() {
            let manager = client
                .globals
                .keyboard
                .as_ref()
                .ok_or(ScreenError::Unsupported)?;
            let seat = client
                .globals
                .seat
                .as_ref()
                .ok_or(ScreenError::Unsupported)?;
            let had = seat_offers(client, Capability::Keyboard);
            let proxy = manager.create_virtual_keyboard(seat, &client.qh, ());
            let seat_keymap = client.shared.lock().seat_keymap.clone();
            let modmap = seat_keymap
                .as_deref()
                .and_then(Modmap::parse)
                .unwrap_or_else(Modmap::fallback);
            let base = seat_keymap.unwrap_or_else(|| keymap::FALLBACK.into());
            upload(&proxy, &base)?;
            settle(client, had, Capability::Keyboard)?;
            self.keyboard = Some(Keyboard {
                proxy,
                base,
                modmap,
                modifiers: Modifiers::default(),
            });
        }
        Ok(self.keyboard.as_mut().expect("just made"))
    }

    /// Types `text` with throwaway keymaps holding its characters, then puts
    /// the base keymap and the held modifiers back.
    fn type_text(&mut self, client: &Client, text: &str) -> Result<(), ScreenError> {
        let batches = keymap::text_batches(text);
        if batches.is_empty() {
            return Ok(());
        }
        let time = self.time();
        let keyboard = self.keyboard(client)?;
        let (depressed, locked) = keyboard.modifiers.masks();
        let typed = (|| {
            for batch in &batches {
                upload(&keyboard.proxy, &batch.keymap)?;
                keyboard.proxy.modifiers(0, 0, 0, 0);
                for &key in &batch.keys {
                    keyboard.proxy.key(time, u32::from(key), 1);
                    keyboard.proxy.key(time, u32::from(key), 0);
                    client.roundtrip(ROUNDTRIP)?;
                }
            }
            Ok(())
        })();
        let restored = upload(&keyboard.proxy, &keyboard.base).and_then(|()| {
            keyboard.proxy.modifiers(depressed, 0, locked, 0);
            client.roundtrip(ROUNDTRIP)
        });
        typed.and(restored)
    }
}

fn seat_offers(client: &Client, capability: Capability) -> bool {
    client
        .shared
        .lock()
        .seat_capabilities
        .is_some_and(|offered| offered.contains(capability))
}

/// Waits until the compositor has our new device and, when the seat lacked
/// that kind of device before, until clients have had time to bind it:
/// events sent earlier reach nobody.
fn settle(client: &Client, had: bool, capability: Capability) -> Result<(), ScreenError> {
    client.roundtrip(ROUNDTRIP)?;
    if !had {
        let deadline = Instant::now() + ROUNDTRIP;
        client.shared.wait(deadline, |state| {
            state
                .seat_capabilities
                .is_some_and(|offered| offered.contains(capability))
                .then_some(())
        })?;
        std::thread::sleep(NEW_CAPABILITY_GRACE);
    }
    Ok(())
}

fn upload(keyboard: &ZwpVirtualKeyboardV1, keymap: &str) -> Result<(), ScreenError> {
    let failed =
        |error: std::io::Error| ScreenError::Other(format!("could not pass a keymap: {error}"));
    let fd = rustix::fs::memfd_create("cogpit-keymap", MemfdFlags::CLOEXEC)
        .map_err(|error| failed(error.into()))?;
    let mut file = std::fs::File::from(fd);
    file.write_all(keymap.as_bytes())
        .and_then(|()| file.write_all(&[0]))
        .map_err(failed)?;
    keyboard.keymap(
        KeymapFormat::XkbV1 as u32,
        file.as_fd(),
        keymap.len() as u32 + 1,
    );
    Ok(())
}

/// `x, y, width, height` in the compositor's logical space.
type LogicalBox = (i32, i32, i32, i32);

/// How normalized display coordinates become `motion_absolute`
/// arguments: the pixel's centre inside the output's logical box, inside
/// the layout's, at [`PRECISION`] steps per logical pixel.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Mapping {
    /// The output's frame size in pixels.
    width: u32,
    height: u32,
    output: LogicalBox,
    layout: LogicalBox,
}

impl Mapping {
    fn place(self, x: f64, y: f64) -> (u32, u32, u32, u32) {
        let along = |normalized: f64, pixels: u32, origin: i32, size: i32, start: i32| {
            let pixel = f64::from(to_pixel(normalized, pixels)) + 0.5;
            let logical = f64::from(origin - start) + pixel * f64::from(size) / f64::from(pixels);
            (logical * PRECISION) as u32
        };
        let extent = |size: i32| (f64::from(size) * PRECISION) as u32;
        (
            along(x, self.width, self.output.0, self.output.2, self.layout.0),
            along(y, self.height, self.output.1, self.output.3, self.layout.1),
            extent(self.layout.2),
            extent(self.layout.3),
        )
    }
}

/// The `BTN_*` code of a button.
fn button_code(button: Button) -> u32 {
    match button {
        Button::Left => 0x110,
        Button::Right => 0x111,
        Button::Middle => 0x112,
        Button::Back => 0x113,
        Button::Forward => 0x114,
    }
}

impl Drop for Input {
    fn drop(&mut self) {
        if let Some(pointer) = &self.pointer {
            pointer.destroy();
        }
        if let Some(keyboard) = &self.keyboard {
            keyboard.proxy.destroy();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_single_output_maps_pixel_centres_onto_itself() {
        let mapping = Mapping {
            width: 1280,
            height: 720,
            output: (0, 0, 1280, 720),
            layout: (0, 0, 1280, 720),
        };
        assert_eq!(mapping.place(0.25, 1.0), (5128, 11512, 20480, 11520));
        assert_eq!(mapping.place(0.25, 1.0).0 / 16, 320);
    }

    #[test]
    fn a_layout_pointer_lands_inside_the_outputs_logical_box() {
        // A 1.5-scaled 4K output right of a 1920x1080 one that sits 100 px lower.
        let mapping = Mapping {
            width: 3840,
            height: 2160,
            output: (1920, 0, 2560, 1440),
            layout: (0, 0, 4480, 1440),
        };
        let (x, y, x_extent, y_extent) = mapping.place(0.0, 0.5);
        assert_eq!((x_extent, y_extent), (4480 * 16, 1440 * 16));
        let logical = |value: u32| f64::from(value) / PRECISION;
        let step = 1.0 / PRECISION;
        assert!((logical(x) - 1920.33).abs() < step, "{}", logical(x));
        assert!((logical(y) - 720.33).abs() < step, "{}", logical(y));
    }
}
