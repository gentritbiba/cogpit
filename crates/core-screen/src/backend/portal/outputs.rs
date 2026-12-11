//! Every output the compositor has, from xdg-output. The portal names only
//! the monitors that were shared, but a screenshot shows them all: this is
//! how a shared monitor is found in it, and how a saved approval tells
//! whether its monitors are still there.

use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use wayland_client::globals::{GlobalListContents, registry_queue_init};
use wayland_client::protocol::{wl_output, wl_registry};
use wayland_client::{Connection, Dispatch, EventQueue, Proxy, QueueHandle, delegate_noop};
use wayland_protocols::xdg::xdg_output::zv1::client::{zxdg_output_manager_v1, zxdg_output_v1};

/// Why the outputs around some work are not known.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Unsteady {
    /// They changed meanwhile, even if they changed back.
    Moved,
    /// They could not be read.
    Unread(String),
}

impl std::fmt::Display for Unsteady {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Moved => f.write_str("the outputs changed while they were watched"),
            Self::Unread(why) => f.write_str(why),
        }
    }
}

fn unread(error: impl ToString) -> Unsteady {
    Unsteady::Unread(error.to_string())
}

/// How an output is known across sessions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct OutputId {
    /// The connector (`DP-1`, `Meta-0`).
    pub name: String,
    pub description: String,
}

/// An output's box in the compositor's logical space.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Output {
    pub id: OutputId,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// The outputs, read once and then watched until [`Watch::finish`]: a
/// shared stream's position names its output only if none moved in between.
pub(super) struct Watch {
    outputs: Vec<Output>,
    queue: EventQueue<Reader>,
    reader: Reader,
    hang_up: UnixStream,
}

impl Watch {
    /// Reads the outputs of the compositor at `socket`, giving up after `timeout`.
    pub fn start(socket: &Path, timeout: Duration) -> Result<Self, Unsteady> {
        let stream = UnixStream::connect(socket).map_err(unread)?;
        let hang_up = stream.try_clone().map_err(unread)?;
        let (outputs, queue, reader) = within(&hang_up, timeout, move || read_from(stream))?;
        Ok(Self {
            outputs,
            queue,
            reader,
            hang_up,
        })
    }

    /// The outputs it started with, unless any changed since, even if it
    /// changed back.
    pub fn finish(self, timeout: Duration) -> Result<Vec<Output>, Unsteady> {
        let Self {
            outputs,
            mut queue,
            mut reader,
            hang_up,
        } = self;
        within(&hang_up, timeout, move || {
            queue.roundtrip(&mut reader).map_err(unread)?;
            if reader.changed {
                return Err(Unsteady::Moved);
            }
            Ok(outputs)
        })
    }
}

/// Reads the outputs of the compositor at `socket`, giving up after `timeout`.
pub(super) fn read(socket: &Path, timeout: Duration) -> Result<Vec<Output>, Unsteady> {
    Watch::start(socket, timeout).map(|watch| watch.outputs)
}

/// Runs `talk` with the compositor on its own thread, and hangs up on it
/// after `timeout`, which ends whatever read `talk` is blocked in.
fn within<T: Send + 'static>(
    hang_up: &UnixStream,
    timeout: Duration,
    talk: impl FnOnce() -> Result<T, Unsteady> + Send + 'static,
) -> Result<T, Unsteady> {
    let (sender, receiver) = mpsc::channel();
    std::thread::Builder::new()
        .name("screen-outputs".into())
        .spawn(move || {
            let _ = sender.send(talk());
        })
        .map_err(unread)?;
    receiver.recv_timeout(timeout).unwrap_or_else(|_| {
        let _ = hang_up.shutdown(Shutdown::Both);
        Err(unread("the compositor did not answer"))
    })
}

type Read = (Vec<Output>, EventQueue<Reader>, Reader);

fn read_from(stream: UnixStream) -> Result<Read, Unsteady> {
    let connection = Connection::from_socket(stream).map_err(unread)?;
    let (globals, mut queue) = registry_queue_init::<Reader>(&connection).map_err(unread)?;
    let handle = queue.handle();
    let manager: zxdg_output_manager_v1::ZxdgOutputManagerV1 = globals
        .bind(&handle, 2..=3, ())
        .map_err(|_| unread("the compositor has no xdg-output"))?;
    let mut reader = Reader::default();
    for global in globals.contents().clone_list() {
        if global.interface == wl_output::WlOutput::interface().name {
            let output: wl_output::WlOutput =
                globals
                    .registry()
                    .bind(global.name, global.version.min(4), &handle, ());
            manager.get_xdg_output(&output, &handle, reader.outputs.len());
            reader.outputs.push(Partial::default());
            reader.globals.push(global.name);
        }
    }
    queue.roundtrip(&mut reader).map_err(unread)?;
    if reader.changed {
        return Err(Unsteady::Moved);
    }
    reader.read = true;
    let outputs = std::mem::take(&mut reader.outputs)
        .into_iter()
        .map(Partial::finish)
        .collect::<Result<_, _>>()
        .map_err(unread)?;
    Ok((outputs, queue, reader))
}

