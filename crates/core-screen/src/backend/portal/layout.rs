//! The shared monitors, from the session's ScreenCast streams, and where
//! each one's pixels are in a screenshot of the whole desktop. Only every
//! output's box (xdg-output) says that: a monitor that was not shared still
//! takes room in the screenshot. A stream shows one output wherever it
//! goes, so each is bound to its output's name when the session starts.

use super::outputs::{Output, OutputId};
use crate::types::DisplayInfo;

const NO_OUTPUTS: &str = "This desktop does not tell Cogpit where its screens are (xdg-output), so Cogpit cannot show the shared screen on its own";
const UNMATCHED: &str = "Cogpit cannot match the shared screen to one of this desktop's screens, so it cannot show it on its own";
const UNCONFIRMED: &str = "The desktop's screenshot does not fit the layout of its screens, so Cogpit cannot show the shared screen on its own";
const GONE: &str = "The shared screen is no longer connected to this computer";

/// How far apart the across and down ratios may be, for rounding.
const SCALE_TOLERANCE: f64 = 0.01;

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
    /// The one output with its position and size when the session started.
    pub output: Option<OutputId>,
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
    /// A stream was left out.
    partial: bool,
}

impl Layout {
    /// Streams without a size cannot be mapped and are left out. `outputs`
    /// are the compositor's as the session started; a stream is bound to
    /// the one with its position and size.
    pub fn new<'a>(
        streams: impl IntoIterator<Item = StreamFacts<'a>>,
        outputs: Option<&[Output]>,
    ) -> Self {
        let mut layout = Self::default();
        for (index, stream) in streams.into_iter().enumerate() {
            let size = stream
                .size
                .and_then(|(w, h)| Some((u32::try_from(w).ok()?, u32::try_from(h).ok()?)))
                .filter(|&(w, h)| w > 0 && h > 0);
            let Some((width, height)) = size else {
                layout.partial = true;
                continue;
            };
            let monitors = &mut layout.monitors;
            let fallback = (index + 1).to_string();
            let id = stream
                .id
                .filter(|id| !id.is_empty() && !monitors.iter().any(|m| m.id == *id))
                .unwrap_or(&fallback);
            let output = stream.position.zip(outputs).and_then(|(at, outputs)| {
                let mut same = outputs.iter().filter(|output| {
                    (output.x, output.y) == at
                        && (i64::from(output.width), i64::from(output.height))
                            == (i64::from(width), i64::from(height))
                });
                match (same.next(), same.next()) {
                    (Some(output), None) => unique(outputs, &output.id).map(|o| o.id.clone()),
                    _ => None,
                }
            });
            let (x, y) = stream.position.unwrap_or((0, 0));
            monitors.push(Monitor {
                id: id.to_owned(),
                node: stream.node,
                x,
                y,
                width,
                height,
                output,
            });
        }
        layout
    }

    pub fn is_empty(&self) -> bool {
        self.monitors.is_empty()
    }

    pub fn monitor(&self, id: &str) -> Option<&Monitor> {
        self.monitors.iter().find(|monitor| monitor.id == id)
    }

    /// The outputs that were shared, for the restore token to remember;
    /// empty unless every stream was bound to its output.
    pub fn shared(&self) -> Vec<OutputId> {
        if self.partial {
            return Vec::new();
        }
        self.monitors
            .iter()
            .map(|monitor| monitor.output.clone())
            .collect::<Option<Vec<_>>>()
            .unwrap_or_default()
    }

    /// Screenshot pixels per logical unit in a `width`×`height` screenshot
    /// of the whole desktop, for the displays' sizes.
    pub fn scale(outputs: Option<&[Output]>, width: u32, height: u32) -> Result<f64, &'static str> {
        ratios(outputs.ok_or(NO_OUTPUTS)?, width, height).map(|(across, down)| across.min(down))
    }

    /// Where `monitor` is in a `width`×`height` screenshot of the whole
    /// desktop taken while the compositor had `outputs`.
    pub fn rect(
        &self,
        monitor: &Monitor,
        outputs: Option<&[Output]>,
        width: u32,
        height: u32,
    ) -> Result<Rect, &'static str> {
        let outputs = outputs.ok_or(NO_OUTPUTS)?;
        let output = unique(outputs, monitor.output.as_ref().ok_or(UNMATCHED)?).ok_or(GONE)?;
        let size = (i64::from(monitor.width), i64::from(monitor.height));
        if (i64::from(output.width), i64::from(output.height)) != size {
            return Err(UNCONFIRMED);
        }
        let (across, down) = ratios(outputs, width, height)?;
        let (left, top, _, _) = extent(outputs)?;
        let at = |offset: i32, origin: i64, scale: f64| {
            ((i64::from(offset) - origin) as f64 * scale).round() as u32
        };
        let x = at(output.x, left, across).min(width - 1);
        let y = at(output.y, top, down).min(height - 1);
        let span = |extent: u32, scale: f64, from: u32, limit: u32| {
            ((f64::from(extent) * scale).round() as u32).clamp(1, limit - from)
        };
        Ok(Rect {
            x,
            y,
            width: span(monitor.width, across, x, width),
            height: span(monitor.height, down, y, height),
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

/// The one output named `id`.
fn unique<'a>(outputs: &'a [Output], id: &OutputId) -> Option<&'a Output> {
    let mut named = outputs.iter().filter(|output| &output.id == id);
    match (named.next(), named.next()) {
        (Some(output), None) => Some(output),
        _ => None,
    }
}

