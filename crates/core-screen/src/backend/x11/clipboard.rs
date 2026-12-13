//! The CLIPBOARD selection as plain text. Reading converts it to
//! `UTF8_STRING` (or `STRING`) on a short-lived connection. Setting starts a
//! thread with its own connection that owns the selection and answers
//! requests for it until another program takes it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rustix::event::{PollFd, PollFlags, Timespec};
use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::Event;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ConnectionExt as _, CreateWindowAux, EventMask, PropMode, Property,
    SELECTION_NOTIFY_EVENT, SelectionNotifyEvent, SelectionRequestEvent, Window, WindowClass,
};
use x11rb::wrapper::ConnectionExt as _;

use super::super::session::X11Display;
use super::connect::XConnection;
use super::{connect, lock, lost, refused};
use crate::error::ScreenError;

const ANSWER_WAIT: Duration = Duration::from_secs(2);
const TRANSFER_WAIT: Duration = Duration::from_secs(5);
const OWNER_POLL: Duration = Duration::from_millis(100);
/// The most a read takes from another program's clipboard.
const MAX_READ: usize = 16 << 20;
/// How long a whole read may take: connecting, both conversions and a transfer.
const READ_BUDGET: Duration = Duration::from_secs(10);

struct Atoms {
    clipboard: Atom,
    utf8: Atom,
    targets: Atom,
    text: Atom,
    incr: Atom,
    property: Atom,
}

impl Atoms {
    fn intern(connection: &XConnection) -> Result<Self, ScreenError> {
        let names: [&[u8]; 6] = [
            b"CLIPBOARD",
            b"UTF8_STRING",
            b"TARGETS",
            b"TEXT",
            b"INCR",
            b"COGPIT_CLIPBOARD",
        ];
        let cookies = names
            .iter()
            .map(|name| connection.intern_atom(false, name).map_err(lost))
            .collect::<Result<Vec<_>, _>>()?;
        let mut atoms = cookies
            .into_iter()
            .map(|cookie| cookie.reply().map(|reply| reply.atom).map_err(lost))
            .collect::<Result<Vec<_>, _>>()?
            .into_iter();
        let mut next = || atoms.next().unwrap_or(x11rb::NONE);
        Ok(Self {
            clipboard: next(),
            utf8: next(),
            targets: next(),
            text: next(),
            incr: next(),
            property: next(),
        })
    }
}

fn window(connection: &XConnection, screen: usize) -> Result<Window, ScreenError> {
    let root = connection.setup().roots[screen].root;
    let window = connection.generate_id().map_err(lost)?;
    connection
        .create_window(
            x11rb::COPY_DEPTH_FROM_PARENT,
            window,
            root,
            0,
            0,
            1,
            1,
            0,
            WindowClass::INPUT_ONLY,
            x11rb::COPY_FROM_PARENT,
            &CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE),
        )
        .map_err(lost)?;
    Ok(window)
}

/// Latin-1 text as Rust text.
fn from_latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|&byte| char::from(byte)).collect()
}

/// Text as Latin-1 for the `STRING` target; what it cannot hold becomes `?`.
fn to_latin1(text: &str) -> Vec<u8> {
    text.chars()
        .map(|character| u8::try_from(u32::from(character)).unwrap_or(b'?'))
        .collect()
}

/// Waits for an event `matches` accepts, up to `wait`.
fn wait_for(
    connection: &XConnection,
    wait: Duration,
    matches: impl Fn(&Event) -> bool,
) -> Result<Option<Event>, ScreenError> {
    let deadline = Instant::now() + wait;
    loop {
        if Instant::now() >= deadline {
            return Ok(None);
        }
        match connection.poll_for_event().map_err(lost)? {
            Some(event) if matches(&event) => return Ok(Some(event)),
            Some(_) => {}
            None => std::thread::sleep(
                Duration::from_millis(5).min(deadline.saturating_duration_since(Instant::now())),
            ),
        }
    }
}

/// What the clipboard holds, as text.
pub(super) fn read(target: &X11Display) -> Result<Option<String>, ScreenError> {
    connect::within(READ_BUDGET, || read_now(target))
}