#[derive(Default)]
struct Reader {
    outputs: Vec<Partial>,
    /// The registry names of the outputs read.
    globals: Vec<u32>,
    /// Every output was described: whatever is said about them from now on
    /// is a change.
    read: bool,
    changed: bool,
}

impl Reader {
    fn told(&mut self) {
        self.changed |= self.read;
    }
}

#[derive(Default)]
struct Partial {
    name: Option<String>,
    description: Option<String>,
    position: Option<(i32, i32)>,
    size: Option<(i32, i32)>,
}

impl Partial {
    fn finish(self) -> Result<Output, String> {
        let (Some(name), Some((x, y)), Some((width, height))) =
            (self.name, self.position, self.size)
        else {
            return Err("an output did not say where it is".into());
        };
        Ok(Output {
            id: OutputId {
                name,
                description: self.description.unwrap_or_default(),
            },
            x,
            y,
            width,
            height,
        })
    }
}

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for Reader {
    fn event(
        reader: &mut Self,
        _: &wl_registry::WlRegistry,
        event: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        // After the first list, while any output is being read or watched.
        reader.changed |= match event {
            wl_registry::Event::Global { interface, .. } => {
                interface == wl_output::WlOutput::interface().name
            }
            wl_registry::Event::GlobalRemove { name } => reader.globals.contains(&name),
            _ => false,
        };
    }
}

impl Dispatch<wl_output::WlOutput, ()> for Reader {
    fn event(
        reader: &mut Self,
        _: &wl_output::WlOutput,
        _: wl_output::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        reader.told();
    }
}

impl Dispatch<zxdg_output_v1::ZxdgOutputV1, usize> for Reader {
    fn event(
        reader: &mut Self,
        _: &zxdg_output_v1::ZxdgOutputV1,
        event: zxdg_output_v1::Event,
        index: &usize,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        reader.told();
        let Some(output) = reader.outputs.get_mut(*index) else {
            return;
        };
        match event {
            zxdg_output_v1::Event::LogicalPosition { x, y } => output.position = Some((x, y)),
            zxdg_output_v1::Event::LogicalSize { width, height } => {
                output.size = Some((width, height));
            }
            zxdg_output_v1::Event::Name { name } => output.name = Some(name),
            zxdg_output_v1::Event::Description { description } => {
                output.description = Some(description);
            }
            _ => {}
        }
    }
}

