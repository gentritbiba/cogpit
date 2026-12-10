//! Capture through ScreenCaptureKit: one `SCStream` per display, handing
//! over only the latest complete frame. ScreenCaptureKit sends a frame only
//! when the screen changed, so no change filter is needed.
//!
//! The framework arrived in macOS 12.3 while the core must start on 12.0,
//! so it is opened with `dlopen` and driven through the Objective-C
//! runtime: `cogpit-core` has no load command for it at all.

use std::collections::HashMap;
use std::ffi::{CStr, c_char, c_void};
use std::ptr::{self, NonNull};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, ThreadId};
use std::time::{Duration, Instant};

use block2::{Block, RcBlock};
use objc2::rc::{Allocated, Retained, autoreleasepool};
use objc2::runtime::{AnyClass, AnyObject, NSObject, NSObjectProtocol};
use objc2::{AllocAnyThread, DefinedClass, define_class, msg_send};
use objc2_core_foundation::{CFArray, CFRetained, CFString};
use objc2_core_graphics::{CGDirectDisplayID, kCGColorSpaceSRGB};
use objc2_core_media::{CMSampleBuffer, CMTime, CMTimeFlags};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferGetBaseAddress, CVPixelBufferGetBytesPerRow,
    CVPixelBufferGetHeight, CVPixelBufferGetPixelFormatType, CVPixelBufferGetWidth,
    CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
};
use objc2_foundation::{NSArray, NSError, NSInteger, NSString};

use super::display::Target;
use super::macos_version;
use crate::backend::Capture;
use crate::error::ScreenError;
use crate::types::{CaptureOptions, Frame, PixelFormat};

const FRAMEWORK: &CStr = c"/System/Library/Frameworks/ScreenCaptureKit.framework/ScreenCaptureKit";
/// How long ScreenCaptureKit may take to list displays or start a stream.
const CALL_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_TIMEOUT: Duration = Duration::from_secs(1);
/// The stream's ceiling; the crate paces each capture below it.
const MAX_FPS: i32 = 60;
const BGRA: u32 = u32::from_be_bytes(*b"BGRA");
const OUTPUT_SCREEN: NSInteger = 0;
const FRAME_COMPLETE: NSInteger = 0;
const ERROR_USER_DECLINED: NSInteger = -3801;
const ERROR_USER_STOPPED: NSInteger = -3817;

unsafe extern "C" {
    fn dispatch_queue_create(label: *const c_char, attr: *const c_void) -> *mut AnyObject;
}

/// Moves an Objective-C or CF object to another thread. ScreenCaptureKit's
/// objects and pixel buffers are safe to use from any thread.
struct Sendable<T>(T);

// SAFETY: see above; each wrapped value is only used by one thread at a time.
unsafe impl<T> Send for Sendable<T> {}

pub(super) struct ScreenCaptureKit {
    /// `SCStreamFrameInfoStatus`, the attachment key of a frame's status.
    status_key: &'static NSString,
    /// The serial queue sample buffers arrive on, kept for the process.
    queue: Sendable<NonNull<AnyObject>>,
}

// SAFETY: the key is an immutable NSString and the queue a dispatch queue,
// both safe to share between threads.
unsafe impl Send for ScreenCaptureKit {}
// SAFETY: as above.
unsafe impl Sync for ScreenCaptureKit {}

fn class(name: &CStr) -> Result<&'static AnyClass, ScreenError> {
    AnyClass::get(name).ok_or_else(|| {
        ScreenError::Unavailable(format!(
            "ScreenCaptureKit has no {}",
            name.to_string_lossy()
        ))
    })
}

fn timed_out() -> ScreenError {
    ScreenError::Other("ScreenCaptureKit did not answer in time".into())
}

fn stream_error(error: &NSError) -> ScreenError {
    match error.code() {
        ERROR_USER_DECLINED => {
            ScreenError::Permission("macOS refused to let Cogpit record the screen".into())
        }
        ERROR_USER_STOPPED => stopped_by_person(),
        code => ScreenError::Other(format!(
            "ScreenCaptureKit failed: {} ({code})",
            error.localizedDescription()
        )),
    }
}