fn read_now(target: &X11Display) -> Result<Option<String>, ScreenError> {
    let (connection, screen) = connect::connect(target).map_err(ScreenError::Unavailable)?;
    let atoms = Atoms::intern(&connection)?;
    let owner = connection
        .get_selection_owner(atoms.clipboard)
        .map_err(lost)?
        .reply()
        .map_err(refused)?
        .owner;
    if owner == x11rb::NONE {
        return Ok(None);
    }
    let window = window(&connection, screen)?;
    for kind in [atoms.utf8, AtomEnum::STRING.into()] {
        connection
            .convert_selection(
                window,
                atoms.clipboard,
                kind,
                atoms.property,
                x11rb::CURRENT_TIME,
            )
            .map_err(lost)?;
        connection.flush().map_err(lost)?;
        let answer = wait_for(
            &connection,
            ANSWER_WAIT,
            |event| matches!(event, Event::SelectionNotify(notify) if notify.requestor == window),
        )?;
        let Some(Event::SelectionNotify(notify)) = answer else {
            return Err(ScreenError::Other(
                "The program that holds the clipboard did not answer".into(),
            ));
        };
        if notify.property == x11rb::NONE {
            continue;
        }
        let bytes = read_property(&connection, window, &atoms)?;
        return Ok(Some(if kind == atoms.utf8 {
            String::from_utf8_lossy(&bytes).into_owned()
        } else {
            from_latin1(&bytes)
        }));
    }
    Ok(None)
}

fn too_large() -> ScreenError {
    ScreenError::Other(format!(
        "The clipboard holds more than the {} MiB Cogpit reads",
        MAX_READ >> 20
    ))
}

/// Reads and deletes the transfer property, following an `INCR` transfer,
/// up to [`MAX_READ`] bytes in [`TRANSFER_WAIT`].
fn read_property(
    connection: &XConnection,
    window: Window,
    atoms: &Atoms,
) -> Result<Vec<u8>, ScreenError> {
    let get = || {
        let reply = connection
            .get_property(
                true,
                window,
                atoms.property,
                AtomEnum::ANY,
                0,
                (MAX_READ / 4 + 1) as u32,
            )
            .map_err(lost)?
            .reply()
            .map_err(refused)?;
        if reply.bytes_after > 0 || reply.value.len() > MAX_READ {
            return Err(too_large());
        }
        Ok(reply)
    };
    let first = get()?;
    if first.type_ != atoms.incr {
        return Ok(first.value);
    }
    // Every wait of the transfer, chunk requests included, ends with it.
    connect::within(TRANSFER_WAIT, || {
        let mut bytes = Vec::new();
        let deadline = Instant::now() + TRANSFER_WAIT;
        loop {
            let arrived = wait_for(
                connection,
                deadline.saturating_duration_since(Instant::now()),
                |event| {
                    matches!(event, Event::PropertyNotify(notify)
                        if notify.window == window && notify.atom == atoms.property && notify.state == Property::NEW_VALUE)
                },
            )?;
            if arrived.is_none() || Instant::now() >= deadline {
                return Err(ScreenError::Other(
                    "The clipboard transfer stopped halfway".into(),
                ));
            }
            let chunk = get()?;
            if Instant::now() >= deadline {
                return Err(ScreenError::Other(
                    "The clipboard transfer stopped halfway".into(),
                ));
            }
            if chunk.value.is_empty() {
                return Ok(bytes);
            }
            if bytes.len() + chunk.value.len() > MAX_READ {
                return Err(too_large());
            }
            bytes.extend_from_slice(&chunk.value);
        }
    })
}

struct Owner {
    stop: Arc<AtomicBool>,
}

impl Drop for Owner {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// Where taking the selection stands, so a caller that stops waiting and an
/// owner that is about to take it agree on whether it did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Claim {
    Pending,
    Abandoned,
    Taken,
}

/// Whatever Cogpit last put on the clipboard. Each copy takes the selection
/// afresh, so a copy never lands in a selection another program has just
/// taken; the previous owner sees that and stops.
#[derive(Default)]
pub(super) struct Clipboard {
    owner: Mutex<Option<Owner>>,
}

impl Clipboard {
    pub fn set(&self, target: &X11Display, text: &str) -> Result<(), ScreenError> {
        let mut owner = lock(&self.owner);
        let stop = Arc::new(AtomicBool::new(false));
        let claim = Arc::new(Mutex::new(Claim::Pending));
        let (ready, answer) = mpsc::channel();
        {
            let (target, text) = (target.clone(), text.to_owned());
            let (stop, claim) = (stop.clone(), claim.clone());
            std::thread::Builder::new()
                .name("screen-clipboard".into())
                .spawn(move || {
                    if let Err(error) = serve(&target, &text, &stop, &claim, &ready) {
                        let _ = ready.send(Err(error));
                    }
                })
                .map_err(|error| {
                    ScreenError::Other(format!("could not start the clipboard owner: {error}"))
                })?;
        }
        let taken = Owner { stop };
        let outcome = match answer.recv_timeout(ANSWER_WAIT) {
            Ok(outcome) => outcome,
            Err(_) => {
                // The owner holds the claim while it takes the selection, so
                // this waits for an attempt already under way to finish.
                let mut claim = lock(&claim);
                if *claim == Claim::Taken {
                    Ok(())
                } else {
                    *claim = Claim::Abandoned;
                    Err(ScreenError::Other(
                        "Could not take the X clipboard in time".into(),
                    ))
                }
            }
        };
        if outcome.is_ok() {
            *owner = Some(taken);
        }
        outcome
    }
}

