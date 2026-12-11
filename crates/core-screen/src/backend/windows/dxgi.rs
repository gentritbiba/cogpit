//! DXGI Desktop Duplication. `windows-sys` has no COM interfaces, so the few
//! methods used are called through their vtable slots (numbered as in
//! `dxgi.h`, `dxgi1_2.h` and `d3d11.h`), and `dxgi.dll` / `d3d11.dll` are
//! loaded at run time so a machine without them falls back to GDI.

use std::ffi::{CStr, c_void};
use std::mem::size_of;
use std::ptr::{NonNull, null, null_mut};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{HMODULE, POINT, RECT};
use windows_sys::Win32::Graphics::Gdi::HMONITOR;
use windows_sys::Win32::System::LibraryLoader::{
    GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
};
use windows_sys::core::{BOOL, GUID, HRESULT};

use super::logic::{
    self, DXGI_ERROR_WAIT_TIMEOUT, Failure, PointerShape, Rotation, copy_upright, draw_pointer,
    duplication_error, wide_str,
};
use super::{displays, gdi, input};
use crate::backend::Capture;
use crate::error::ScreenError;
use crate::types::{Frame, PixelFormat};

const IID_IDXGI_FACTORY1: GUID = GUID::from_u128(0x770aae78_f26f_4dba_a829_253c83d1b387);
const IID_IDXGI_OUTPUT1: GUID = GUID::from_u128(0x00cddea8_939b_4b83_a340_a685226666cc);
const IID_ID3D11_TEXTURE2D: GUID = GUID::from_u128(0x6f15aaf2_d208_4e89_9ab4_489535d34f9c);

const DXGI_ERROR_NOT_FOUND: HRESULT = 0x887A_0002_u32 as i32;
const E_POINTER: HRESULT = 0x8000_4003_u32 as i32;
const D3D_DRIVER_TYPE_UNKNOWN: i32 = 0;
const D3D11_SDK_VERSION: u32 = 7;
const D3D11_USAGE_STAGING: i32 = 3;
const D3D11_CPU_ACCESS_READ: u32 = 0x20000;
const D3D11_MAP_READ: i32 = 1;
const D3D11_MAP_FLAG_DO_NOT_WAIT: u32 = 0x10_0000;
const DXGI_ERROR_WAS_STILL_DRAWING: HRESULT = 0x887A_000A_u32 as i32;
/// How often a readback the GPU has not finished is checked again.
const READBACK_POLL: Duration = Duration::from_millis(1);

/// Vtable slots: IUnknown is 0–2, IDXGIObject 3–6, ID3D11DeviceChild 3–6.
mod slot {
    pub const QUERY_INTERFACE: usize = 0;
    pub const RELEASE: usize = 2;
    pub const FACTORY1_ENUM_ADAPTERS1: usize = 12;
    pub const ADAPTER_ENUM_OUTPUTS: usize = 7;
    pub const OUTPUT_GET_DESC: usize = 7;
    pub const OUTPUT1_DUPLICATE_OUTPUT: usize = 22;
    pub const DUPLICATION_GET_DESC: usize = 7;
    pub const DUPLICATION_ACQUIRE_NEXT_FRAME: usize = 8;
    pub const DUPLICATION_GET_FRAME_POINTER_SHAPE: usize = 11;
    pub const DUPLICATION_MAP_DESKTOP_SURFACE: usize = 12;
    pub const DUPLICATION_UNMAP_DESKTOP_SURFACE: usize = 13;
    pub const DUPLICATION_RELEASE_FRAME: usize = 14;
    pub const DEVICE_CREATE_TEXTURE2D: usize = 5;
    pub const CONTEXT_MAP: usize = 14;
    pub const CONTEXT_UNMAP: usize = 15;
    pub const CONTEXT_COPY_RESOURCE: usize = 47;
    pub const TEXTURE2D_GET_DESC: usize = 10;
}

