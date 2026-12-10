//! The shared monitors, from the session's ScreenCast streams, and where
//! each one's pixels are in a screenshot of the whole desktop.

use crate::types::DisplayInfo;

/// One shared monitor in the compositor's logical space. Absolute pointer
/// motion is relative to its stream's PipeWire node.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Monitor {
    pub id: String,
    pub node: u32,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Monitor {
    /// A normalized coordinate across `extent` logical units, kept on the monitor.
    pub fn logical(normalized: f64, extent: u32) -> f64 {
        let extent = f64::from(extent.max(1));
        (normalized * extent).clamp(0.0, extent - 1.0)
    }
}

/// What a stream says about itself.
#[derive(Debug, Clone, Copy)]
pub(super) struct StreamFacts<'a> {
    pub node: u32,
    pub id: Option<&'a str>,
    pub position: Option<(i32, i32)>,
    pub size: Option<(i32, i32)>,
}

/// A rectangle of screenshot pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Rect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Layout {
    monitors: Vec<Monitor>,
}

impl Layout {
    /// Streams without a size cannot be mapped and are left out.
    pub fn new<'a>(streams: impl IntoIterator<Item = StreamFacts<'a>>) -> Self {
        let mut monitors: Vec<Monitor> = Vec::new();
        for (index, stream) in streams.into_iter().enumerate() {
            let Some((width, height)) = stream.size else {
                continue;
            };
            let (Ok(width), Ok(height)) = (u32::try_from(width), u32::try_from(height)) else {
                continue;
            };
            if width == 0 || height == 0 {
                continue;
            }
            let fallback = (index + 1).to_string();
            let id = stream
                .id
                .filter(|id| !id.is_empty() && !monitors.iter().any(|m| m.id == *id))
                .unwrap_or(&fallback);
            let (x, y) = stream.position.unwrap_or((0, 0));
            monitors.push(Monitor {
                id: id.to_owned(),
                node: stream.node,
                x,
                y,
                width,
                height,
            });
        }
        Self { monitors }
    }

    pub fn is_empty(&self) -> bool {
        self.monitors.is_empty()
    }

    pub fn monitor(&self, id: &str) -> Option<&Monitor> {
        self.monitors.iter().find(|monitor| monitor.id == id)
    }

    /// The desktop's logical top-left: the screenshot starts there.
    fn origin(&self) -> (i32, i32) {
        let x = self.monitors.iter().map(|m| m.x).min().unwrap_or(0).min(0);
        let y = self.monitors.iter().map(|m| m.y).min().unwrap_or(0).min(0);
        (x, y)
    }

    /// Screenshot pixels per logical unit, for a screenshot of `width`×`height`.
    /// The screenshot shows the whole desktop, which the shared monitors bound
    /// from below; a monitor that was not shared can only widen it, so the
    /// smaller of the two ratios is the one to trust.
    pub fn scale(&self, width: u32, height: u32) -> f64 {
        let (left, top) = self.origin();
        let right = self
            .monitors
            .iter()
            .map(|m| i64::from(m.x) + i64::from(m.width))
            .max();
        let bottom = self
            .monitors
            .iter()
            .map(|m| i64::from(m.y) + i64::from(m.height))
            .max();
        let (Some(right), Some(bottom)) = (right, bottom) else {
            return 1.0;
        };
        let extent_x = (right - i64::from(left)) as f64;
        let extent_y = (bottom - i64::from(top)) as f64;
        let scale = (f64::from(width) / extent_x).min(f64::from(height) / extent_y);
        if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        }
    }

    /// Where `monitor` is in a screenshot of `width`×`height` at `scale`.
    pub fn rect(&self, monitor: &Monitor, scale: f64, width: u32, height: u32) -> Option<Rect> {
        let (left, top) = self.origin();
        let at = |offset: i32, origin: i32| (f64::from(offset - origin) * scale).round() as u32;
        let x = at(monitor.x, left).min(width.checked_sub(1)?);
        let y = at(monitor.y, top).min(height.checked_sub(1)?);
        let span = |extent: u32, from: u32, limit: u32| {
            ((f64::from(extent) * scale).round() as u32).clamp(1, limit - from)
        };
        Some(Rect {
            x,
            y,
            width: span(monitor.width, x, width),
            height: span(monitor.height, y, height),
        })
    }

    /// The monitors as displays whose frames are `scale` pixels per logical unit.
    pub fn displays(&self, scale: f64) -> Vec<DisplayInfo> {
        self.monitors
            .iter()
            .enumerate()
            .map(|(index, monitor)| DisplayInfo {
                id: monitor.id.clone(),
                name: format!("Display {}", index + 1),
                x: monitor.x,
                y: monitor.y,
                width: ((f64::from(monitor.width) * scale).round() as u32).max(1),
                height: ((f64::from(monitor.height) * scale).round() as u32).max(1),
                scale,
                primary: index == 0,
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream(
        node: u32,
        id: Option<&str>,
        position: (i32, i32),
        size: (i32, i32),
    ) -> StreamFacts<'_> {
        StreamFacts {
            node,
            id,
            position: Some(position),
            size: Some(size),
        }
    }

    #[test]
    fn streams_become_monitors_with_unique_ids() {
        let layout = Layout::new([
            stream(40, Some("0"), (0, 0), (1280, 800)),
            stream(41, Some("0"), (1280, 0), (1920, 1080)),
            StreamFacts {
                node: 42,
                id: None,
                position: None,
                size: None,
            },
            stream(43, None, (0, 800), (0, 600)),
        ]);
        assert_eq!(layout.monitors.len(), 2);
        assert_eq!(layout.monitors[0].id, "0");
        assert_eq!(layout.monitors[1].id, "2");
        assert_eq!(layout.monitor("2").unwrap().node, 41);
        assert!(layout.monitor("3").is_none());
        let displays = layout.displays(1.0);
        assert_eq!(displays[0].name, "Display 1");
        assert!(displays[0].primary && !displays[1].primary);
        assert_eq!((displays[1].x, displays[1].width), (1280, 1920));
    }

    #[test]
    fn one_monitor_fills_the_screenshot_at_any_scale() {
        let layout = Layout::new([stream(40, Some("a"), (0, 0), (1280, 800))]);
        assert_eq!(layout.scale(1280, 800), 1.0);
        let scale = layout.scale(2560, 1600);
        assert_eq!(scale, 2.0);
        let monitor = layout.monitor("a").unwrap();
        assert_eq!(
            layout.rect(monitor, scale, 2560, 1600),
            Some(Rect {
                x: 0,
                y: 0,
                width: 2560,
                height: 1600
            })
        );
        assert_eq!(layout.displays(scale)[0].width, 2560);
        assert_eq!(layout.displays(1.5)[0].height, 1200);
    }

    #[test]
    fn side_by_side_monitors_split_the_screenshot() {
        let layout = Layout::new([
            stream(40, Some("left"), (0, 0), (1280, 800)),
            stream(41, Some("right"), (1280, 0), (1920, 1080)),
        ]);
        let scale = layout.scale(3200, 1080);
        assert_eq!(scale, 1.0);
        let right = layout.monitor("right").unwrap();
        assert_eq!(
            layout.rect(right, scale, 3200, 1080),
            Some(Rect {
                x: 1280,
                y: 0,
                width: 1920,
                height: 1080
            })
        );
    }

    #[test]
    fn an_unshared_monitor_below_does_not_stretch_the_scale() {
        // Only the top monitor was shared; the screenshot also holds one below it.
        let layout = Layout::new([stream(40, Some("top"), (0, 0), (1280, 800))]);
        assert_eq!(layout.scale(1280, 1600), 1.0);
    }

    #[test]
    fn negative_positions_are_measured_from_the_desktops_corner() {
        let layout = Layout::new([
            stream(40, Some("left"), (-1280, 0), (1280, 800)),
            stream(41, Some("main"), (0, 0), (1280, 800)),
        ]);
        let main = layout.monitor("main").unwrap();
        assert_eq!(layout.rect(main, 1.0, 2560, 800).unwrap().x, 1280);
    }

    #[test]
    fn a_rect_never_leaves_the_screenshot() {
        let layout = Layout::new([stream(40, Some("a"), (0, 0), (1280, 800))]);
        let monitor = layout.monitor("a").unwrap();
        let rect = layout.rect(monitor, 1.0, 1000, 700).unwrap();
        assert_eq!((rect.width, rect.height), (1000, 700));
        assert_eq!(layout.rect(monitor, 1.0, 0, 700), None);
    }

    #[test]
    fn normalized_coordinates_stay_on_the_monitor() {
        assert_eq!(Monitor::logical(0.0, 1280), 0.0);
        assert_eq!(Monitor::logical(0.5, 1280), 640.0);
        assert_eq!(Monitor::logical(1.0, 1280), 1279.0);
        assert_eq!(Monitor::logical(1.0, 0), 0.0);
    }
}
