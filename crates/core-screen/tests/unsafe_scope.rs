//! The workspace forbids unsafe code; this crate only denies it so that the
//! platform backends under `src/backend/<platform>/` can opt back in. Nothing
//! else may.

use std::path::{Path, PathBuf};

const PLATFORMS: [&str; 5] = ["x11", "wlr", "portal", "macos", "windows"];

fn sources(dir: &Path, found: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            sources(&path, found);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            found.push(path);
        }
    }
}

#[test]
fn only_platform_backends_use_unsafe_code() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let platform_dirs: Vec<PathBuf> = PLATFORMS
        .iter()
        .map(|platform| src.join("backend").join(platform))
        .collect();
    let mut files = Vec::new();
    sources(&src, &mut files);
    let offenders: Vec<_> = files
        .iter()
        .filter(|file| !platform_dirs.iter().any(|dir| file.starts_with(dir)))
        .filter(|file| {
            let text = std::fs::read_to_string(file).unwrap();
            [
                "unsafe_code",
                "unsafe {",
                "unsafe fn",
                "unsafe impl",
                "unsafe extern",
                "unsafe trait",
            ]
            .iter()
            .any(|needle| text.contains(needle))
        })
        .collect();
    assert!(
        offenders.is_empty(),
        "unsafe code outside src/backend/<platform>/: {offenders:?}"
    );
}