/// The desktop's logical box, `(left, top, right, bottom)`: every output's,
/// shared or not.
fn extent(outputs: &[Output]) -> Result<(i64, i64, i64, i64), &'static str> {
    let left = outputs.iter().map(|o| i64::from(o.x)).min();
    let top = outputs.iter().map(|o| i64::from(o.y)).min();
    let right = outputs
        .iter()
        .map(|o| i64::from(o.x) + i64::from(o.width))
        .max();
    let bottom = outputs
        .iter()
        .map(|o| i64::from(o.y) + i64::from(o.height))
        .max();
    match (left, top, right, bottom) {
        (Some(left), Some(top), Some(right), Some(bottom)) => Ok((left, top, right, bottom)),
        _ => Err(NO_OUTPUTS),
    }
}

/// Screenshot pixels per logical unit across and down a `width`×`height`
/// screenshot of the whole desktop: the same, but for rounding, or the
/// screenshot shows some other layout.
fn ratios(outputs: &[Output], width: u32, height: u32) -> Result<(f64, f64), &'static str> {
    let (left, top, right, bottom) = extent(outputs)?;
    let across = f64::from(width) / (right - left) as f64;
    let down = f64::from(height) / (bottom - top) as f64;
    let same = (across - down).abs() <= across.max(down) * SCALE_TOLERANCE;
    if same && across.is_finite() && across > 0.0 {
        Ok((across, down))
    } else {
        Err(UNCONFIRMED)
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

    fn output(name: &str, x: i32, y: i32, width: i32, height: i32) -> Output {
        Output {
            id: OutputId {
                name: name.into(),
                description: format!("{name} screen"),
            },
            x,
            y,
            width,
            height,
        }
    }

    /// One shared 1280×800 monitor at `at`, among `outputs`.
    fn shared(at: (i32, i32), outputs: &[Output]) -> Layout {
        Layout::new([stream(40, Some("a"), at, (1280, 800))], Some(outputs))
    }

    fn whole(width: u32, height: u32) -> Rect {
        Rect {
            x: 0,
            y: 0,
            width,
            height,
        }
    }

    #[test]
    fn streams_become_monitors_with_unique_ids() {
        let layout = Layout::new(
            [
                stream(40, Some("0"), (0, 0), (1280, 800)),
                stream(41, Some("0"), (1280, 0), (1920, 1080)),
                StreamFacts {
                    node: 42,
                    id: None,
                    position: None,
                    size: None,
                },
                stream(43, None, (0, 800), (0, 600)),
            ],
            None,
        );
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
        let outputs = [output("Meta-0", 0, 0, 1280, 800)];
        let layout = shared((0, 0), &outputs);
        assert_eq!(Layout::scale(Some(&outputs), 1280, 800), Ok(1.0));
        assert_eq!(
            Layout::scale(Some(&outputs), 1281, 801),
            Ok(1281.0 / 1280.0)
        );
        assert_eq!(Layout::scale(Some(&outputs), 2560, 1600), Ok(2.0));
        let monitor = layout.monitor("a").unwrap();
        assert_eq!(
            layout.rect(monitor, Some(&outputs), 2560, 1600),
            Ok(whole(2560, 1600))
        );
        assert_eq!(layout.displays(2.0)[0].width, 2560);
        assert_eq!(layout.shared()[0].name, "Meta-0");
    }

    #[test]
    fn an_unshared_monitor_keeps_its_room_in_the_screenshot() {
        // Only the top-left of a diagonal pair was shared: the screenshot of
        // both is twice its size each way, as a HiDPI scale of 2 would be.
        let diagonal = [
            output("Meta-0", 0, 0, 1280, 800),
            output("Meta-1", 1280, 800, 1280, 800),
        ];
        let top_left = shared((0, 0), &diagonal);
        let monitor = top_left.monitor("a").unwrap();
        assert_eq!(
            top_left.rect(monitor, Some(&diagonal), 2560, 1600),
            Ok(whole(1280, 800))
        );
        let bottom_right = shared((1280, 800), &diagonal);
        let monitor = bottom_right.monitor("a").unwrap();
        let only_it = Rect {
            x: 1280,
            y: 800,
            ..whole(1280, 800)
        };
        assert_eq!(
            bottom_right.rect(monitor, Some(&diagonal), 2560, 1600),
            Ok(only_it)
        );

        // The top-left of a 2×2 grid, at a scale of 2.
        let grid: Vec<_> = (0..4)
            .map(|i| {
                output(
                    &format!("Meta-{i}"),
                    (i % 2) * 1280,
                    (i / 2) * 800,
                    1280,
                    800,
                )
            })
            .collect();
        let corner = shared((0, 0), &grid);
        let monitor = corner.monitor("a").unwrap();
        assert_eq!(
            corner.rect(monitor, Some(&grid), 5120, 3200),
            Ok(whole(2560, 1600))
        );
    }

    #[test]
    fn a_crop_follows_its_output_when_monitors_trade_places() {
        let before = [
            output("Meta-0", 0, 0, 1280, 800),
            output("Meta-1", 1280, 0, 1280, 800),
        ];
        let layout = shared((0, 0), &before);
        let monitor = layout.monitor("a").unwrap();
        // Same-size monitors swapped while the session ran: the screenshot
        // keeps its size, and the shared one is now on the right.
        let swapped = [
            output("Meta-1", 0, 0, 1280, 800),
            output("Meta-0", 1280, 0, 1280, 800),
        ];
        let right = Rect {
            x: 1280,
            ..whole(1280, 800)
        };
        assert_eq!(layout.rect(monitor, Some(&swapped), 2560, 800), Ok(right));
        // Gone, or resized.
        assert_eq!(
            layout.rect(monitor, Some(&swapped[..1]), 1280, 800),
            Err(GONE)
        );
        let resized = [output("Meta-0", 0, 0, 1920, 1080)];
        assert_eq!(
            layout.rect(monitor, Some(&resized), 1920, 1080),
            Err(UNCONFIRMED)
        );
    }

    #[test]
    fn negative_positions_are_measured_from_the_desktops_corner() {
        let outputs = [
            output("Meta-0", -1280, 0, 1280, 800),
            output("Meta-1", 0, 0, 1280, 800),
        ];
        let layout = shared((0, 0), &outputs);
        let monitor = layout.monitor("a").unwrap();
        assert_eq!(
            layout.rect(monitor, Some(&outputs), 2560, 800).unwrap().x,
            1280
        );
    }

    #[test]
    fn a_crop_that_cannot_be_confirmed_is_refused() {
        let one = [output("Meta-0", 0, 0, 1280, 800)];
        let layout = shared((0, 0), &one);
        let monitor = layout.monitor("a").unwrap();
        assert_eq!(layout.rect(monitor, None, 1280, 800), Err(NO_OUTPUTS));
        assert_eq!(Layout::scale(None, 1280, 800), Err(NO_OUTPUTS));
        assert_eq!(Layout::scale(Some(&[]), 1280, 800), Err(NO_OUTPUTS));
        // A screenshot of another shape than the outputs: one appeared.
        assert_eq!(
            layout.rect(monitor, Some(&one), 2560, 800),
            Err(UNCONFIRMED)
        );
        assert_eq!(layout.rect(monitor, Some(&one), 0, 0), Err(UNCONFIRMED));

        // The stream matched no output, or two, when the session started.
        let blind = Layout::new([stream(40, Some("a"), (0, 0), (1280, 800))], None);
        let elsewhere = shared((0, 0), &[output("Meta-0", 0, 0, 1920, 1080)]);
        let mirrored = shared(
            (0, 0),
            &[
                output("Meta-0", 0, 0, 1280, 800),
                output("Meta-1", 0, 0, 1280, 800),
            ],
        );
        for unbound in [blind, elsewhere, mirrored] {
            let monitor = unbound.monitor("a").unwrap();
            assert_eq!(unbound.rect(monitor, Some(&one), 1280, 800), Err(UNMATCHED));
            assert!(unbound.shared().is_empty());
        }
    }

    #[test]
    fn a_stream_without_a_position_is_bound_to_no_output() {
        // The right-hand one of two monitors of the same size was shared.
        let outputs = [
            output("Meta-0", 0, 0, 1280, 800),
            output("Meta-1", 1280, 0, 1280, 800),
        ];
        let layout = Layout::new(
            [StreamFacts {
                position: None,
                ..stream(40, Some("a"), (1280, 0), (1280, 800))
            }],
            Some(&outputs),
        );
        let monitor = layout.monitor("a").unwrap();
        assert_eq!(monitor.output, None);
        assert_eq!(
            layout.rect(monitor, Some(&outputs), 2560, 800),
            Err(UNMATCHED)
        );
        assert!(layout.shared().is_empty());
    }

    #[test]
    fn a_token_remembers_outputs_only_when_every_stream_has_one() {
        let outputs = [
            output("Meta-0", 0, 0, 1280, 800),
            output("Meta-1", 1280, 0, 1280, 800),
        ];
        let a = stream(40, Some("a"), (0, 0), (1280, 800));
        let b = stream(41, Some("b"), (1280, 0), (1280, 800));
        let both = Layout::new([a, b], Some(&outputs));
        assert_eq!(both.shared().len(), 2);
        let unbound = Layout::new([a, b], Some(&outputs[..1]));
        assert!(unbound.shared().is_empty());
        // A stream without a size is left out of the monitors, not the check.
        let unsized_b = StreamFacts { size: None, ..b };
        let partial = Layout::new([a, unsized_b], Some(&outputs));
        assert!(partial.monitor("a").unwrap().output.is_some());
        assert!(partial.shared().is_empty());
    }

    #[test]
    fn a_rect_never_leaves_the_screenshot() {
        let outputs = [output("Meta-0", 0, 0, 1280, 800)];
        let layout = shared((0, 0), &outputs);
        let monitor = layout.monitor("a").unwrap();
        assert_eq!(
            layout.rect(monitor, Some(&outputs), 1279, 799),
            Ok(whole(1279, 799))
        );
    }

    #[test]
    fn normalized_coordinates_stay_on_the_monitor() {
        assert_eq!(Monitor::logical(0.0, 1280), 0.0);
        assert_eq!(Monitor::logical(0.5, 1280), 640.0);
        assert_eq!(Monitor::logical(1.0, 1280), 1279.0);
        assert_eq!(Monitor::logical(1.0, 0), 0.0);
    }
}