#[repr(C)]
struct OutputDesc {
    device_name: [u16; 32],
    desktop: RECT,
    attached: BOOL,
    rotation: i32,
    monitor: HMONITOR,
}

#[repr(C)]
struct ModeDesc {
    width: u32,
    height: u32,
    refresh_numerator: u32,
    refresh_denominator: u32,
    format: i32,
    scanline_ordering: i32,
    scaling: i32,
}

#[repr(C)]
struct DuplicationDesc {
    mode: ModeDesc,
    rotation: i32,
    in_system_memory: BOOL,
}

#[repr(C)]
struct PointerPosition {
    position: POINT,
    visible: BOOL,
}

#[repr(C)]
struct FrameInfo {
    last_present_time: i64,
    last_mouse_update_time: i64,
    accumulated_frames: u32,
    rects_coalesced: BOOL,
    protected_content_masked_out: BOOL,
    pointer: PointerPosition,
    total_metadata_buffer_size: u32,
    pointer_shape_buffer_size: u32,
}

#[repr(C)]
struct PointerShapeInfo {
    kind: u32,
    width: u32,
    height: u32,
    pitch: u32,
    hot_spot: POINT,
}

#[repr(C)]
struct MappedRect {
    pitch: i32,
    bits: *mut u8,
}

#[repr(C)]
struct Texture2dDesc {
    width: u32,
    height: u32,
    mip_levels: u32,
    array_size: u32,
    format: i32,
    sample_count: u32,
    sample_quality: u32,
    usage: i32,
    bind_flags: u32,
    cpu_access_flags: u32,
    misc_flags: u32,
}

#[repr(C)]
struct MappedSubresource {
    data: *mut c_void,
    row_pitch: u32,
    depth_pitch: u32,
}

/// All-zero values of the plain C structs above.
fn zeroed<T>() -> T {
    unsafe { std::mem::zeroed() }
}

/// One counted reference to a COM object, released when dropped.
struct Com(NonNull<c_void>);

// D3D11 devices and DXGI objects are free-threaded; each capture uses its own
// from one thread at a time.
unsafe impl Send for Com {}

impl Com {
    /// Takes over the reference in `raw`.
    fn take(raw: *mut c_void) -> Result<Self, HRESULT> {
        NonNull::new(raw).map(Self).ok_or(E_POINTER)
    }

    fn raw(&self) -> *mut c_void {
        self.0.as_ptr()
    }

    /// The method in vtable slot `index`; `F` must be its exact signature.
    unsafe fn method<F: Copy>(&self, index: usize) -> F {
        unsafe { (*self.raw().cast::<*const F>()).add(index).read() }
    }

    fn query(&self, iid: &GUID) -> Result<Com, HRESULT> {
        type Query =
            unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT;
        let query: Query = unsafe { self.method(slot::QUERY_INTERFACE) };
        let mut out = null_mut();
        check(unsafe { query(self.raw(), iid, &mut out) })?;
        Com::take(out)
    }

    /// Calls a method that takes an index and returns a new object
    /// (`EnumAdapters1`, `EnumOutputs`).
    fn enumerate(&self, index_slot: usize, index: u32) -> Result<Com, HRESULT> {
        type Enumerate = unsafe extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> HRESULT;
        let enumerate: Enumerate = unsafe { self.method(index_slot) };
        let mut out = null_mut();
        check(unsafe { enumerate(self.raw(), index, &mut out) })?;
        Com::take(out)
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        type Release = unsafe extern "system" fn(*mut c_void) -> u32;
        unsafe {
            let release: Release = self.method(slot::RELEASE);
            release(self.raw());
        }
    }
}

fn check(result: HRESULT) -> Result<(), HRESULT> {
    if result < 0 { Err(result) } else { Ok(()) }
}

