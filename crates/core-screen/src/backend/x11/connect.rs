//! Connecting to the X server session discovery found, with the cookie from
//! its Xauthority file rather than the one `$XAUTHORITY` would name: a core
//! started outside the session has no such variable. Every wait on the
//! socket is bounded, so a server that stops answering fails the call.

use std::cell::Cell;
use std::io::{self, IoSlice};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::sync::{Mutex, MutexGuard, TryLockError, mpsc};
use std::time::{Duration, Instant};

use rustix::event::{PollFd, PollFlags, Timespec};
use rustix::net::{AddressFamily, SocketAddrUnix, SocketFlags, SocketType};
use x11rb::reexports::x11rb_protocol::parse_display::{ConnectAddress, parse_display};
use x11rb::reexports::x11rb_protocol::xauth::Family;
use x11rb::rust_connection::{DefaultStream, PollMode, RustConnection, Stream};
use x11rb::utils::RawFdContainer;

use super::super::session::{FAMILY_WILD, X11Display, XauthEntry, read_xauthority};

const MIT_MAGIC_COOKIE: &[u8] = b"MIT-MAGIC-COOKIE-1";
/// How long the server may leave a wait unanswered, outside any
/// [`within`], before the display counts as lost.
const SILENCE_LIMIT: Duration = Duration::from_secs(10);

pub(super) type XConnection = RustConnection<TimedStream>;

thread_local! {
    static DEADLINE: Cell<Option<Instant>> = const { Cell::new(None) };
}

/// Runs `operation` with every wait on an X socket it makes on this thread
/// failing once `budget` has passed.
pub(super) fn within<T>(budget: Duration, operation: impl FnOnce() -> T) -> T {
    struct Restore(Option<Instant>);
    impl Drop for Restore {
        fn drop(&mut self) {
            DEADLINE.set(self.0);
        }
    }
    let outer = DEADLINE.get();
    let deadline = Instant::now() + budget;
    DEADLINE.set(Some(outer.map_or(deadline, |outer| outer.min(deadline))));
    let _restore = Restore(outer);
    operation()
}

/// How long the current wait may take, or `None` once the deadline passed.
fn time_left() -> Option<Duration> {
    match DEADLINE.get() {
        None => Some(SILENCE_LIMIT),
        Some(deadline) => {
            let left = deadline.saturating_duration_since(Instant::now());
            (!left.is_zero()).then(|| left.min(SILENCE_LIMIT))
        }
    }
}

fn timed_out() -> io::Error {
    io::Error::new(
        io::ErrorKind::TimedOut,
        "the X server did not answer in time",
    )
}

/// The X socket, failing a wait that outlasts the thread's deadline (or
/// [`SILENCE_LIMIT`]) instead of blocking the caller.
#[derive(Debug)]
pub(super) struct TimedStream {
    inner: DefaultStream,
}

impl AsFd for TimedStream {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.inner.as_fd()
    }
}

impl Stream for TimedStream {
    fn poll(&self, mode: PollMode) -> io::Result<()> {
        let flags = match mode {
            PollMode::Readable => PollFlags::IN,
            PollMode::Writable => PollFlags::OUT,
            PollMode::ReadAndWritable => PollFlags::IN | PollFlags::OUT,
        };
        let mut fds = [PollFd::new(&self.inner, flags)];
        loop {
            // Past the deadline even a ready socket fails: what it holds may
            // be events while the awaited answer never comes.
            let left = time_left().ok_or_else(timed_out)?;
            let timeout = Timespec::try_from(left).unwrap_or_default();
            match rustix::event::poll(&mut fds, Some(&timeout)) {
                Ok(0) => return Err(timed_out()),
                Ok(_) => return Ok(()),
                Err(rustix::io::Errno::INTR) => {}
                Err(error) => return Err(error.into()),
            }
        }
    }

    // x11rb reads until the socket is drained; a server that keeps sending
    // must not keep an expired operation going.
    fn read(&self, buf: &mut [u8], fd_storage: &mut Vec<RawFdContainer>) -> io::Result<usize> {
        time_left().ok_or_else(timed_out)?;
        self.inner.read(buf, fd_storage)
    }

    fn write(&self, buf: &[u8], fds: &mut Vec<RawFdContainer>) -> io::Result<usize> {
        time_left().ok_or_else(timed_out)?;
        self.inner.write(buf, fds)
    }

