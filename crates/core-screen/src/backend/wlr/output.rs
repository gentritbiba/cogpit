//! What `wl_output` and `xdg_output` say about each output, and the
//! [`DisplayInfo`] it makes.

use wayland_client::protocol::wl_output::{Transform, WlOutput};
use wayland_protocols::xdg::xdg_output::zv1::client::zxdg_output_v1::ZxdgOutputV1;

use super::image::transformed;
use crate::types::DisplayInfo;

#[derive(Debug, Clone)]
pub(super) struct Output {
    pub proxy: WlOutput,
    pub xdg: Option<ZxdgOutputV1>,
    pub info: OutputInfo,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct OutputInfo {
    /// The connector name (`DP-1`), from `wl_output` v4 or `xdg_output`.
    pub name: Option<String>,
    pub description: Option<String>,
    pub make: Option<String>,
    pub model: Option<String>,
    pub transform: Option<Transform>,
    /// The current mode in buffer pixels, before the transform.
    pub mode: Option<(i32, i32)>,
    pub scale: i32,
    /// `wl_output.geometry`'s position; compositors put the logical one there too.
    pub position: (i32, i32),
    pub logical_position: Option<(i32, i32)>,
    pub logical_size: Option<(i32, i32)>,
}

impl OutputInfo {
    pub fn transform(&self) -> Transform {
        self.transform.unwrap_or(Transform::Normal)
    }

    /// The size of captured frames: the mode, turned by the transform.
    pub fn frame_size(&self) -> Option<(u32, u32)> {
        let (width, height) = self.mode?;
        let (width, height) = (u32::try_from(width).ok()?, u32::try_from(height).ok()?);
        (width > 0 && height > 0).then(|| transformed(width, height, self.transform()))
    }

    /// The output's box in the compositor's logical space.
    pub fn logical_box(&self) -> Option<(i32, i32, i32, i32)> {
        let (x, y) = self.logical_position.unwrap_or(self.position);
        let (width, height) = match self.logical_size {
            Some(size) => size,
            None => {
                let (width, height) = self.frame_size()?;
                let scale = self.scale.max(1);
                (width as i32 / scale, height as i32 / scale)
            }
        };
        Some((x, y, width, height))
    }

    pub fn display(&self, global: u32) -> Option<DisplayInfo> {
        let (width, height) = self.frame_size()?;
        let (x, y, logical_width, _) = self.logical_box()?;
        let id = self
            .name
            .clone()
            .unwrap_or_else(|| format!("output-{global}"));
        let model = [self.make.as_deref(), self.model.as_deref()]
            .into_iter()
            .flatten()
            .filter(|part| !part.is_empty() && *part != "Unknown")
            .collect::<Vec<_>>()
            .join(" ");
        let name = match (&self.description, model.is_empty()) {
            (Some(description), _) if !description.is_empty() => description.clone(),
            (_, false) => format!("{model} ({id})"),
            _ => id.clone(),
        };
        let scale = if logical_width > 0 {
            f64::from(width) / f64::from(logical_width)
        } else {
            f64::from(self.scale.max(1))
        };
        Some(DisplayInfo {
            id,
            name,
            x,
            y,
            width,
            height,
            scale,
            primary: false,
        })
    }
}

/// Wayland has no primary output: the one at the layout's origin is, or
/// else the top-left-most.
pub(super) fn mark_primary(displays: &mut [DisplayInfo]) {
    let primary = displays
        .iter()
        .enumerate()
        .min_by_key(|(_, display)| ((display.x, display.y) != (0, 0), display.y, display.x))
        .map(|(index, _)| index);
    for (index, display) in displays.iter_mut().enumerate() {
        display.primary = Some(index) == primary;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info() -> OutputInfo {
        OutputInfo {
            name: Some("DP-1".into()),
            make: Some("Dell Inc.".into()),
            model: Some("DELL U2720Q".into()),
            mode: Some((3840, 2160)),
            scale: 2,
            logical_position: Some((0, 0)),
            logical_size: Some((2560, 1440)),
            ..OutputInfo::default()
        }
    }

    #[test]
    fn a_fractionally_scaled_output_reports_frame_pixels_and_its_scale() {
        let display = info().display(7).unwrap();
        assert_eq!(display.id, "DP-1");
        assert_eq!(display.name, "Dell Inc. DELL U2720Q (DP-1)");
        assert_eq!((display.width, display.height), (3840, 2160));
        assert_eq!(display.scale, 1.5);
        assert_eq!((display.x, display.y), (0, 0));
    }

    #[test]
    fn a_turned_output_swaps_its_frame_size() {
        let turned = OutputInfo {
            transform: Some(Transform::_90),
            logical_position: Some((2560, -200)),
            logical_size: Some((1080, 1920)),
            mode: Some((1920, 1080)),
            description: Some("Side screen".into()),
            ..info()
        };
        let display = turned.display(7).unwrap();
        assert_eq!((display.width, display.height), (1080, 1920));
        assert_eq!((display.x, display.y), (2560, -200));
        assert_eq!(display.scale, 1.0);
        assert_eq!(display.name, "Side screen");
    }

    #[test]
    fn without_xdg_output_the_geometry_and_integer_scale_are_used() {
        let bare = OutputInfo {
            name: None,
            make: None,
            model: None,
            position: (1920, 0),
            logical_position: None,
            logical_size: None,
            ..info()
        };
        let display = bare.display(9).unwrap();
        assert_eq!(display.id, "output-9");
        assert_eq!(display.name, "output-9");
        assert_eq!((display.x, display.y), (1920, 0));
        assert_eq!(display.scale, 2.0);
        assert_eq!(bare.logical_box(), Some((1920, 0, 1920, 1080)));
        assert!(OutputInfo::default().display(1).is_none());
    }

    #[test]
    fn the_output_at_the_origin_is_primary() {
        let at = |id: &str, x, y| DisplayInfo {
            id: id.into(),
            x,
            y,
            ..info().display(1).unwrap()
        };
        let mut displays = vec![at("left", -1920, 0), at("main", 0, 0), at("top", 0, -1080)];
        mark_primary(&mut displays);
        let primary: Vec<_> = displays.iter().map(|display| display.primary).collect();
        assert_eq!(primary, [false, true, false]);
        let mut none_at_origin = vec![at("b", 100, 50), at("a", 100, 0)];
        mark_primary(&mut none_at_origin);
        assert!(none_at_origin[1].primary && !none_at_origin[0].primary);
    }
}
