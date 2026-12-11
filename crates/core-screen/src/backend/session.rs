//! Finding the desktop session to reach. A core started from the desktop
//! inherits `WAYLAND_DISPLAY`/`DISPLAY`/`DBUS_SESSION_BUS_ADDRESS`; one
//! started as a system or headless service has none, so it looks for the
//! user's session in their runtime directory and `/tmp/.X11-unix`.
//! Nothing here sets environment variables: backends connect to what this
//! found, explicitly.

use std::collections::HashMap;
use std::ffi::OsString;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GraphicalSession {
    /// The Wayland compositor's socket.
    pub wayland: Option<PathBuf>,
    pub x11: Option<X11Display>,
    /// The session bus address, e.g. `unix:path=/run/user/1000/bus`.
    pub dbus: Option<String>,
    pub runtime_dir: Option<PathBuf>,
    /// Found by searching rather than inherited from the environment.
    pub discovered: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct X11Display {
    /// As in `DISPLAY`: `:0`, `localhost:10.0`.
    pub display: String,
    pub xauthority: Option<PathBuf>,
}

const VARS: [&str; 6] = [
    "WAYLAND_DISPLAY",
    "DISPLAY",
    "XAUTHORITY",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "HOME",
];

/// Where discovery looks; tests point it at temporary directories.
struct Places {
    vars: HashMap<&'static str, OsString>,
    uid: Option<u32>,
    run_user: PathBuf,
    x11_sockets: PathBuf,
    passwd: PathBuf,
    hostname: Option<String>,
}

impl GraphicalSession {
    pub fn discover() -> Self {
        let places = Places {
            vars: VARS
                .iter()
                .filter_map(|&name| std::env::var_os(name).map(|value| (name, value)))
                .collect(),
            uid: std::fs::metadata("/proc/self").ok().map(|meta| meta.uid()),
            run_user: PathBuf::from("/run/user"),
            x11_sockets: PathBuf::from("/tmp/.X11-unix"),
            passwd: PathBuf::from("/etc/passwd"),
            hostname: std::fs::read_to_string("/proc/sys/kernel/hostname")
                .ok()
                .map(|name| name.trim().to_owned()),
        };
        let session = Self::discover_in(&places);
        tracing::debug!(?session, "graphical session");
        session
    }

    fn discover_in(places: &Places) -> Self {
        let var = |name: &str| places.vars.get(name).filter(|value| !value.is_empty());
        let runtime_dir = var("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .or_else(|| places.uid.map(|uid| places.run_user.join(uid.to_string())))
            .filter(|dir| dir.is_dir());
        let dbus = var("DBUS_SESSION_BUS_ADDRESS")
            .map(|address| address.to_string_lossy().into_owned())
            .or_else(|| {
                let bus = runtime_dir.as_ref()?.join("bus");
                is_socket(&bus).then(|| format!("unix:path={}", bus.display()))
            });
        let home = var("HOME").map(PathBuf::from).or_else(|| {
            places
                .uid
                .and_then(|uid| home_from_passwd(&places.passwd, uid))
        });
        let xauthority = || {
            var("XAUTHORITY")
                .map(PathBuf::from)
                .or_else(|| find_xauthority(home.as_deref(), runtime_dir.as_deref()))
        };

        let wayland_var = var("WAYLAND_DISPLAY");
        let display_var = var("DISPLAY");
        if wayland_var.is_some() || display_var.is_some() {
            let wayland = wayland_var.and_then(|name| {
                let path = PathBuf::from(name);
                if path.is_absolute() {
                    Some(path)
                } else {
                    runtime_dir.as_ref().map(|dir| dir.join(path))
                }
            });
            let x11 = display_var.map(|display| X11Display {
                display: display.to_string_lossy().into_owned(),
                xauthority: xauthority(),
            });
            return Self {
                wayland,
                x11,
                dbus,
                runtime_dir,
                discovered: false,
            };
        }

        let wayland = runtime_dir.as_deref().and_then(find_wayland_socket);
        let xauthority = xauthority();
        let cookies = xauthority
            .as_deref()
            .map(|path| local_cookie_displays(path, places.hostname.as_deref()))
            .unwrap_or_default();
        let x11 = find_x11_display(&places.x11_sockets, &cookies).map(|display| X11Display {
            display,
            xauthority,
        });
        Self {
            discovered: wayland.is_some() || x11.is_some(),
            wayland,
            x11,
            dbus,
            runtime_dir,
        }
    }
}

fn is_socket(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.file_type().is_socket())
}

/// Whether something listens on the socket at `path`. The probe never
/// blocks: a listener whose backlog is full refuses it at once instead of
/// holding selection (and every screen request) up.
fn accepts(path: &Path) -> bool {
    use rustix::net::{AddressFamily, SocketAddrUnix, SocketFlags, SocketType};
    let Ok(address) = SocketAddrUnix::new(path) else {
        return false;
    };
    let Ok(socket) = rustix::net::socket_with(
        AddressFamily::UNIX,
        SocketType::STREAM,
        SocketFlags::NONBLOCK | SocketFlags::CLOEXEC,
        None,
    ) else {
        return false;
    };
    rustix::net::connect(&socket, &address).is_ok()
}

/// Entries of `dir` named `<prefix><n>…`, lowest `n` first.
fn numbered(dir: &Path, prefix: &str) -> Vec<(u32, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let rest = name.strip_prefix(prefix)?;
            if rest.ends_with(".lock") {
                return None;
            }
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            Some((digits.parse().unwrap_or(u32::MAX), entry.path()))
        })
        .collect();
    found.sort();
    found
}