fn stopped_by_person() -> ScreenError {
    ScreenError::Unavailable(
        "Screen sharing was stopped from the macOS menu bar; open the screen again to resume"
            .into(),
    )
}

/// Displays a person stopped from the macOS menu bar, with the capture
/// thread that saw it. That thread retries while its viewers stay, so it
/// must not reopen the display; new viewers get a new thread, which may.
#[derive(Default)]
pub(super) struct PersonStops(Mutex<HashMap<CGDirectDisplayID, ThreadId>>);

impl PersonStops {
    fn lock(&self) -> MutexGuard<'_, HashMap<CGDirectDisplayID, ThreadId>> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn check(&self, display: CGDirectDisplayID) -> Result<(), ScreenError> {
        let mut stops = self.lock();
        match stops.get(&display) {
            Some(&thread) if thread == thread::current().id() => Err(stopped_by_person()),
            Some(_) => {
                stops.remove(&display);
                Ok(())
            }
            None => Ok(()),
        }
    }

    fn record(&self, display: CGDirectDisplayID) {
        self.lock().insert(display, thread::current().id());
    }
}

/// Runs a ScreenCaptureKit call that reports through an `NSError *`
/// completion handler and waits for it.
fn wait_for(
    timeout: Duration,
    call: impl FnOnce(&Block<dyn Fn(*mut NSError)>),
) -> Result<(), ScreenError> {
    let (send, receive) = mpsc::sync_channel(1);
    let done = RcBlock::new(move |error: *mut NSError| {
        // SAFETY: the handler gets nil or a valid NSError.
        let result = match unsafe { error.as_ref() } {
            None => Ok(()),
            Some(error) => Err(stream_error(error)),
        };
        let _ = send.try_send(result);
    });
    call(&done);
    receive
        .recv_timeout(timeout)
        .unwrap_or_else(|_| Err(timed_out()))
}

impl ScreenCaptureKit {
    pub fn load() -> Result<Self, String> {
        let too_old = || {
            format!(
                "Screen control needs macOS 12.3 or later; this Mac runs macOS {}",
                macos_version().unwrap_or_else(|| "older than 12.3".into())
            )
        };
        // SAFETY: a system framework path; the handle stays open for the process.
        let handle = unsafe { libc::dlopen(FRAMEWORK.as_ptr(), libc::RTLD_NOW) };
        if handle.is_null() {
            return Err(too_old());
        }
        // SAFETY: `handle` is a loaded image.
        let key = unsafe { libc::dlsym(handle, c"SCStreamFrameInfoStatus".as_ptr()) };
        if key.is_null() || AnyClass::get(c"SCStream").is_none() {
            return Err(too_old());
        }
        // SAFETY: the symbol is an `NSString *const` the framework owns for good.
        let status_key: &'static NSString = unsafe { &**key.cast::<*const NSString>() };
        // SAFETY: a label and the default (serial) attributes.
        let queue = unsafe { dispatch_queue_create(c"dev.cogpit.screen".as_ptr(), ptr::null()) };
        let queue = NonNull::new(queue).ok_or("macOS could not create a dispatch queue")?;
        Ok(Self {
            status_key,
            queue: Sendable(queue),
        })
    }

    fn shareable_content(&self) -> Result<Retained<AnyObject>, ScreenError> {
        let (send, receive) = mpsc::sync_channel(1);
        let done = RcBlock::new(move |content: *mut AnyObject, error: *mut NSError| {
            // SAFETY: the handler gets either content or an error, each nil or valid.
            let result = match unsafe { Retained::retain(content) } {
                Some(content) => Ok(Sendable(content)),
                None => Err(match unsafe { error.as_ref() } {
                    Some(error) => stream_error(error),
                    None => ScreenError::Other("ScreenCaptureKit listed no displays".into()),
                }),
            };
            let _ = send.try_send(result);
        });
        let shareable = class(c"SCShareableContent")?;
        // SAFETY: the documented signature (macOS 12.3+), with a block of the
        // matching `(SCShareableContent *, NSError *)` shape.
        let _: () = unsafe {
            msg_send![
                shareable,
                getShareableContentExcludingDesktopWindows: true,
                onScreenWindowsOnly: true,
                completionHandler: &*done
            ]
        };
        match receive.recv_timeout(CALL_TIMEOUT) {
            Ok(result) => result.map(|content| content.0),
            Err(_) => Err(timed_out()),
        }
    }