type CreateFactory = unsafe extern "system" fn(*const GUID, *mut *mut c_void) -> HRESULT;
type CreateDevice = unsafe extern "system" fn(
    *mut c_void,
    i32,
    HMODULE,
    u32,
    *const i32,
    u32,
    u32,
    *mut *mut c_void,
    *mut i32,
    *mut *mut c_void,
) -> HRESULT;

struct Api {
    create_factory: CreateFactory,
    create_device: CreateDevice,
}

fn api() -> Option<&'static Api> {
    static API: OnceLock<Option<Api>> = OnceLock::new();
    API.get_or_init(|| unsafe {
        let create_factory = load("dxgi.dll", c"CreateDXGIFactory1")?;
        let create_device = load("d3d11.dll", c"D3D11CreateDevice")?;
        Some(Api {
            create_factory: std::mem::transmute::<unsafe extern "system" fn() -> isize, CreateFactory>(
                create_factory,
            ),
            create_device: std::mem::transmute::<unsafe extern "system" fn() -> isize, CreateDevice>(
                create_device,
            ),
        })
    })
    .as_ref()
}

/// An export of a DLL from System32, which stays loaded.
unsafe fn load(library: &str, name: &CStr) -> Option<unsafe extern "system" fn() -> isize> {
    let wide: Vec<u16> = library.encode_utf16().chain([0]).collect();
    let module = unsafe { LoadLibraryExW(wide.as_ptr(), null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32) };
    if module.is_null() {
        return None;
    }
    unsafe { GetProcAddress(module, name.as_ptr().cast()) }
}

/// Why Desktop Duplication did not start.
pub enum OpenFailure {
    /// It cannot run here; GDI can.
    Fallback(String),
    Error(ScreenError),
}

impl OpenFailure {
    fn from_hresult(what: &str, result: HRESULT) -> Self {
        match logic::classify(result) {
            Failure::Unsupported => Self::Fallback(format!(
                "Desktop Duplication cannot {what} here (HRESULT {:#010x})",
                result as u32
            )),
            _ => Self::Error(duplication_error(what, result)),
        }
    }
}

/// The D3D11 device and the duplication of one output.
struct Duplication {
    device: Com,
    context: Com,
    duplication: Com,
    rotation: Rotation,
    mode: (u32, u32),
    in_system_memory: bool,
    staging: Option<(Com, u32, u32)>,
    /// The staging texture holds a copy not read yet.
    pending: bool,
}

impl Duplication {
    fn open(api: &Api, display: &str) -> Result<Self, OpenFailure> {
        let output = find_output(api, display)?;
        let (device, context) = create_device(api, &output.adapter).map_err(|result| {
            OpenFailure::Fallback(format!(
                "Direct3D 11 is not available (HRESULT {:#010x})",
                result as u32
            ))
        })?;
        type Duplicate =
            unsafe extern "system" fn(*mut c_void, *mut c_void, *mut *mut c_void) -> HRESULT;
        let duplicate: Duplicate = unsafe { output.output.method(slot::OUTPUT1_DUPLICATE_OUTPUT) };
        let mut raw = null_mut();
        let result = unsafe { duplicate(output.output.raw(), device.raw(), &mut raw) };
        check(result)
            .map_err(|result| OpenFailure::from_hresult("duplicate the display", result))?;
        let duplication = Com::take(raw)
            .map_err(|result| OpenFailure::from_hresult("duplicate the display", result))?;
        type GetDesc = unsafe extern "system" fn(*mut c_void, *mut DuplicationDesc);
        let get_desc: GetDesc = unsafe { duplication.method(slot::DUPLICATION_GET_DESC) };
        let mut desc: DuplicationDesc = zeroed();
        unsafe { get_desc(duplication.raw(), &mut desc) };
        Ok(Self {
            device,
            context,
            duplication,
            rotation: Rotation::from_dxgi(desc.rotation),
            mode: (desc.mode.width, desc.mode.height),
            in_system_memory: desc.in_system_memory != 0,
            staging: None,
            pending: false,
        })
    }