fn find_wayland_socket(runtime_dir: &Path) -> Option<PathBuf> {
    numbered(runtime_dir, "wayland-")
        .into_iter()
        .map(|(_, path)| path)
        .find(|path| is_socket(path) && accepts(path))
}

/// The first display that accepts a connection, those the user's
/// Xauthority holds a local cookie for first, then by number: a greeter's
/// `:0` takes the connection and only refuses at authentication, after the
/// user's `:1` would have gone untried.
fn find_x11_display(sockets: &Path, cookies: &[String]) -> Option<String> {
    let mut candidates: Vec<(u32, PathBuf)> = numbered(sockets, "X")
        .into_iter()
        .filter(|(number, _)| *number != u32::MAX)
        .collect();
    candidates.sort_by_key(|(number, _)| !cookies.contains(&number.to_string()));
    candidates
        .into_iter()
        .find(|(_, path)| is_socket(path) && accepts(path))
        .map(|(number, _)| format!(":{number}"))
}

pub const FAMILY_LOCAL: u16 = 256;
pub const FAMILY_WILD: u16 = 65535;

/// One record of an Xauthority file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XauthEntry {
    pub family: u16,
    pub address: Vec<u8>,
    /// The display number in ASCII; empty matches every display.
    pub number: Vec<u8>,
    pub name: Vec<u8>,
    pub data: Vec<u8>,
}

/// The records of an Xauthority file, up to the first damaged one. Each is
/// a big-endian `u16` family, then address, display number, auth name and
/// auth data, each a big-endian `u16` length and its bytes.
pub fn read_xauthority(path: &Path) -> Vec<XauthEntry> {
    let Ok(bytes) = std::fs::read(path) else {
        return Vec::new();
    };
    let field = |at: &mut usize| -> Option<Vec<u8>> {
        let length = usize::from(u16::from_be_bytes(
            bytes.get(*at..*at + 2)?.try_into().ok()?,
        ));
        let value = bytes.get(*at + 2..*at + 2 + length)?.to_vec();
        *at += 2 + length;
        Some(value)
    };
    let mut entries = Vec::new();
    let mut at = 0;
    while let Some(family) = bytes.get(at..at + 2) {
        let family = u16::from_be_bytes([family[0], family[1]]);
        at += 2;
        let (Some(address), Some(number), Some(name), Some(data)) = (
            field(&mut at),
            field(&mut at),
            field(&mut at),
            field(&mut at),
        ) else {
            break;
        };
        entries.push(XauthEntry {
            family,
            address,
            number,
            name,
            data,
        });
    }
    entries
}

/// The display numbers an Xauthority file holds a cookie for that a local
/// connection would use: records for this host (`FamilyLocal`) or any
/// (`FamilyWild`).
fn local_cookie_displays(path: &Path, hostname: Option<&str>) -> Vec<String> {
    read_xauthority(path)
        .into_iter()
        .filter(|entry| {
            entry.family == FAMILY_WILD
                || (entry.family == FAMILY_LOCAL
                    && hostname.is_some_and(|host| host.as_bytes() == entry.address))
        })
        .map(|entry| String::from_utf8_lossy(&entry.number).into_owned())
        .collect()
}

