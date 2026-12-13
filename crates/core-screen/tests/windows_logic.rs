//! Runs the Windows backend's pure logic tests on every OS. The module
//! names the crate's public types through `crate::`, so this test crate
//! mirrors those paths.

mod error {
    pub use core_screen::ScreenError;
}
mod input {
    pub use core_screen::input::*;
}
mod keys {
    pub use core_screen::keys::*;
}
mod types {
    pub use core_screen::{Frame, PixelFormat};
}

#[allow(dead_code)]
#[path = "../src/backend/windows/logic.rs"]
mod logic;
