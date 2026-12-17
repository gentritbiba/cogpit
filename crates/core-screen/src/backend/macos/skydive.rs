use std::process::{Command, Stdio};
use std::ptr::{self, NonNull};
use std::time::{Duration, Instant};

use objc2_app_kit::NSRunningApplication;
use objc2_application_services::{AXError, AXUIElement};
use objc2_core_foundation::{CFArray, CFBoolean, CFRetained, CFString, CFType};
use objc2_core_graphics::{CGEvent, CGEventFlags};
use objc2_foundation::NSString;

use crate::backend::{SkydiveAction, SkydiveStatus as Status};
use crate::error::ScreenError;
use crate::keys::Key;

type Element = CFRetained<AXUIElement>;

/// `Ok(None)` when the element has no such attribute; `Err` when it could not be read.
fn read_attribute(element: &AXUIElement, key: &str) -> Result<Option<CFRetained<CFType>>, Unread> {
    let mut value = ptr::null();
    // SAFETY: Copy writes a retained CF object into the local out pointer.
    unsafe {
        let code =
            element.copy_attribute_value(&CFString::from_str(key), NonNull::from(&mut value));
        if code == AXError::NoValue || code == AXError::AttributeUnsupported {
            return Ok(None);
        }
        if code != AXError::Success {
            return Err(Unread::Uncertain);
        }
        Ok(NonNull::new(value.cast_mut()).map(|value| CFRetained::from_raw(value)))
    }
}

fn attribute(element: &AXUIElement, key: &str) -> Option<CFRetained<CFType>> {
    read_attribute(element, key).ok().flatten()
}

fn read_string(element: &AXUIElement, key: &str) -> Result<Option<String>, Unread> {
    Ok(read_attribute(element, key)?.and_then(|value| {
        value
            .downcast_ref::<CFString>()
            .map(|text| text.to_string())
    }))
}

fn read_elements(element: &AXUIElement, key: &str) -> Result<Option<Vec<Element>>, Unread> {
    let Some(list) = read_attribute(element, key)? else {
        return Ok(None);
    };
    // SAFETY: AXWindows and AXChildren return arrays of CF objects.
    unsafe {
        list.downcast_ref::<CFArray>()
            .ok_or(Unread::Uncertain)?
            .cast_unchecked::<CFType>()
    }
    .iter()
    .map(|item| item.downcast().map_err(|_| Unread::Uncertain))
    .collect::<Result<_, _>>()
    .map(Some)
}

fn string(element: &AXUIElement, key: &str) -> Option<String> {
    Some(
        attribute(element, key)?
            .downcast_ref::<CFString>()?
            .to_string(),
    )
}

struct Launcher<N = Element> {
    field: Option<N>,
    working: bool,
}

impl<N> Default for Launcher<N> {
    fn default() -> Self {
        Self {
            field: None,
            working: false,
        }
    }
}

/// Why the launcher could not be read: `Hidden` only when Skydive's windows were listed without it.
#[derive(Debug, PartialEq)]
enum Unread {
    Hidden,
    Uncertain,
}

/// `Hidden` only when the window list was read and holds no launcher.
fn find_launcher<N>(
    windows: Option<Vec<N>>,
    title: impl Fn(&N) -> Result<Option<String>, Unread>,
) -> Result<N, Unread> {
    let mut launcher = None;
    for window in windows.ok_or(Unread::Uncertain)? {
        if title(&window)?.as_deref() == Some("Skydive Launcher") {
            launcher = Some(window);
        }
    }
    launcher.ok_or(Unread::Hidden)
}

impl Launcher {
    fn read(app: &AXUIElement) -> Result<Self, Unread> {
        let window = find_launcher(read_elements(app, "AXWindows")?, |window| {
            read_string(window, "AXTitle")
        })?;
        Self::walk(
            window,
            |node| read_string(node, "AXRole")?.ok_or(Unread::Uncertain),
            |node| Ok(read_string(node, "AXDescription")?.or(read_string(node, "AXTitle")?)),
            |node| Ok(read_elements(node, "AXChildren")?.unwrap_or_default()),
        )
    }