/// `~/.Xauthority`, then what GNOME (Xwayland), SDDM and GDM leave in the
/// runtime directory.
fn find_xauthority(home: Option<&Path>, runtime_dir: Option<&Path>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = home
        .map(|home| home.join(".Xauthority"))
        .into_iter()
        .collect();
    if let Some(dir) = runtime_dir {
        if let Ok(entries) = std::fs::read_dir(dir) {
            let mut named: Vec<_> = entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| {
                            name.starts_with(".mutter-Xwaylandauth.") || name.starts_with("xauth_")
                        })
                })
                .collect();
            named.sort();
            candidates.extend(named);
        }
        candidates.push(dir.join("gdm").join("Xauthority"));
    }
    candidates.into_iter().find(|path| path.is_file())
}

fn home_from_passwd(passwd: &Path, uid: u32) -> Option<PathBuf> {
    let text = std::fs::read_to_string(passwd).ok()?;
    text.lines().find_map(|line| {
        let fields: Vec<&str> = line.split(':').collect();
        (fields.len() >= 6 && fields[2].parse() == Ok(uid)).then(|| PathBuf::from(fields[5]))
    })
}

#[cfg(test)]
mod tests {
    use std::os::unix::net::UnixListener;

    use super::*;

    struct Fixture {
        root: tempfile::TempDir,
        listeners: Vec<UnixListener>,
    }

    impl Fixture {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            for dir in ["run/1000", "x11", "home"] {
                std::fs::create_dir_all(root.path().join(dir)).unwrap();
            }
            std::fs::write(
                root.path().join("passwd"),
                "root:x:0:0::/root:/bin/sh\nme:x:1000:1000::/home/me:/bin/zsh\n",
            )
            .unwrap();
            Self {
                root,
                listeners: Vec::new(),
            }
        }

        fn path(&self, relative: &str) -> PathBuf {
            self.root.path().join(relative)
        }

        fn listen(&mut self, relative: &str) {
            self.listeners
                .push(UnixListener::bind(self.path(relative)).unwrap());
        }

