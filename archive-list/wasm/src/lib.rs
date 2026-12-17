//! mise's archive reader as a WebAssembly module with a plain C ABI, so the
//! build needs only rustup's `wasm32-unknown-unknown` target (no
//! wasm-bindgen). `src/archive-list/wasm.ts` is the JavaScript side.
//!
//! Strings and byte arrays go in through memory from [`alloc`], and each call
//! that returns text leaves it in a buffer read with [`result_ptr`] and the
//! returned length. An artifact is listed as it downloads: [`start`], then
//! [`feed`] for each chunk, then [`finish`]. One instance serves one
//! artifact: the Worker makes a new one per job.

use std::cell::RefCell;

use mise_archive_list::{Format, Lister, allowed_url, registry_hosts};
use serde_json::json;

/// The artifact being listed.
enum Listing {
    Started(Lister),
    /// A format this reader does not know, reported by [`finish`].
    UnknownFormat(String),
}

thread_local! {
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static LISTING: RefCell<Option<Listing>> = const { RefCell::new(None) };
}

/// `len` zeroed bytes for the caller to fill; free them with [`dealloc`].
#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast()
}

/// Frees `len` bytes from [`alloc`].
///
/// # Safety
///
/// `ptr` and `len` must come from one [`alloc`] call, freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) });
}

/// Where the text of the last call that returned a length starts.
#[unsafe(no_mangle)]
pub extern "C" fn result_ptr() -> *const u8 {
    RESULT.with_borrow(Vec::as_ptr)
}

fn set_result(text: String) -> usize {
    RESULT.with_borrow_mut(|result| {
        *result = text.into_bytes();
        result.len()
    })
}

unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    }
}

unsafe fn text<'a>(ptr: *const u8, len: usize) -> &'a str {
    std::str::from_utf8(unsafe { bytes(ptr, len) }).unwrap_or_default()
}

/// Starts listing an artifact read as the format named at `format`, whose
/// sha256 should be the hex at `sha256`. `size` is its length when known (a
/// Content-Length), else negative. Replaces an artifact already started.
///
/// # Safety
///
/// Each pointer and length must describe memory from [`alloc`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn start(
    format: *const u8,
    format_len: usize,
    sha256: *const u8,
    sha256_len: usize,
    size: f64,
) {
    let format_name = unsafe { text(format, format_len) };
    let listing = match Format::from_name(format_name) {
        Some(format) => {
            // A Content-Length is a whole number well within f64's range.
            let size = (size >= 0.0).then_some(size as u64);
            Listing::Started(Lister::new(
                format,
                unsafe { text(sha256, sha256_len) },
                size,
            ))
        }
        None => Listing::UnknownFormat(format_name.to_string()),
    };
    LISTING.set(Some(listing));
}

/// Feeds the next `len` bytes of the artifact, at `data`. The memory can be
/// reused for the next chunk once this returns.
///
/// # Safety
///
/// The pointer and length must describe memory from [`alloc`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn feed(data: *const u8, len: usize) {
    let chunk = unsafe { bytes(data, len) };
    LISTING.with_borrow_mut(|listing| {
        if let Some(Listing::Started(lister)) = listing {
            lister.feed(chunk);
        }
    });
}

/// Ends the artifact [`start`] began and lists it. The result is JSON:
/// `{"ok": <list>}` or `{"error": {"kind": ..., "message": ...}}`, with the
/// kinds of `mise_archive_list::Error::kind`. A checksum that does not match
/// is reported before anything else.
#[unsafe(no_mangle)]
pub extern "C" fn finish() -> usize {
    let error = |kind: &str, message: String| json!({"error": {"kind": kind, "message": message}});
    let result = match LISTING.take() {
        Some(Listing::Started(lister)) => match lister.finish() {
            Ok(list) => json!({ "ok": list }),
            Err(err) => error(err.kind(), err.to_string()),
        },
        Some(Listing::UnknownFormat(name)) => error("unsupported", format!("format {name:?}")),
        None => error("invalid", "no artifact was started".to_string()),
    };
    set_result(result.to_string())
}

/// The download hosts of the aqua `registry.yml` at `yaml`, as a JSON array.
///
/// # Safety
///
/// The pointer and length must describe memory from [`alloc`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn hosts(yaml: *const u8, yaml_len: usize) -> usize {
    let hosts = registry_hosts(unsafe { text(yaml, yaml_len) });
    set_result(json!(hosts).to_string())
}

/// 1 when mise would ask about the artifact at `url` given the hosts in the
/// JSON array at `hosts`, else 0. Tests compare it with the Worker's check.
///
/// # Safety
///
/// Each pointer and length must describe memory from [`alloc`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn allowed(
    url: *const u8,
    url_len: usize,
    hosts: *const u8,
    hosts_len: usize,
) -> u32 {
    let hosts: Vec<String> =
        serde_json::from_slice(unsafe { bytes(hosts, hosts_len) }).unwrap_or_default();
    u32::from(allowed_url(unsafe { text(url, url_len) }, &hosts))
}
