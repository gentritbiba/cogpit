//! Typed text as X keysyms, which the portal's `NotifyKeyboardKeysym` takes.

/// The keysym that types `c`, or `None` for control characters other than
/// newline and tab. Latin-1 keysyms equal their code points; every other
/// character has the Unicode keysym `0x0100_0000 + code point`.
pub(super) fn keysym(c: char) -> Option<u32> {
    match c {
        '\n' => Some(0xff0d),
        '\t' => Some(0xff09),
        c if c.is_control() => None,
        ' '..='~' | '\u{a0}'..='\u{ff}' => Some(u32::from(c)),
        c => Some(0x0100_0000 | u32::from(c)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latin1_is_its_code_point_and_the_rest_is_unicode() {
        assert_eq!(keysym('a'), Some(0x61));
        assert_eq!(keysym('A'), Some(0x41));
        assert_eq!(keysym(' '), Some(0x20));
        assert_eq!(keysym('~'), Some(0x7e));
        assert_eq!(keysym('é'), Some(0xe9));
        assert_eq!(keysym('\u{a0}'), Some(0xa0));
        assert_eq!(keysym('✓'), Some(0x0100_2713));
        assert_eq!(keysym('€'), Some(0x0100_20ac));
        assert_eq!(keysym('😀'), Some(0x0101_f600));
    }

    #[test]
    fn newline_and_tab_are_keys_and_other_controls_are_dropped() {
        assert_eq!(keysym('\n'), Some(0xff0d));
        assert_eq!(keysym('\t'), Some(0xff09));
        assert_eq!(keysym('\r'), None);
        assert_eq!(keysym('\u{7f}'), None);
        assert_eq!(keysym('\u{1b}'), None);
    }
}