        fn places(&self, vars: &[(&'static str, &str)]) -> Places {
            Places {
                vars: vars
                    .iter()
                    .map(|&(name, value)| (name, OsString::from(value)))
                    .collect(),
                uid: Some(1000),
                run_user: self.path("run"),
                x11_sockets: self.path("x11"),
                passwd: self.path("passwd"),
                hostname: Some("host".into()),
            }
        }
    }

    #[test]
    fn an_inherited_session_is_used_as_is() {
        let fixture = Fixture::new();
        let runtime = fixture.path("run/1000");
        let session = GraphicalSession::discover_in(&fixture.places(&[
            ("WAYLAND_DISPLAY", "wayland-1"),
            ("DISPLAY", ":0"),
            ("XAUTHORITY", "/tmp/xauth"),
            ("XDG_RUNTIME_DIR", runtime.to_str().unwrap()),
            ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/x/bus"),
        ]));
        assert_eq!(session.wayland, Some(runtime.join("wayland-1")));
        assert_eq!(
            session.x11,
            Some(X11Display {
                display: ":0".into(),
                xauthority: Some(PathBuf::from("/tmp/xauth")),
            })
        );
        assert_eq!(session.dbus.as_deref(), Some("unix:path=/x/bus"));
        assert!(!session.discovered);

        let absolute =
            GraphicalSession::discover_in(&fixture.places(&[("WAYLAND_DISPLAY", "/sock/w")]));
        assert_eq!(absolute.wayland, Some(PathBuf::from("/sock/w")));
        assert_eq!(absolute.x11, None);
    }

    #[test]
    fn a_service_finds_the_users_wayland_session() {
        let mut fixture = Fixture::new();
        fixture.listen("run/1000/wayland-1");
        fixture.listen("run/1000/bus");
        std::fs::write(fixture.path("run/1000/wayland-1.lock"), "").unwrap();
        // A stale socket nobody listens on is skipped.
        drop(UnixListener::bind(fixture.path("run/1000/wayland-0")).unwrap());
        let session = GraphicalSession::discover_in(&fixture.places(&[]));
        assert_eq!(session.wayland, Some(fixture.path("run/1000/wayland-1")));
        assert_eq!(
            session.dbus,
            Some(format!(
                "unix:path={}",
                fixture.path("run/1000/bus").display()
            ))
        );
        assert_eq!(session.runtime_dir, Some(fixture.path("run/1000")));
        assert!(session.discovered);
    }

    #[test]
    fn a_service_finds_an_x11_display_and_its_cookie() {
        let mut fixture = Fixture::new();
        fixture.listen("x11/X1");
        std::fs::write(fixture.path("run/1000/xauth_abc"), "cookie").unwrap();
        let session = GraphicalSession::discover_in(&fixture.places(&[]));
        assert_eq!(session.wayland, None);
        assert_eq!(
            session.x11,
            Some(X11Display {
                display: ":1".into(),
                xauthority: Some(fixture.path("run/1000/xauth_abc")),
            })
        );

        std::fs::write(fixture.path("home/.Xauthority"), "cookie").unwrap();
        let home = fixture.path("home");
        let session =
            GraphicalSession::discover_in(&fixture.places(&[("HOME", home.to_str().unwrap())]));
        assert_eq!(
            session.x11.unwrap().xauthority,
            Some(fixture.path("home/.Xauthority"))
        );
    }

    fn xauth_record(family: u16, address: &str, number: &str) -> Vec<u8> {
        let mut record = family.to_be_bytes().to_vec();
        for field in [
            address.as_bytes(),
            number.as_bytes(),
            b"MIT-MAGIC-COOKIE-1",
            &[7; 16],
        ] {
            record.extend_from_slice(&(field.len() as u16).to_be_bytes());
            record.extend_from_slice(field);
        }
        record
    }

    #[test]
    fn the_display_with_the_users_local_cookie_wins_over_a_lower_one() {
        let mut fixture = Fixture::new();
        fixture.listen("x11/X0");
        fixture.listen("x11/X1");
        // A remote :0 and another host's :0 do not count; this host's :1 does.
        let mut cookies = xauth_record(0, "\x0a\0\0\x01", "0");
        cookies.extend(xauth_record(FAMILY_LOCAL, "otherhost", "0"));
        cookies.extend(xauth_record(FAMILY_LOCAL, "host", "1"));
        cookies.extend(xauth_record(FAMILY_WILD, "", "7"));
        let file = fixture.path("home/.Xauthority");
        std::fs::write(&file, &cookies).unwrap();
        assert_eq!(local_cookie_displays(&file, Some("host")), ["1", "7"]);
        let home = fixture.path("home");
        let session =
            GraphicalSession::discover_in(&fixture.places(&[("HOME", home.to_str().unwrap())]));
        assert_eq!(session.x11.unwrap().display, ":1");

        // A truncated file yields the records before the damage.
        std::fs::write(&file, &cookies[..cookies.len() - 3]).unwrap();
        assert_eq!(local_cookie_displays(&file, Some("host")), ["1"]);
    }

    #[test]
    fn a_listener_with_a_full_backlog_is_refused_at_once() {
        use rustix::net::{AddressFamily, SocketAddrUnix, SocketFlags, SocketType};
        let fixture = Fixture::new();
        let path = fixture.path("run/1000/wayland-9");
        let listener = rustix::net::socket_with(
            AddressFamily::UNIX,
            SocketType::STREAM,
            SocketFlags::CLOEXEC,
            None,
        )
        .unwrap();
        rustix::net::bind(&listener, &SocketAddrUnix::new(&path).unwrap()).unwrap();
        rustix::net::listen(&listener, 0).unwrap();
        let started = std::time::Instant::now();
        let answers: Vec<bool> = (0..50).map(|_| accepts(&path)).collect();
        assert!(answers[0], "an open listener accepts the first probe");
        assert!(!answers[49], "a full backlog refuses");
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        assert!(!accepts(&fixture.path("run/1000/nothing-here")));
    }

    #[test]
    fn nothing_found_means_no_session() {
        let fixture = Fixture::new();
        let session = GraphicalSession::discover_in(&fixture.places(&[]));
        assert_eq!(session.wayland, None);
        assert_eq!(session.x11, None);
        assert_eq!(session.dbus, None);
        assert!(!session.discovered);
    }

    #[test]
    fn home_comes_from_passwd_when_unset() {
        let fixture = Fixture::new();
        assert_eq!(
            home_from_passwd(&fixture.path("passwd"), 1000),
            Some(PathBuf::from("/home/me"))
        );
        assert_eq!(home_from_passwd(&fixture.path("passwd"), 7), None);
    }
}