    fn write_vectored(
        &self,
        bufs: &[IoSlice<'_>],
        fds: &mut Vec<RawFdContainer>,
    ) -> io::Result<usize> {
        time_left().ok_or_else(timed_out)?;
        self.inner.write_vectored(bufs, fds)
    }
}

/// Whether the server has closed `stream`, found without waiting.
pub(super) fn closed(stream: &TimedStream) -> bool {
    let mut fds = [PollFd::new(stream, PollFlags::IN | PollFlags::RDHUP)];
    let now = Timespec::default();
    rustix::event::poll(&mut fds, Some(&now)).is_ok()
        && fds[0]
            .revents()
            .intersects(PollFlags::HUP | PollFlags::ERR | PollFlags::RDHUP)
}

/// Locks `mutex`, waiting no longer than the time left.
pub(super) fn lock_within<T>(mutex: &Mutex<T>) -> io::Result<MutexGuard<'_, T>> {
    let deadline = Instant::now() + time_left().ok_or_else(timed_out)?;
    loop {
        match mutex.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(TryLockError::Poisoned(poisoned)) => return Ok(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(TryLockError::WouldBlock) => return Err(timed_out()),
        }
    }
}

/// Resolves `host`, giving up when `deadline` passes first.
fn resolve(host: &str, port: u16, deadline: Instant) -> io::Result<Vec<SocketAddr>> {
    let (answer, answered) = mpsc::channel();
    let host = host.to_owned();
    std::thread::Builder::new()
        .name("screen-x11-resolve".into())
        .spawn(move || {
            let resolved = (host.as_str(), port)
                .to_socket_addrs()
                .map(Iterator::collect);
            let _ = answer.send(resolved);
        })?;
    answered
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| timed_out())?
}

/// Opens the socket at `address` within the time left.
fn open_stream(address: &ConnectAddress<'_>) -> io::Result<(DefaultStream, (Family, Vec<u8>))> {
    let deadline = Instant::now() + time_left().ok_or_else(timed_out)?;
    match address {
        ConnectAddress::Hostname(host, port) => {
            let mut last_error = None;
            for address in resolve(host, *port, deadline)? {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                match TcpStream::connect_timeout(&address, left) {
                    Ok(stream) => return DefaultStream::from_tcp_stream(stream),
                    Err(error) => last_error = Some(error),
                }
            }
            Err(last_error.unwrap_or_else(timed_out))
        }
        ConnectAddress::Socket(path) => {
            let socket = rustix::net::socket_with(
                AddressFamily::UNIX,
                SocketType::STREAM,
                SocketFlags::NONBLOCK | SocketFlags::CLOEXEC,
                None,
            )?;
            let address = SocketAddrUnix::new(path.as_str())?;
            // A Unix socket connects at once, or says the server's queue is
            // full (EAGAIN) and is to be tried again.
            loop {
                match rustix::net::connect(&socket, &address) {
                    Ok(()) => break,
                    Err(rustix::io::Errno::AGAIN | rustix::io::Errno::INTR)
                        if Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    Err(rustix::io::Errno::AGAIN) => return Err(timed_out()),
                    Err(error) => return Err(error.into()),
                }
            }
            DefaultStream::from_unix_stream(UnixStream::from(socket))
        }
        _ => DefaultStream::connect(address),
    }
}

/// A connection and its screen number.
pub(super) fn connect(target: &X11Display) -> Result<(XConnection, usize), String> {
    let failed = |error: &dyn std::fmt::Display| {
        format!(
            "Cannot connect to the X display {}: {error}",
            target.display
        )
    };
    let parsed = parse_display(Some(&target.display)).map_err(|error| failed(&error))?;
    let entries = target
        .xauthority
        .as_deref()
        .map(read_xauthority)
        .unwrap_or_default();
    let mut last_error = None;
    for address in parsed.connect_instruction() {
        match open_stream(&address) {
            Ok((inner, (family, peer))) => {
                let (name, data) =
                    cookie(&entries, family, &peer, parsed.display).unwrap_or_default();
                let screen = usize::from(parsed.screen);
                return RustConnection::connect_to_stream_with_auth_info(
                    TimedStream { inner },
                    screen,
                    name,
                    data,
                )
                .map(|connection| (connection, screen))
                .map_err(|error| match &target.xauthority {
                    Some(path) => format!(
                        "{} (with the cookie from {})",
                        failed(&error),
                        path.display()
                    ),
                    None => failed(&error),
                });
            }
            Err(error) => last_error = Some(error),
        }
    }
    Err(failed(&last_error.map_or_else(
        || "no address to connect to".to_owned(),
        |error| error.to_string(),
    )))
}

/// The MIT-MAGIC-COOKIE-1 for a connection to `display` through `family`/`address`,
/// matched the way Xlib matches it.
fn cookie(
    entries: &[XauthEntry],
    family: Family,
    address: &[u8],
    display: u16,
) -> Option<(Vec<u8>, Vec<u8>)> {
    let number = display.to_string();
    entries
        .iter()
        .find(|entry| {
            let address_matches = family == Family::WILD
                || entry.family == FAMILY_WILD
                || (Family::from(entry.family) == family && entry.address == address);
            let number_matches = entry.number.is_empty() || entry.number == number.as_bytes();
            address_matches && number_matches && entry.name == MIT_MAGIC_COOKIE
        })
        .map(|entry| (entry.name.clone(), entry.data.clone()))
}

