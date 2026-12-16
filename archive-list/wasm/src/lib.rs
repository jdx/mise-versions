//! mise's archive reader as a WebAssembly module with a plain C ABI, so the
//! build needs only rustup's `wasm32-unknown-unknown` target (no
//! wasm-bindgen). `src/archive-list/wasm.ts` is the JavaScript side.
//!
//! Strings and byte arrays go in through memory from [`alloc`], and each call
//! that returns text leaves it in a buffer read with [`result_ptr`] and the
//! returned length. One instance serves one artifact: the Worker makes a new
//! one per job, so the memory of a large artifact is not kept.

use std::cell::RefCell;

use mise_archive_list::{Format, allowed_url, list_checked, registry_hosts};
use serde_json::json;

thread_local! {
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// `len` zeroed bytes for the caller to fill; free them with [`dealloc`].
#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast()
}

/// Resizes `len` bytes from [`alloc`] (or `grow`) to `new_len`, keeping their
/// contents, and returns where they now are. The allocation is the last one
/// made while a body is read, so it usually grows in place.
///
/// # Safety
///
/// `ptr` and `len` must come from one [`alloc`] or `grow` call, not used
/// again after this one.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn grow(ptr: *mut u8, len: usize, new_len: usize) -> *mut u8 {
    let mut bytes =
        unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) }.into_vec();
    bytes.reserve_exact(new_len.saturating_sub(len));
    bytes.resize(new_len, 0);
    Box::into_raw(bytes.into_boxed_slice()).cast()
}

/// Frees `len` bytes from [`alloc`].
///
/// # Safety
///
/// `ptr` and `len` must come from one [`alloc`] or [`grow`] call, freed once.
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

/// Lists the artifact at `data` read as the format named at `format`, after
/// checking its sha256 against the hex at `sha256`. The result is JSON:
/// `{"ok": <list>}` or `{"error": {"kind": ..., "message": ...}}`, with the
/// kinds of `mise_archive_list::Error::kind`.
///
/// # Safety
///
/// Each pointer and length must describe memory from [`alloc`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn list(
    format: *const u8,
    format_len: usize,
    data: *const u8,
    data_len: usize,
    sha256: *const u8,
    sha256_len: usize,
) -> usize {
    let format_name = unsafe { text(format, format_len) };
    let result = match Format::from_name(format_name) {
        None => {
            json!({"error": {"kind": "unsupported", "message": format!("format {format_name:?}")}})
        }
        Some(format) => match list_checked(format, unsafe { bytes(data, data_len) }, unsafe {
            text(sha256, sha256_len)
        }) {
            Ok(list) => json!({ "ok": list }),
            Err(err) => json!({"error": {"kind": err.kind(), "message": err.to_string()}}),
        },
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
