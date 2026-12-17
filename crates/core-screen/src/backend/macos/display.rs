//! Displays from CoreGraphics. Ids are `CGDirectDisplayID`s; bounds are in
//! global points (origin at the main display's top left), frames in pixels.

use objc2_core_foundation::{CFBoolean, CFString, CGRect};
use objc2_core_graphics::{
    CGDirectDisplayID, CGDisplayBounds, CGDisplayCopyDisplayMode, CGDisplayIsAsleep,
    CGDisplayIsBuiltin, CGDisplayMirrorsDisplay, CGDisplayMode, CGError, CGGetOnlineDisplayList,
    CGMainDisplayID, CGSessionCopyCurrentDictionary,
};

use crate::error::ScreenError;
use crate::types::DisplayInfo;

const MAX_DISPLAYS: usize = 32;

/// A display as input and capture need it.
#[derive(Debug, Clone, Copy)]
pub(super) struct Target {
    pub id: CGDirectDisplayID,
    /// Global points.
    pub bounds: CGRect,
    /// Pixels.
    pub width: u32,
    pub height: u32,
    /// Pixels per point.
    pub scale: f64,
}

/// Connected displays, asleep ones included (the active list leaves them
/// out, and they must stay listed to be woken), without the ones that
/// mirror another.
fn online() -> Result<Vec<CGDirectDisplayID>, ScreenError> {
    let mut ids = [0 as CGDirectDisplayID; MAX_DISPLAYS];
    let mut count = 0u32;
    // SAFETY: `ids` holds `MAX_DISPLAYS` entries and `count` is a valid out pointer.
    let error =
        unsafe { CGGetOnlineDisplayList(MAX_DISPLAYS as u32, ids.as_mut_ptr(), &mut count) };
    if error != CGError::Success {
        return Err(ScreenError::Other(format!(
            "macOS could not list the displays (CGError {})",
            error.0
        )));
    }
    Ok(ids[..count as usize]
        .iter()
        .copied()
        .filter(|&id| CGDisplayMirrorsDisplay(id) == 0)
        .collect())
}

fn describe(id: CGDirectDisplayID) -> Option<Target> {
    let bounds = CGDisplayBounds(id);
    let mode = CGDisplayCopyDisplayMode(id)?;
    let points = CGDisplayMode::width(Some(&mode)) as f64;
    let pixels = CGDisplayMode::pixel_width(Some(&mode)) as f64;
    let scale = if points > 0.0 && pixels > 0.0 {
        pixels / points
    } else {
        1.0
    };
    // The mode is unrotated; the bounds are as the display is turned.
    let width = (bounds.size.width * scale).round() as u32;
    let height = (bounds.size.height * scale).round() as u32;
    (width > 0 && height > 0).then_some(Target {
        id,
        bounds,
        width,
        height,
        scale,
    })
}

pub(super) fn list() -> Result<Vec<DisplayInfo>, ScreenError> {
    let main = CGMainDisplayID();
    let mut external = 0;
    let mut displays = Vec::new();
    for id in online()? {
        let Some(target) = describe(id) else {
            continue;
        };
        let name = if CGDisplayIsBuiltin(id) {
            "Built-in display".to_owned()
        } else {
            external += 1;
            format!("Display {external}")
        };
        displays.push(DisplayInfo {
            id: id.to_string(),
            name,
            x: target.bounds.origin.x.round() as i32,
            y: target.bounds.origin.y.round() as i32,
            width: target.width,
            height: target.height,
            scale: target.scale,
            primary: id == main,
        });
    }
    Ok(displays)
}

pub(super) fn find(id: &str) -> Result<Target, ScreenError> {
    let not_found = || ScreenError::DisplayNotFound(id.into());
    let wanted: CGDirectDisplayID = id.parse().map_err(|_| not_found())?;
    if !online()?.contains(&wanted) {
        return Err(not_found());
    }
    describe(wanted).ok_or_else(not_found)
}

/// `Asleep` while display `id` is switched off to save power.
pub(super) fn awake(id: CGDirectDisplayID) -> Result<(), ScreenError> {
    if CGDisplayIsAsleep(id) {
        return Err(ScreenError::Asleep(format!(
            "The display {id} is switched off to save power; wake it to show it again"
        )));
    }
    Ok(())
}

/// Whether the login window covers the session (the screen is locked).
pub(super) fn screen_locked() -> bool {
    let Some(session) = CGSessionCopyCurrentDictionary() else {
        return false;
    };
    let key = CFString::from_static_str("CGSSessionScreenIsLocked");
    let key: &CFString = &key;
    // SAFETY: the session dictionary maps CFString keys to CF objects; the
    // value is borrowed from `session`, which outlives this read.
    let value = unsafe { session.value((key as *const CFString).cast()) };
    if value.is_null() {
        return false;
    }
    // SAFETY: this key's value is a CFBoolean.
    let locked: &CFBoolean = unsafe { &*value.cast() };
    locked.as_bool()
}
