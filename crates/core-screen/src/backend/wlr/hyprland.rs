//! Hyprland can hold screen copy behind a prompt
//! (`ecosystem:enforce_permissions`): while the person has not answered,
//! frames never arrive, and a denial yields a placeholder picture. Its IPC
//! socket says whether the setting is on, so a capture that waits can name
//! the reason instead of timing out. Read-only: one `getoption` request.

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const IPC_TIMEOUT: Duration = Duration::from_millis(200);

/// The instance directory (`$XDG_RUNTIME_DIR/hypr/<signature>`) of the
/// Hyprland serving `wayland_socket`: its `hyprland.lock` names the socket on
/// its second line.
pub(super) fn instance_dir(runtime_dir: &Path, wayland_socket: &Path) -> Option<PathBuf> {
    let socket_name = wayland_socket.file_name()?.to_str()?;
    std::fs::read_dir(runtime_dir.join("hypr"))
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .find(|dir| {
            std::fs::read_to_string(dir.join("hyprland.lock"))
                .is_ok_and(|lock| lock.lines().nth(1).map(str::trim) == Some(socket_name))
        })
}

/// Whether `ecosystem:enforce_permissions` is on, when the IPC answers
/// within `within`. The question runs on its own thread, so not even a
/// connect to a stuck socket holds the caller longer, and only one runs at
/// a time, so a stuck one is never joined by more.
pub(super) fn enforces_permissions(instance: &Path, within: Duration) -> Option<bool> {
    if ASKING.swap(true, Ordering::SeqCst) {
        return None;
    }
    let (answer, answered) = std::sync::mpsc::channel();
    let socket = instance.join(".socket.sock");
    let spawned = std::thread::Builder::new()
        .name("screen-hyprland".into())
        .spawn(move || {
            let _ = answer.send(ask(&socket));
            ASKING.store(false, Ordering::SeqCst);
        });
    if spawned.is_err() {
        ASKING.store(false, Ordering::SeqCst);
        return None;
    }
    answered.recv_timeout(within).ok().flatten()
}

static ASKING: AtomicBool = AtomicBool::new(false);

fn ask(socket: &Path) -> Option<bool> {
    let mut stream = UnixStream::connect(socket).ok()?;
    stream.set_read_timeout(Some(IPC_TIMEOUT)).ok()?;
    stream.set_write_timeout(Some(IPC_TIMEOUT)).ok()?;
    stream
        .write_all(b"j/getoption ecosystem:enforce_permissions")
        .ok()?;
    let mut answer = String::new();
    stream.take(64 * 1024).read_to_string(&mut answer).ok()?;
    parse_option(&answer)
}

fn parse_option(answer: &str) -> Option<bool> {
    let value: serde_json::Value = serde_json::from_str(answer).ok()?;
    Some(value.get("int")?.as_i64()? != 0)
}

/// What a person reads when Hyprland holds frames back.
pub(super) fn waiting_reason() -> String {
    let executable = std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|_| "cogpit-core".into());
    let pattern = executable.replace('.', "\\.");
    format!(
        "Hyprland is asking whether Cogpit may record the screen (ecosystem:enforce_permissions is on). \
         Answer the prompt on that screen, or allow it in hyprland.conf with \
         `permission = {pattern}, screencopy, allow`"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_instance_serving_our_socket_is_found() {
        let runtime = tempfile::tempdir().unwrap();
        for (signature, socket) in [("aaa", "wayland-0"), ("bbb", "wayland-1")] {
            let dir = runtime.path().join("hypr").join(signature);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("hyprland.lock"), format!("1234\n{socket}\n")).unwrap();
        }
        let socket = runtime.path().join("wayland-1");
        assert_eq!(
            instance_dir(runtime.path(), &socket),
            Some(runtime.path().join("hypr/bbb"))
        );
        assert_eq!(
            instance_dir(runtime.path(), &runtime.path().join("wayland-9")),
            None
        );
        assert_eq!(instance_dir(Path::new("/nonexistent"), &socket), None);
    }

    #[test]
    fn the_option_answer_is_read() {
        assert_eq!(
            parse_option(r#"{"option":"ecosystem:enforce_permissions","int":1,"set":true}"#),
            Some(true)
        );
        assert_eq!(parse_option(r#"{"int":0,"set":false}"#), Some(false));
        assert_eq!(parse_option("no such option"), None);
    }

    /// One test: the one-question-at-a-time flag is process-wide.
    #[test]
    fn the_answer_comes_over_the_ipc_socket_one_question_at_a_time() {
        let instance = tempfile::tempdir().unwrap();
        let listener =
            std::os::unix::net::UnixListener::bind(instance.path().join(".socket.sock")).unwrap();

        // A Hyprland that never answers: the caller gives up at its limit,
        // and a second question meanwhile does not open another connection.
        assert_eq!(
            enforces_permissions(instance.path(), Duration::from_millis(20)),
            None
        );
        assert_eq!(
            enforces_permissions(instance.path(), Duration::from_millis(20)),
            None
        );
        let (_silent, _) = listener.accept().unwrap();
        listener.set_nonblocking(true).unwrap();
        assert!(listener.accept().is_err(), "a second question connected");
        listener.set_nonblocking(false).unwrap();
        // The stuck question ends at its socket timeout.
        std::thread::sleep(IPC_TIMEOUT * 2);

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 64];
            let read = stream.read(&mut request).unwrap();
            assert!(String::from_utf8_lossy(&request[..read]).starts_with("j/getoption "));
            stream.write_all(br#"{"int": 1}"#).unwrap();
        });
        assert_eq!(
            enforces_permissions(instance.path(), Duration::from_secs(5)),
            Some(true)
        );
        server.join().unwrap();
        assert!(waiting_reason().contains(", screencopy, allow"));
    }
}