    /// A CPU-readable texture like `texture`, kept while the size holds.
    fn staging(&mut self, texture: &Com) -> Result<(&Com, u32, u32), HRESULT> {
        type GetDesc = unsafe extern "system" fn(*mut c_void, *mut Texture2dDesc);
        let get_desc: GetDesc = unsafe { texture.method(slot::TEXTURE2D_GET_DESC) };
        let mut desc: Texture2dDesc = zeroed();
        unsafe { get_desc(texture.raw(), &mut desc) };
        let fits =
            matches!(&self.staging, Some((_, w, h)) if (*w, *h) == (desc.width, desc.height));
        if !fits {
            desc.mip_levels = 1;
            desc.array_size = 1;
            desc.sample_count = 1;
            desc.sample_quality = 0;
            desc.usage = D3D11_USAGE_STAGING;
            desc.bind_flags = 0;
            desc.cpu_access_flags = D3D11_CPU_ACCESS_READ;
            desc.misc_flags = 0;
            type Create = unsafe extern "system" fn(
                *mut c_void,
                *const Texture2dDesc,
                *const c_void,
                *mut *mut c_void,
            ) -> HRESULT;
            let create: Create = unsafe { self.device.method(slot::DEVICE_CREATE_TEXTURE2D) };
            let mut raw = null_mut();
            check(unsafe { create(self.device.raw(), &desc, null(), &mut raw) })?;
            self.staging = Some((Com::take(raw)?, desc.width, desc.height));
        }
        let (staging, width, height) = self.staging.as_ref().expect("made above");
        Ok((staging, *width, *height))
    }

    /// Takes the acquired desktop image: read into `out` at once when it is
    /// in system memory, otherwise copied to the staging texture for
    /// [`Duplication::read`]. Returns the upright size of what it read.
    fn take_image(
        &mut self,
        resource: &Com,
        out: &mut Vec<u8>,
    ) -> Result<Option<(u32, u32)>, HRESULT> {
        if self.in_system_memory {
            type Map = unsafe extern "system" fn(*mut c_void, *mut MappedRect) -> HRESULT;
            type Unmap = unsafe extern "system" fn(*mut c_void) -> HRESULT;
            let map: Map = unsafe {
                self.duplication
                    .method(slot::DUPLICATION_MAP_DESKTOP_SURFACE)
            };
            let unmap: Unmap = unsafe {
                self.duplication
                    .method(slot::DUPLICATION_UNMAP_DESKTOP_SURFACE)
            };
            let mut mapped = MappedRect {
                pitch: 0,
                bits: null_mut(),
            };
            check(unsafe { map(self.duplication.raw(), &mut mapped) })?;
            let (width, height) = self.mode;
            let pitch = mapped.pitch.max(0) as usize;
            let image = unsafe { std::slice::from_raw_parts(mapped.bits, pitch * height as usize) };
            let size = copy_upright(image, width, height, pitch, self.rotation, out);
            unsafe { unmap(self.duplication.raw()) };
            return Ok(Some(size));
        }
        let texture = resource.query(&IID_ID3D11_TEXTURE2D)?;
        type Copy = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut c_void);
        let copy: Copy = unsafe { self.context.method(slot::CONTEXT_COPY_RESOURCE) };
        let context = self.context.raw();
        let (staging, _, _) = self.staging(&texture)?;
        unsafe { copy(context, staging.raw(), texture.raw()) };
        self.pending = true;
        Ok(None)
    }

    /// Reads the staging copy into `out` once the GPU has made it, waiting
    /// no later than `deadline`; an unfinished copy stays pending.
    fn read(
        &mut self,
        out: &mut Vec<u8>,
        deadline: Instant,
    ) -> Result<Option<(u32, u32)>, HRESULT> {
        let Some((staging, width, height)) = self.staging.as_ref().filter(|_| self.pending) else {
            return Ok(None);
        };
        type Map = unsafe extern "system" fn(
            *mut c_void,
            *mut c_void,
            u32,
            i32,
            u32,
            *mut MappedSubresource,
        ) -> HRESULT;
        type Unmap = unsafe extern "system" fn(*mut c_void, *mut c_void, u32);
        let map: Map = unsafe { self.context.method(slot::CONTEXT_MAP) };
        let unmap: Unmap = unsafe { self.context.method(slot::CONTEXT_UNMAP) };
        let (context, staging) = (self.context.raw(), staging.raw());
        let mut mapped = MappedSubresource {
            data: null_mut(),
            row_pitch: 0,
            depth_pitch: 0,
        };
        loop {
            let result = unsafe {
                map(
                    context,
                    staging,
                    0,
                    D3D11_MAP_READ,
                    D3D11_MAP_FLAG_DO_NOT_WAIT,
                    &mut mapped,
                )
            };
            if result != DXGI_ERROR_WAS_STILL_DRAWING {
                check(result)?;
                break;
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            std::thread::sleep(READBACK_POLL);
        }
        let pitch = mapped.row_pitch as usize;
        let image = unsafe {
            std::slice::from_raw_parts(mapped.data.cast::<u8>(), pitch * *height as usize)
        };
        let size = copy_upright(image, *width, *height, pitch, self.rotation, out);
        unsafe { unmap(context, staging, 0) };
        self.pending = false;
        Ok(Some(size))
    }
}