    pub fn start(
        &self,
        target: &Target,
        options: &CaptureOptions,
        stops: &Arc<PersonStops>,
    ) -> Result<Stream, ScreenError> {
        stops.check(target.id)?;
        autoreleasepool(|_| self.start_in_pool(target, options, stops))
    }

    fn start_in_pool(
        &self,
        target: &Target,
        options: &CaptureOptions,
        stops: &Arc<PersonStops>,
    ) -> Result<Stream, ScreenError> {
        let content = self.shareable_content()?;
        // SAFETY: `displays` is an `NSArray<SCDisplay *>` and `displayID` a
        // `CGDirectDisplayID` (uint32_t) property.
        let display = unsafe {
            let displays: Retained<NSArray<AnyObject>> = msg_send![&content, displays];
            (0..displays.count())
                .map(|index| displays.objectAtIndex(index))
                .find(|display| {
                    let id: u32 = msg_send![display, displayID];
                    id == target.id
                })
        }
        .ok_or_else(|| ScreenError::DisplayNotFound(target.id.to_string()))?;

        let no_windows = NSArray::<AnyObject>::new();
        // SAFETY: `initWithDisplay:excludingWindows:` takes an SCDisplay and an
        // array of SCWindow.
        let filter: Retained<AnyObject> = unsafe {
            let allocated: Allocated<AnyObject> = msg_send![class(c"SCContentFilter")?, alloc];
            msg_send![allocated, initWithDisplay: &*display, excludingWindows: &*no_windows]
        };

        let interval = CMTime {
            value: 1,
            timescale: MAX_FPS,
            flags: CMTimeFlags::Valid,
            epoch: 0,
        };
        // SAFETY: the setters' documented types: size_t, OSType, BOOL, CMTime, CFStringRef.
        let config: Retained<AnyObject> = unsafe {
            let config: Retained<AnyObject> = msg_send![class(c"SCStreamConfiguration")?, new];
            let _: () = msg_send![&config, setWidth: target.width as usize];
            let _: () = msg_send![&config, setHeight: target.height as usize];
            let _: () = msg_send![&config, setPixelFormat: BGRA];
            let _: () = msg_send![&config, setShowsCursor: options.cursor];
            let _: () = msg_send![&config, setMinimumFrameInterval: interval];
            let srgb: &CFString = kCGColorSpaceSRGB;
            let _: () = msg_send![&config, setColorSpaceName: srgb];
            config
        };

        let slot = Arc::new(Slot {
            status_key: self.status_key,
            state: Mutex::new(SlotState::default()),
            ready: Condvar::new(),
        });
        let output = Output::new(slot.clone());
        // SAFETY: `initWithFilter:configuration:delegate:` takes the filter,
        // the configuration and an `id<SCStreamDelegate>`, which `Output` is.
        let stream: Retained<AnyObject> = unsafe {
            let allocated: Allocated<AnyObject> = msg_send![class(c"SCStream")?, alloc];
            msg_send![
                allocated,
                initWithFilter: &*filter,
                configuration: &*config,
                delegate: &*output
            ]
        };
        let queue = self.queue.0.as_ptr();
        // SAFETY: `Output` is an `id<SCStreamOutput>`, the type is
        // `SCStreamOutputTypeScreen` and the queue a serial dispatch queue.
        let added: Result<(), Retained<NSError>> = unsafe {
            msg_send![
                &stream,
                addStreamOutput: &*output,
                type: OUTPUT_SCREEN,
                sampleHandlerQueue: queue,
                error: _
            ]
        };
        added.map_err(|error| stream_error(&error))?;
        wait_for(CALL_TIMEOUT, |done| {
            // SAFETY: takes an `void (^)(NSError *)` completion handler.
            let _: () = unsafe { msg_send![&stream, startCaptureWithCompletionHandler: done] };
        })?;
        Ok(Stream {
            stream: Sendable(stream),
            _output: Sendable(output),
            slot,
            display: target.id,
            stops: stops.clone(),
        })
    }
}