#[cfg(test)]
mod tests {
    use std::os::unix::net::UnixStream;
    use std::time::Instant;

    use super::*;

    fn silent_connection() -> (TimedStream, UnixStream) {
        let (ours, silent) = UnixStream::pair().unwrap();
        let (inner, _) = DefaultStream::from_unix_stream(ours).unwrap();
        (TimedStream { inner }, silent)
    }

    #[test]
    fn a_server_that_stops_answering_fails_at_the_deadline() {
        let (stream, _silent) = silent_connection();
        let started = Instant::now();
        let error = within(Duration::from_millis(100), || {
            RustConnection::connect_to_stream(stream, 0)
        })
        .unwrap_err();
        assert!(error.to_string().contains("did not answer"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_server_that_keeps_sending_cannot_be_read_past_the_deadline() {
        let (stream, mut chatty) = silent_connection();
        std::io::Write::write_all(&mut chatty, &[0; 64]).unwrap();
        within(Duration::from_millis(20), || {
            let mut buf = [0; 16];
            assert_eq!(stream.read(&mut buf, &mut Vec::new()).unwrap(), 16);
            std::thread::sleep(Duration::from_millis(30));
            let error = stream.read(&mut buf, &mut Vec::new()).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        });
    }

    #[test]
    fn a_connection_someone_else_holds_is_waited_for_until_the_deadline() {
        let shared = std::sync::Arc::new(Mutex::new(()));
        let held = shared.lock().unwrap();
        let other = std::sync::Arc::clone(&shared);
        let started = Instant::now();
        let waited = std::thread::spawn(move || {
            within(Duration::from_millis(50), || lock_within(&other).map(drop))
        })
        .join()
        .unwrap();
        assert_eq!(waited.unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(held);
        assert!(within(Duration::from_millis(50), || lock_within(&shared)).is_ok());
    }

    #[test]
    fn a_connection_the_server_closed_shows_without_waiting() {
        let (stream, server) = silent_connection();
        assert!(!closed(&stream));
        std::io::Write::write_all(&mut &server, &[0; 8]).unwrap();
        assert!(!closed(&stream), "unread events are not a close");
        drop(server);
        assert!(closed(&stream));
    }

    #[test]
    fn deadlines_nest_to_the_earliest_and_end_with_their_operation() {
        within(Duration::from_secs(60), || {
            within(Duration::from_millis(50), || {
                assert!(time_left().unwrap() <= Duration::from_millis(50));
            });
            assert!(time_left().unwrap() > Duration::from_secs(5));
        });
        assert_eq!(time_left(), Some(SILENCE_LIMIT));
    }

    #[test]
    fn a_server_that_sends_something_else_still_fails_at_the_deadline() {
        let (stream, mut chatty) = silent_connection();
        std::io::Write::write_all(&mut chatty, &[0; 64]).unwrap();
        within(Duration::from_millis(20), || {
            assert!(stream.poll(PollMode::Readable).is_ok());
            std::thread::sleep(Duration::from_millis(30));
            let error = stream.poll(PollMode::Readable).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        });
    }

    #[test]
    fn a_socket_nobody_listens_on_fails_at_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("X9").to_string_lossy().into_owned();
        assert!(open_stream(&ConnectAddress::Socket(path)).is_err());
    }

    fn entry(family: u16, address: &str, number: &str, name: &[u8], data: u8) -> XauthEntry {
        XauthEntry {
            family,
            address: address.into(),
            number: number.into(),
            name: name.to_vec(),
            data: vec![data; 16],
        }
    }

    #[test]
    fn the_cookie_matches_family_address_and_display() {
        let entries = [
            entry(0, "\x0a\0\0\x01", "1", MIT_MAGIC_COOKIE, 1),
            entry(256, "other", "1", MIT_MAGIC_COOKIE, 2),
            entry(256, "host", "1", b"XDM-AUTHORIZATION-1", 3),
            entry(256, "host", "1", MIT_MAGIC_COOKIE, 4),
            entry(65535, "", "", MIT_MAGIC_COOKIE, 5),
        ];
        let local = Family::LOCAL;
        assert_eq!(cookie(&entries, local, b"host", 1).unwrap().1, vec![4; 16]);
        // Display 2 has no record of its own; the wildcard one serves it.
        assert_eq!(cookie(&entries, local, b"host", 2).unwrap().1, vec![5; 16]);
        assert_eq!(cookie(&entries[..4], local, b"host", 2), None);
    }
}