    fn walk<N>(
        root: N,
        role: impl Fn(&N) -> Result<String, Unread>,
        description: impl Fn(&N) -> Result<Option<String>, Unread>,
        children: impl Fn(&N) -> Result<Vec<N>, Unread>,
    ) -> Result<Launcher<N>, Unread> {
        let mut pending = vec![root];
        let mut launcher = Launcher::<N>::default();
        for _ in 0..96 {
            let Some(node) = pending.pop() else {
                return Ok(launcher);
            };
            match (role(&node)?.as_str(), description(&node)?.as_deref()) {
                ("AXTextArea", Some("Instructions")) => launcher.field = Some(node),
                (_, Some("Working")) => launcher.working = true,
                _ => pending.extend(children(&node)?),
            }
        }
        Err(Unread::Uncertain)
    }

    fn status(&self) -> Status {
        if self.working {
            return Status::Working;
        }
        match self
            .field
            .as_ref()
            .and_then(|field| string(field, "AXValue"))
        {
            Some(value) if value.is_empty() => Status::Ready,
            Some(_) => Status::Draft,
            None => Status::Unknown,
        }
    }
}

fn check(active: &dyn Fn() -> bool) -> Result<(), ScreenError> {
    if !active() || super::display::screen_locked() {
        return Err(ScreenError::Other(
            "Screen control ended or the Mac locked during the Skydive request".into(),
        ));
    }
    Ok(())
}

fn focused(field: &AXUIElement) -> bool {
    attribute(field, "AXFocused")
        .and_then(|value| value.downcast::<CFBoolean>().ok())
        .is_some_and(|value| value.as_bool())
}