struct Output {
    adapter: Com,
    /// IDXGIOutput1.
    output: Com,
}

/// The adapter and output that show `display` (`\\.\DISPLAY1`).
fn find_output(api: &Api, display: &str) -> Result<Output, OpenFailure> {
    let mut raw = null_mut();
    let result = unsafe { (api.create_factory)(&IID_IDXGI_FACTORY1, &mut raw) };
    let factory = check(result)
        .and_then(|()| Com::take(raw))
        .map_err(|result| {
            OpenFailure::Fallback(format!(
                "DXGI is not available (HRESULT {:#010x})",
                result as u32
            ))
        })?;
    type GetDesc = unsafe extern "system" fn(*mut c_void, *mut OutputDesc) -> HRESULT;
    for adapter_index in 0.. {
        let adapter = match factory.enumerate(slot::FACTORY1_ENUM_ADAPTERS1, adapter_index) {
            Ok(adapter) => adapter,
            Err(DXGI_ERROR_NOT_FOUND) => break,
            Err(result) => {
                return Err(OpenFailure::from_hresult(
                    "list the graphics adapters",
                    result,
                ));
            }
        };
        for output_index in 0.. {
            let Ok(output) = adapter.enumerate(slot::ADAPTER_ENUM_OUTPUTS, output_index) else {
                break;
            };
            let get_desc: GetDesc = unsafe { output.method(slot::OUTPUT_GET_DESC) };
            let mut desc: OutputDesc = zeroed();
            if check(unsafe { get_desc(output.raw(), &mut desc) }).is_ok()
                && wide_str(&desc.device_name) == display
            {
                let output = output
                    .query(&IID_IDXGI_OUTPUT1)
                    .map_err(|result| OpenFailure::from_hresult("duplicate the display", result))?;
                return Ok(Output { adapter, output });
            }
        }
    }
    Err(OpenFailure::Fallback(format!(
        "DXGI has no output for {display}"
    )))
}

fn create_device(api: &Api, adapter: &Com) -> Result<(Com, Com), HRESULT> {
    let (mut device, mut context) = (null_mut(), null_mut());
    let mut level = 0;
    let result = unsafe {
        (api.create_device)(
            adapter.raw(),
            D3D_DRIVER_TYPE_UNKNOWN,
            null_mut(),
            0,
            null(),
            0,
            D3D11_SDK_VERSION,
            &mut device,
            &mut level,
            &mut context,
        )
    };
    check(result)?;
    Ok((Com::take(device)?, Com::take(context)?))
}

