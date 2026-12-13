//! Screen control under `/v1/screen`: see a display and drive its mouse and
//! keyboard. The TS server owns access and the sharing mode and relays
//! `/__screen` to [`router`]'s `/stream`; this crate captures, encodes,
//! paces and injects. `docs/screen.md` covers the feature; the backend
//! contract is in [`backend`].

pub mod backend;
mod error;
pub mod input;
pub mod keys;
pub mod pipeline;
mod routes;
mod state;
mod stream;
mod types;

pub use error::ScreenError;
pub use routes::router;
pub use state::{ScreenConfig, ScreenState};
pub use types::{
    BackendStatus, CaptureOptions, DisplayInfo, Frame, PermissionKind, PermissionState, PixelFormat,
};
