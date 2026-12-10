#![allow(dead_code)]

use core_screen::{ScreenConfig, ScreenState};

pub fn state(backend: &str) -> (ScreenState, tempfile::TempDir) {
    let data = tempfile::tempdir().unwrap();
    let state = ScreenState::new(ScreenConfig {
        data_dir: data.path().to_path_buf(),
        backend: Some(backend.into()),
    });
    (state, data)
}

/// Width and height from a JPEG's SOF0 segment.
pub fn jpeg_size(bytes: &[u8]) -> (u32, u32) {
    assert_eq!(&bytes[..2], &[0xff, 0xd8], "not a JPEG");
    let mut at = 2;
    while at + 9 < bytes.len() {
        assert_eq!(bytes[at], 0xff);
        let marker = bytes[at + 1];
        let length = usize::from(u16::from_be_bytes([bytes[at + 2], bytes[at + 3]]));
        if marker == 0xc0 {
            let height = u16::from_be_bytes([bytes[at + 5], bytes[at + 6]]);
            let width = u16::from_be_bytes([bytes[at + 7], bytes[at + 8]]);
            return (u32::from(width), u32::from(height));
        }
        at += 2 + length;
    }
    panic!("no SOF0 segment");
}