delegate_noop!(Reader: zxdg_output_manager_v1::ZxdgOutputManagerV1);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_output_needs_a_name_a_position_and_a_size() {
        let whole = Partial {
            name: Some("Meta-0".into()),
            description: None,
            position: Some((1280, 800)),
            size: Some((1280, 800)),
        };
        let output = whole.finish().unwrap();
        assert_eq!(output.id.name, "Meta-0");
        assert_eq!(output.id.description, "");
        assert_eq!((output.x, output.y, output.width), (1280, 800, 1280));
        let nameless = Partial {
            position: Some((0, 0)),
            size: Some((1, 1)),
            ..Partial::default()
        };
        assert!(nameless.finish().is_err());
    }

    /// What the compositor does before it answers the client's `n`th sync.
    type Script = fn(&mut Compositor, u32);

    /// Just enough of a compositor with two 1280×800 outputs side by side.
    struct Compositor {
        stream: UnixStream,
        /// The client's ids for the xdg-outputs, in the order of the outputs.
        xdg: Vec<u32>,
        wl: Vec<u32>,
    }

    enum Arg<'a> {
        Uint(u32),
        Int(i32),
        Str(&'a str),
    }

    impl Compositor {
        fn send(&mut self, object: u32, opcode: u32, args: &[Arg<'_>]) {
            use std::io::Write;
            let mut body = Vec::new();
            for arg in args {
                match arg {
                    Arg::Uint(value) => body.extend(value.to_ne_bytes()),
                    Arg::Int(value) => body.extend(value.to_ne_bytes()),
                    Arg::Str(text) => {
                        body.extend((text.len() as u32 + 1).to_ne_bytes());
                        body.extend(text.as_bytes());
                        body.push(0);
                        body.resize(body.len().next_multiple_of(4), 0);
                    }
                }
            }
            let mut message = object.to_ne_bytes().to_vec();
            message.extend((((body.len() as u32 + 8) << 16) | opcode).to_ne_bytes());
            message.extend(body);
            // The client may have hung up already.
            let _ = self.stream.write_all(&message);
        }

        fn place(&mut self, index: usize, x: i32) {
            self.send(self.xdg[index], 0, &[Arg::Int(x), Arg::Int(0)]);
            self.send(self.wl[index], 2, &[]);
        }

        fn serve(mut self, script: Script) {
            use std::io::Read;
            let (mut registry, mut manager, mut syncs) = (0, 0, 0);
            loop {
                let mut header = [0; 8];
                if self.stream.read_exact(&mut header).is_err() {
                    return;
                }
                let word = |at: usize, bytes: &[u8]| {
                    u32::from_ne_bytes(bytes[at..at + 4].try_into().unwrap())
                };
                let (object, sized) = (word(0, &header), word(4, &header));
                let mut body = vec![0; (sized >> 16) as usize - 8];
                if self.stream.read_exact(&mut body).is_err() {
                    return;
                }
                match (object, sized & 0xffff) {
                    // wl_display.sync
                    (1, 0) => {
                        syncs += 1;
                        script(&mut self, syncs);
                        self.send(word(0, &body), 0, &[Arg::Uint(0)]);
                        self.send(1, 1, &[Arg::Uint(word(0, &body))]);
                    }
                    // wl_display.get_registry
                    (1, 1) => {
                        registry = word(0, &body);
                        for (name, interface, version) in [
                            (1, "wl_output", 4),
                            (2, "wl_output", 4),
                            (3, "zxdg_output_manager_v1", 3),
                        ] {
                            let args = [Arg::Uint(name), Arg::Str(interface), Arg::Uint(version)];
                            self.send(registry, 0, &args);
                        }
                    }
                    // wl_registry.bind
                    (object, 0) if object == registry => {
                        let id = word(body.len() - 4, &body);
                        match word(0, &body) {
                            3 => manager = id,
                            _ => self.wl.push(id),
                        }
                    }
                    // zxdg_output_manager_v1.get_xdg_output
                    (object, 1) if object == manager => {
                        let (id, index) = (word(0, &body), self.xdg.len());
                        self.xdg.push(id);
                        let name = format!("Meta-{index}");
                        self.send(id, 0, &[Arg::Int(1280 * index as i32), Arg::Int(0)]);
                        self.send(id, 1, &[Arg::Int(1280), Arg::Int(800)]);
                        self.send(id, 3, &[Arg::Str(&name)]);
                        self.send(id, 4, &[Arg::Str("MetaVendor")]);
                    }
                    _ => {}
                }
            }
        }
    }

    /// Watches the outputs of a compositor that runs `script`.
    fn watched(script: Script) -> Result<Vec<Output>, Unsteady> {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("wayland-0");
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let compositor = Compositor {
                stream,
                xdg: Vec::new(),
                wl: Vec::new(),
            };
            compositor.serve(script);
        });
        let watch = Watch::start(&socket, Duration::from_secs(2))?;
        assert_eq!(watch.outputs.len(), 2);
        assert_eq!(
            (watch.outputs[1].id.name.as_str(), watch.outputs[1].x),
            ("Meta-1", 1280)
        );
        watch.finish(Duration::from_secs(2))
    }

    #[test]
    fn outputs_that_held_still_are_trusted() {
        let outputs = watched(|_, _| {}).unwrap();
        assert_eq!(outputs[0].id.description, "MetaVendor");
        assert_eq!(
            (outputs[0].x, outputs[0].width, outputs[0].height),
            (0, 1280, 800)
        );
    }

    #[test]
    fn outputs_that_moved_meanwhile_are_not_trusted_even_when_they_moved_back() {
        let changed = Err(Unsteady::Moved);
        // The client's third sync is the one that ends the watch.
        let swapped_and_back: Script = |compositor, sync| {
            if sync == 3 {
                compositor.place(0, 1280);
                compositor.place(1, 0);
                compositor.place(0, 0);
                compositor.place(1, 1280);
            }
        };
        assert_eq!(watched(swapped_and_back), changed);
        let unplugged: Script = |compositor, sync| {
            if sync == 3 {
                compositor.send(2, 1, &[Arg::Uint(2)]);
            }
        };
        assert_eq!(watched(unplugged), changed);
        let plugged: Script = |compositor, sync| {
            if sync == 3 {
                let args = [Arg::Uint(9), Arg::Str("wl_output"), Arg::Uint(4)];
                compositor.send(2, 0, &args);
            }
        };
        assert_eq!(watched(plugged), changed);
    }

    #[test]
    fn a_silent_compositor_is_given_up_on() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("wayland-0");
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let started = std::time::Instant::now();
        assert!(read(&socket, Duration::from_millis(300)).is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(listener);
    }

    #[test]
    fn a_missing_compositor_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read(&dir.path().join("wayland-9"), Duration::from_secs(1)).is_err());
    }
}