#[derive(Default)]
struct Pointer {
    visible: bool,
    x: i32,
    y: i32,
    shape: Option<PointerShape>,
}

pub struct DxgiCapture {
    api: &'static Api,
    display: String,
    cursor: bool,
    duplication: Option<Duplication>,
    /// The last desktop image, upright and without padding.
    desktop: Vec<u8>,
    size: Option<(u32, u32)>,
    pointer: Pointer,
    shape_buffer: Vec<u8>,
    delivered: bool,
}

impl DxgiCapture {
    pub fn open(display: &str, cursor: bool) -> Result<Self, OpenFailure> {
        let api = api()
            .ok_or_else(|| OpenFailure::Fallback("dxgi.dll or d3d11.dll is missing".into()))?;
        let duplication = Duplication::open(api, display)?;
        Ok(Self {
            api,
            display: display.into(),
            cursor,
            duplication: Some(duplication),
            desktop: Vec::new(),
            size: None,
            pointer: Pointer::default(),
            shape_buffer: Vec::new(),
            delivered: false,
        })
    }

    /// Waits until `deadline` for the next duplicated frame and takes what
    /// it carries. True when the picture a viewer sees changed.
    fn acquire(&mut self, deadline: Instant) -> Result<bool, HRESULT> {
        let Some(duplication) = self.duplication.as_mut() else {
            return Ok(false);
        };
        type Acquire = unsafe extern "system" fn(
            *mut c_void,
            u32,
            *mut FrameInfo,
            *mut *mut c_void,
        ) -> HRESULT;
        type Release = unsafe extern "system" fn(*mut c_void) -> HRESULT;
        let acquire: Acquire = unsafe {
            duplication
                .duplication
                .method(slot::DUPLICATION_ACQUIRE_NEXT_FRAME)
        };
        let release: Release = unsafe {
            duplication
                .duplication
                .method(slot::DUPLICATION_RELEASE_FRAME)
        };
        let mut info: FrameInfo = zeroed();
        let mut resource = null_mut();
        let wait = deadline.saturating_duration_since(Instant::now());
        let millis = wait.as_millis().min(u128::from(u32::MAX)) as u32;
        check(unsafe {
            acquire(
                duplication.duplication.raw(),
                millis,
                &mut info,
                &mut resource,
            )
        })?;
        let taken = Com::take(resource).and_then(|resource| {
            let mut changed = false;
            if info.last_present_time != 0
                && let Some(size) = duplication.take_image(&resource, &mut self.desktop)?
            {
                self.size = Some(size);
                changed = true;
            }
            if info.last_mouse_update_time != 0 {
                let visible = info.pointer.visible != 0;
                let (x, y) = (info.pointer.position.x, info.pointer.position.y);
                let moved = visible != self.pointer.visible
                    || (visible && (x, y) != (self.pointer.x, self.pointer.y));
                self.pointer.visible = visible;
                self.pointer.x = x;
                self.pointer.y = y;
                changed |= self.cursor && moved;
            }
            if info.pointer_shape_buffer_size > 0
                && pointer_shape(
                    duplication,
                    info.pointer_shape_buffer_size,
                    &mut self.shape_buffer,
                    &mut self.pointer,
                )
            {
                changed |= self.cursor && self.pointer.visible;
            }
            Ok(changed)
        });
        // A desktop switch can surface here first; the caller recovers.
        check(unsafe { release(duplication.duplication.raw()) })?;
        taken
    }

    /// Finishes a readback left from an earlier call, or acquires the next
    /// frame and reads its image.
    fn step(&mut self, deadline: Instant) -> Result<bool, HRESULT> {
        let Some(pending) = self.duplication.as_ref().map(|d| d.pending) else {
            return Ok(false);
        };
        let mut changed = !pending && self.acquire(deadline)?;
        let Some(duplication) = self.duplication.as_mut() else {
            return Ok(changed);
        };
        if let Some(size) = duplication.read(&mut self.desktop, deadline)? {
            self.size = Some(size);
            changed = true;
        }
        // Until the pixels arrive, a pointer change would land on the old desktop.
        Ok(changed && !duplication.pending)
    }