/// A pixel buffer handed from ScreenCaptureKit's queue to the capture thread.
type Latest = Sendable<CFRetained<CVPixelBuffer>>;

#[derive(Default)]
struct SlotState {
    latest: Option<Latest>,
    error: Option<ScreenError>,
    stopped_by_person: bool,
}

/// Where the stream leaves its newest frame for `next_frame`.
struct Slot {
    status_key: &'static NSString,
    state: Mutex<SlotState>,
    ready: Condvar,
}

// SAFETY: the key is an immutable NSString; the rest is behind the mutex.
unsafe impl Sync for Slot {}
// SAFETY: as above.
unsafe impl Send for Slot {}

impl Slot {
    fn lock(&self) -> MutexGuard<'_, SlotState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn offer(&self, image: CFRetained<CVPixelBuffer>) {
        self.lock().latest = Some(Sendable(image));
        self.ready.notify_all();
    }

    fn fail(&self, error: &NSError) {
        let mut state = self.lock();
        state.error = Some(stream_error(error));
        state.stopped_by_person = error.code() == ERROR_USER_STOPPED;
        drop(state);
        self.ready.notify_all();
    }

    /// Whether ScreenCaptureKit marked the buffer as a new, complete frame
    /// (not an idle, blank or suspended one).
    fn complete(&self, buffer: &CMSampleBuffer) -> bool {
        // SAFETY: reads the buffer's attachments without creating them.
        let Some(attachments) = (unsafe { buffer.sample_attachments_array(false) }) else {
            return false;
        };
        let attachments: &CFArray = &attachments;
        // SAFETY: CFArray is toll-free bridged with NSArray; its entries are
        // dictionaries whose status value is an NSNumber.
        unsafe {
            let attachments = &*(attachments as *const CFArray).cast::<NSArray<AnyObject>>();
            let Some(first) = attachments.firstObject() else {
                return false;
            };
            let status: Option<Retained<AnyObject>> =
                msg_send![&first, objectForKey: self.status_key];
            status.is_some_and(|status| {
                let status: NSInteger = msg_send![&status, integerValue];
                status == FRAME_COMPLETE
            })
        }
    }
}

// The generated protocol types carry no docs, which clippy wants on unsafe traits.
#[allow(clippy::missing_safety_doc)]
mod protocols {
    use objc2::extern_protocol;
    use objc2::runtime::NSObjectProtocol;

    extern_protocol!(
        /// Declared only so the output class adopts it; its methods are optional.
        #[name = "SCStreamOutput"]
        pub(super) unsafe trait SCStreamOutput: NSObjectProtocol {}
    );

    extern_protocol!(
        /// As `SCStreamOutput`.
        #[name = "SCStreamDelegate"]
        pub(super) unsafe trait SCStreamDelegate: NSObjectProtocol {}
    );
}

use protocols::{SCStreamDelegate, SCStreamOutput};