/// Takes CLIPBOARD on a new connection, unless the caller has given up
/// (`None`). The claim stays locked while it does.
fn take(
    target: &X11Display,
    text: &str,
    claim: &Mutex<Claim>,
) -> Result<Option<(XConnection, Atoms)>, ScreenError> {
    let (connection, screen) = connect::connect(target).map_err(ScreenError::Unavailable)?;
    if text.len() > room(&connection) {
        return Err(ScreenError::Other(
            "The text is too long for this X server's clipboard".into(),
        ));
    }
    let atoms = Atoms::intern(&connection)?;
    let window = window(&connection, screen)?;
    let mut claim = lock(claim);
    if *claim == Claim::Abandoned {
        return Ok(None);
    }
    connection
        .set_selection_owner(window, atoms.clipboard, x11rb::CURRENT_TIME)
        .map_err(lost)?;
    let owner = connection
        .get_selection_owner(atoms.clipboard)
        .map_err(lost)?
        .reply()
        .map_err(refused)?
        .owner;
    if owner != window {
        return Err(ScreenError::Other(
            "Another program kept the X clipboard".into(),
        ));
    }
    *claim = Claim::Taken;
    Ok(Some((connection, atoms)))
}

/// Owns CLIPBOARD on its own connection and answers for it until another
/// program takes it or `stop` is set.
fn serve(
    target: &X11Display,
    text: &str,
    stop: &AtomicBool,
    claim: &Mutex<Claim>,
    ready: &mpsc::Sender<Result<(), ScreenError>>,
) -> Result<(), ScreenError> {
    let Some((connection, atoms)) = connect::within(ANSWER_WAIT, || take(target, text, claim))?
    else {
        return Ok(());
    };
    let _ = ready.send(Ok(()));
    let timeout = Timespec::try_from(OWNER_POLL).unwrap_or_default();
    while !stop.load(Ordering::SeqCst) {
        while let Some(event) = connection.poll_for_event().map_err(lost)? {
            match event {
                Event::SelectionRequest(request) => answer(&connection, &atoms, text, &request)?,
                Event::SelectionClear(clear) if clear.selection == atoms.clipboard => return Ok(()),
                _ => {}
            }
        }
        let mut fds = [PollFd::new(connection.stream(), PollFlags::IN)];
        let _ = rustix::event::poll(&mut fds, Some(&timeout));
    }
    Ok(())
}

/// The most text one property change can carry on this connection.
fn room(connection: &XConnection) -> usize {
    connection.maximum_request_bytes().saturating_sub(64)
}

fn answer(
    connection: &XConnection,
    atoms: &Atoms,
    text: &str,
    request: &SelectionRequestEvent,
) -> Result<(), ScreenError> {
    let property = if request.property == x11rb::NONE {
        request.target
    } else {
        request.property
    };
    let string: Atom = AtomEnum::STRING.into();
    let room = room(connection);
    let (kind, bytes) = if request.target == atoms.utf8 || request.target == atoms.text {
        (atoms.utf8, text.as_bytes().to_vec())
    } else if request.target == string {
        (string, to_latin1(text))
    } else {
        (x11rb::NONE, Vec::new())
    };
    let given = if request.target == atoms.targets {
        let offered = [atoms.targets, atoms.utf8, atoms.text, string];
        connection
            .change_property32(
                PropMode::REPLACE,
                request.requestor,
                property,
                AtomEnum::ATOM,
                &offered,
            )
            .map_err(lost)?;
        property
    } else if kind != x11rb::NONE && bytes.len() <= room {
        connection
            .change_property8(PropMode::REPLACE, request.requestor, property, kind, &bytes)
            .map_err(lost)?;
        property
    } else {
        x11rb::NONE
    };
    let notify = SelectionNotifyEvent {
        response_type: SELECTION_NOTIFY_EVENT,
        sequence: 0,
        time: request.time,
        requestor: request.requestor,
        selection: request.selection,
        target: request.target,
        property: given,
    };
    connection
        .send_event(false, request.requestor, EventMask::NO_EVENT, notify)
        .map_err(lost)?;
    connection.flush().map_err(lost)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latin1_round_trips_what_it_can_hold() {
        assert_eq!(to_latin1("héllo ✓"), b"h\xe9llo ?".to_vec());
        assert_eq!(from_latin1(b"h\xe9llo"), "héllo");
    }
}