    fn compose(&self) -> Option<Frame> {
        let (width, height) = self.size?;
        let mut frame = Frame {
            width,
            height,
            stride: width as usize * 4,
            format: PixelFormat::Bgrx8,
            data: self.desktop.clone(),
        };
        if self.cursor
            && self.pointer.visible
            && let Some(shape) = &self.pointer.shape
        {
            draw_pointer(&mut frame, shape, self.pointer.x, self.pointer.y);
        }
        Some(frame)
    }

    /// DXGI sends no image until something is drawn, so a still desktop
    /// starts from a GDI copy.
    fn seed(&mut self) -> Result<(), ScreenError> {
        input::reachable()?;
        let area = displays::find(&self.display)?.area;
        let frame = gdi::grab(area, false)?;
        // An older copy still on the GPU must not replace this one.
        if let Some(duplication) = self.duplication.as_mut() {
            duplication.pending = false;
        }
        self.desktop = frame.data;
        self.size = Some((frame.width, frame.height));
        Ok(())
    }
}

impl Capture for DxgiCapture {
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, ScreenError> {
        let deadline = Instant::now() + timeout;
        let mut changed = false;
        // A copy made before the last call returned may predate a desktop switch.
        if self.duplication.as_ref().is_some_and(|d| d.pending) {
            input::reachable()?;
        }
        loop {
            if self.duplication.is_none() {
                self.duplication = Some(Duplication::open(self.api, &self.display).map_err(
                    |failure| match failure {
                        // The crate opens the capture again, and then picks GDI.
                        OpenFailure::Fallback(reason) => ScreenError::Other(reason),
                        OpenFailure::Error(error) => error,
                    },
                )?);
            }
            let step = self.step(deadline);
            match step {
                Ok(update) => changed |= update,
                Err(result) if result as u32 == DXGI_ERROR_WAIT_TIMEOUT => break,
                Err(result) => match logic::classify(result) {
                    Failure::Lost => {
                        // A mode change or the secure desktop; duplicate again.
                        input::reachable()?;
                        self.duplication = None;
                        self.size = None;
                    }
                    _ => return Err(duplication_error("capture the display", result)),
                },
            }
            if changed || Instant::now() >= deadline {
                break;
            }
        }
        if self.delivered && !changed {
            return Ok(None);
        }
        if self.size.is_none() {
            self.seed()?;
        }
        self.delivered = true;
        Ok(self.compose())
    }
}

/// Reads the new pointer shape into `pointer`. False when it could not.
fn pointer_shape(
    duplication: &Duplication,
    size: u32,
    buffer: &mut Vec<u8>,
    pointer: &mut Pointer,
) -> bool {
    type GetShape = unsafe extern "system" fn(
        *mut c_void,
        u32,
        *mut c_void,
        *mut u32,
        *mut PointerShapeInfo,
    ) -> HRESULT;
    let get_shape: GetShape = unsafe {
        duplication
            .duplication
            .method(slot::DUPLICATION_GET_FRAME_POINTER_SHAPE)
    };
    buffer.resize(size as usize, 0);
    let mut required = 0;
    let mut info: PointerShapeInfo = zeroed();
    let result = unsafe {
        get_shape(
            duplication.duplication.raw(),
            size,
            buffer.as_mut_ptr().cast(),
            &mut required,
            &mut info,
        )
    };
    if check(result).is_err() {
        return false;
    }
    buffer.truncate(required as usize);
    pointer.shape = Some(PointerShape {
        kind: info.kind,
        width: info.width,
        height: info.height,
        pitch: info.pitch,
        data: buffer.clone(),
    });
    true
}

const _: () = assert!(size_of::<FrameInfo>() == 48);
const _: () = assert!(size_of::<Texture2dDesc>() == 44);