fn wait_for_focus(mut probe: impl FnMut() -> bool, timeout: Duration) -> Result<(), ScreenError> {
    let until = Instant::now() + timeout;
    while !probe() {
        if Instant::now() >= until {
            return Err(ScreenError::Other(
                "Skydive did not focus Instructions. Nothing was typed. Reopen Skydive before retrying.".into(),
            ));
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    Ok(())
}

fn submit(
    field: &AXUIElement,
    pid: i32,
    text: &str,
    active: &dyn Fn() -> bool,
) -> Result<(), ScreenError> {
    check(active)?;
    unsafe { field.set_attribute_value(&CFString::from_str("AXFocused"), CFBoolean::new(true)) };
    wait_for_focus(|| focused(field), Duration::from_secs(1))?;
    if string(field, "AXValue").as_deref() != Some("") {
        return Err(ScreenError::Other(
            "Skydive's instruction field is no longer empty".into(),
        ));
    }
    check(active)?;
    let set = unsafe {
        field.set_attribute_value(&CFString::from_str("AXValue"), &CFString::from_str(text))
    };
    if set != AXError::Success
        || !focused(field)
        || string(field, "AXValue").as_deref() != Some(text)
    {
        return Err(ScreenError::Other(
            "Could not verify the focused Skydive draft. Check its launcher before retrying."
                .into(),
        ));
    }
    check(active)?;
    let code = Key::Enter.mac().ok_or(ScreenError::Unsupported)?;
    for down in [true, false] {
        let event = CGEvent::new_keyboard_event(None, code, down).ok_or_else(|| {
            ScreenError::Other("Could not create Return event for Skydive".into())
        })?;
        CGEvent::set_flags(Some(&event), CGEventFlags::empty());
        CGEvent::post_to_pid(pid, Some(&event));
    }
    Ok(())
}

const OPENAI_SKYDIVE: &str = r#"anchor apple generic and identifier "com.openai.sky.dive" and certificate leaf[subject.OU] = "2DC432GLL2""#;

fn verify_signature(pid: i32) -> Result<(), ScreenError> {
    let signed = Command::new("/usr/bin/codesign")
        .args([
            "--verify",
            &format!("-R={OPENAI_SKYDIVE}"),
            &pid.to_string(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if !signed {
        return Err(ScreenError::Other(
            "The running Skydive is not signed by OpenAI. Nothing was sent.".into(),
        ));
    }
    Ok(())
}

pub(super) fn run(
    action: &SkydiveAction,
    active: &dyn Fn() -> bool,
) -> Result<Status, ScreenError> {
    let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(
        "com.openai.sky.dive",
    ));
    let Some(process) = apps.firstObject() else {
        return Ok(Status::Closed);
    };
    let pid = process.processIdentifier();
    if apps.count() != 1 || pid <= 0 {
        return Err(ScreenError::Other(
            "Cannot identify a single Skydive process".into(),
        ));
    }
    verify_signature(pid)?;
    let app = unsafe { AXUIElement::new_application(pid) };
    unsafe { app.set_messaging_timeout(0.5) };
    let launcher = match Launcher::read(&app) {
        Ok(launcher) => launcher,
        Err(Unread::Hidden) => return Ok(Status::Hidden),
        Err(Unread::Uncertain) => return Ok(Status::Unknown),
    };
    let status = launcher.status();
    match action {
        SkydiveAction::Send { text } if status == Status::Ready => {
            let field = launcher.field.as_ref().ok_or(ScreenError::Unsupported)?;
            submit(field, pid, text, active)?;
        }
        SkydiveAction::Send { .. } => {
            return Err(ScreenError::Other(format!(
                "Skydive is {status:?}. No instructions sent."
            )));
        }
        _ => return Ok(status),
    }
    let until = Instant::now() + Duration::from_secs(3);
    while Instant::now() < until {
        check(active)?;
        if let Ok(next) = Launcher::read(&app) {
            let state = next.status();
            if state == Status::Working {
                return Ok(state);
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    Err(ScreenError::Other(
        "Skydive did not confirm the change. Check the screen before retrying.".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Node(&'static str, Option<&'static str>, Vec<Node>);

    fn walk(root: Node) -> Result<Launcher<Node>, Unread> {
        Launcher::walk(
            root,
            |node| match node.0 {
                "" => Err(Unread::Uncertain),
                role => Ok(role.to_string()),
            },
            |node| Ok(node.1.map(str::to_string)),
            |node| match node.0 {
                "AXBroken" => Err(Unread::Uncertain),
                _ => Ok(node
                    .2
                    .iter()
                    .map(|child| Node(child.0, child.1, Vec::new()))
                    .collect()),
            },
        )
    }

    #[test]
    fn a_readable_launcher_finds_its_controls() {
        let window = Node(
            "AXWindow",
            None,
            vec![Node("AXTextArea", Some("Instructions"), Vec::new())],
        );
        let launcher = walk(window).ok().unwrap();
        assert!(launcher.field.is_some() && !launcher.working);
    }

    #[test]
    fn an_unreadable_launcher_is_uncertain_not_hidden() {
        let unreadable = Node("AXWindow", None, vec![Node("", None, Vec::new())]);
        assert_eq!(walk(unreadable).err(), Some(Unread::Uncertain));
        let unlisted = Node("AXWindow", None, vec![Node("AXBroken", None, Vec::new())]);
        assert_eq!(walk(unlisted).err(), Some(Unread::Uncertain));
        let endless = Node(
            "AXWindow",
            None,
            (0..100)
                .map(|_| Node("AXGroup", None, Vec::new()))
                .collect(),
        );
        assert_eq!(walk(endless).err(), Some(Unread::Uncertain));
    }

    #[test]
    fn only_a_listed_window_set_without_the_launcher_is_hidden() {
        let title = |name: &&str| Ok(Some(name.to_string()));
        assert_eq!(find_launcher(None, title).err(), Some(Unread::Uncertain));
        assert_eq!(
            find_launcher(Some(vec![]), title).err(),
            Some(Unread::Hidden)
        );
        assert_eq!(
            find_launcher(Some(vec!["Settings"]), title).err(),
            Some(Unread::Hidden)
        );
        assert_eq!(
            find_launcher(Some(vec!["Skydive Launcher"]), title).ok(),
            Some("Skydive Launcher")
        );
        let unreadable = |_: &&str| Err(Unread::Uncertain);
        assert_eq!(
            find_launcher(Some(vec!["Settings"]), unreadable).err(),
            Some(Unread::Uncertain)
        );
    }

    #[test]
    fn an_unfocused_launcher_blocks_typing() {
        assert!(wait_for_focus(|| false, Duration::ZERO).is_err());
        assert!(wait_for_focus(|| true, Duration::ZERO).is_ok());
    }

    #[test]
    fn opening_the_launcher_can_delay_focus() {
        let mut states = [false, true].into_iter();
        assert!(wait_for_focus(|| states.next().unwrap(), Duration::from_secs(1)).is_ok());
        assert!(states.next().is_none());
    }
}