define_class!(
    // SAFETY: NSObject has no subclassing requirements and `Output` has no Drop.
    #[unsafe(super(NSObject))]
    #[name = "CogpitScreenCaptureOutput"]
    #[ivars = Arc<Slot>]
    struct Output;

    unsafe impl NSObjectProtocol for Output {}

    // SAFETY: the method matches `stream:didOutputSampleBuffer:ofType:`.
    unsafe impl SCStreamOutput for Output {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        fn did_output(&self, _stream: &AnyObject, buffer: &CMSampleBuffer, kind: NSInteger) {
            let slot = self.ivars();
            if kind != OUTPUT_SCREEN || !slot.complete(buffer) {
                return;
            }
            // SAFETY: a video sample buffer's image buffer is a CVPixelBuffer.
            if let Some(image) = unsafe { buffer.image_buffer() } {
                slot.offer(image);
            }
        }
    }

    // SAFETY: the method matches `stream:didStopWithError:`.
    unsafe impl SCStreamDelegate for Output {
        #[unsafe(method(stream:didStopWithError:))]
        fn did_stop(&self, _stream: &AnyObject, error: &NSError) {
            self.ivars().fail(error);
        }
    }
);

impl Output {
    fn new(slot: Arc<Slot>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(slot);
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

pub(super) struct Stream {
    stream: Sendable<Retained<AnyObject>>,
    /// Kept alive while the stream may still call it.
    _output: Sendable<Retained<Output>>,
    slot: Arc<Slot>,
    display: CGDirectDisplayID,
    stops: Arc<PersonStops>,
}

impl Capture for Stream {
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, ScreenError> {
        let deadline = Instant::now() + timeout;
        let mut state = self.slot.lock();
        loop {
            if let Some(error) = &state.error {
                if state.stopped_by_person {
                    self.stops.record(self.display);
                }
                return Err(error.clone());
            }
            if let Some(Sendable(image)) = state.latest.take() {
                drop(state);
                return copy(&image).map(Some);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(None);
            }
            state = self
                .slot
                .ready
                .wait_timeout(state, left)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let stream = &self.stream.0;
        autoreleasepool(|_| {
            // A stream that already stopped answers with an error; either way it is done.
            let _ = wait_for(STOP_TIMEOUT, |done| {
                // SAFETY: takes an `void (^)(NSError *)` completion handler.
                let _: () = unsafe { msg_send![stream, stopCaptureWithCompletionHandler: done] };
            });
        });
    }
}

fn copy(image: &CVPixelBuffer) -> Result<Frame, ScreenError> {
    let format = CVPixelBufferGetPixelFormatType(image);
    if format != BGRA {
        return Err(ScreenError::Other(format!(
            "ScreenCaptureKit sent pixel format {format:#010x}, not BGRA"
        )));
    }
    // SAFETY: a read-only lock, released below on every path.
    if unsafe { CVPixelBufferLockBaseAddress(image, CVPixelBufferLockFlags::ReadOnly) } != 0 {
        return Err(ScreenError::Other(
            "macOS could not read the captured frame".into(),
        ));
    }
    let width = CVPixelBufferGetWidth(image);
    let height = CVPixelBufferGetHeight(image);
    let stride = CVPixelBufferGetBytesPerRow(image);
    let base = CVPixelBufferGetBaseAddress(image);
    let data = (!base.is_null()).then(|| {
        // SAFETY: a locked, non-planar buffer holds `height` rows of `stride` bytes.
        unsafe { std::slice::from_raw_parts(base.cast::<u8>(), stride * height) }.to_vec()
    });
    // SAFETY: matches the lock above.
    unsafe { CVPixelBufferUnlockBaseAddress(image, CVPixelBufferLockFlags::ReadOnly) };
    let data = data.ok_or_else(|| ScreenError::Other("the captured frame had no pixels".into()))?;
    Ok(Frame {
        width: width as u32,
        height: height as u32,
        stride,
        format: PixelFormat::Bgra8,
        data,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_person_stop_holds_its_capture_thread_but_not_a_new_one() {
        let stops = Arc::new(PersonStops::default());
        assert!(stops.check(1).is_ok());
        stops.record(1);
        assert!(matches!(stops.check(1), Err(ScreenError::Unavailable(_))));
        assert!(stops.check(2).is_ok());
        let other = stops.clone();
        std::thread::spawn(move || assert!(other.check(1).is_ok()))
            .join()
            .unwrap();
        assert!(
            stops.check(1).is_ok(),
            "a new thread's open clears the stop"
        );
    }
}
