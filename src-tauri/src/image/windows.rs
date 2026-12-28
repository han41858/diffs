use super::READ_ERROR;
use crate::selected_file::path::is_local_volume;
pub(crate) use crate::selected_file::path::valid_name;
use std::{
    fs::File,
    io,
    mem::{size_of, MaybeUninit},
    os::windows::{
        fs::MetadataExt,
        io::{AsRawHandle, FromRawHandle, RawHandle},
    },
    path::Path,
    ptr,
};

const FILE_READ_DATA: u32 = 0x0001;
const FILE_TRAVERSE: u32 = 0x0020;
const FILE_READ_ATTRIBUTES: u32 = 0x0080;
const SYNCHRONIZE: u32 = 0x0010_0000;
const FILE_SHARE_READ: u32 = 0x0001;
const FILE_SHARE_WRITE: u32 = 0x0002;
const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0020;
const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const OBJ_CASE_INSENSITIVE: u32 = 0x0040;
const OBJ_DONT_REPARSE: u32 = 0x1000;
const FILE_TYPE_DISK: u32 = 0x0001;
const FILE_ATTRIBUTE_DEVICE: u32 = 0x0040;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *mut u16,
}

#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root_directory: RawHandle,
    object_name: *mut UnicodeString,
    attributes: u32,
    security_descriptor: *mut std::ffi::c_void,
    security_quality_of_service: *mut std::ffi::c_void,
}

#[repr(C)]
struct IoStatusBlock {
    // The native NTSTATUS / PVOID union has pointer size and alignment.
    status_or_pointer: usize,
    information: usize,
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtCreateFile(
        handle: *mut RawHandle,
        desired_access: u32,
        object_attributes: *mut ObjectAttributes,
        io_status: *mut IoStatusBlock,
        allocation_size: *const i64,
        file_attributes: u32,
        share_access: u32,
        disposition: u32,
        options: u32,
        ea: *const u8,
        ea_length: u32,
    ) -> i32;
    fn RtlNtStatusToDosError(status: i32) -> u32;
}

pub(crate) fn nt_error(status: i32) -> io::Error {
    // SAFETY: this conversion accepts any NTSTATUS value.
    io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32)
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn QueryDosDeviceW(device_name: *const u16, target: *mut u16, capacity: u32) -> u32;
    fn GetFileType(handle: RawHandle) -> u32;
}

pub(super) fn split_file_path(path: &Path) -> Option<(&Path, &str)> {
    // Path::parent uses components, which can discard dot components before validation.
    let raw = path.to_str()?;
    let (root, key) = raw.split_at(raw.rfind(std::path::is_separator)? + 1);
    Some((Path::new(root), key))
}

pub(crate) fn dos_target(drive: u8) -> io::Result<String> {
    let device = [u16::from(drive.to_ascii_uppercase()), u16::from(b':'), 0];
    let mut targets = [0u16; 1024];
    // SAFETY: device is NUL-terminated; targets is writable for the supplied UTF-16 capacity.
    let len =
        unsafe { QueryDosDeviceW(device.as_ptr(), targets.as_mut_ptr(), targets.len() as u32) };
    if len == 0 {
        return Err(io::Error::last_os_error());
    }
    // The first string is the current mapping; later strings can be prior mappings.
    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
    let result = targets.get(..len as usize).ok_or_else(invalid)?;
    let end = result
        .iter()
        .position(|&unit| unit == 0)
        .ok_or_else(invalid)?;
    String::from_utf16(&result[..end]).map_err(|_| invalid())
}

pub(crate) fn volume_root(drive: u8) -> Result<String, String> {
    let target = dos_target(drive).map_err(|_| READ_ERROR)?;
    // Use the volume itself, not the drive letter, and never admit network or SUBST here.
    if !is_local_volume(&target) {
        return Err(READ_ERROR.into());
    }
    Ok(format!("{target}\\"))
}

pub(crate) fn open_at(
    parent: Option<&File>,
    name: &str,
    directory: bool,
    allow_delete: bool,
) -> io::Result<File> {
    open_at_with_listing(parent, name, directory, allow_delete, false)
}

pub(crate) fn open_at_with_listing(
    parent: Option<&File>,
    name: &str,
    directory: bool,
    allow_delete: bool,
    list: bool,
) -> io::Result<File> {
    open_relative(parent, name, directory, allow_delete, list, Access::Read)
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Access {
    Read,
    Create,
    Remove,
    Rename,
    Verify,
}

pub(crate) fn open_relative(
    parent: Option<&File>,
    name: &str,
    directory: bool,
    allow_delete: bool,
    list: bool,
    mode: Access,
) -> io::Result<File> {
    if mode != Access::Read && (parent.is_none() || !valid_name(name)) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
    let mut wide: Vec<u16> = name.encode_utf16().collect();
    let length = u16::try_from(wide.len() * size_of::<u16>()).map_err(|_| invalid())?;
    let mut name = UnicodeString {
        length,
        maximum_length: length,
        buffer: wide.as_mut_ptr(),
    };
    let mut attributes = ObjectAttributes {
        length: size_of::<ObjectAttributes>() as u32,
        root_directory: parent.map_or(ptr::null_mut(), |dir| dir.as_raw_handle()),
        object_name: &mut name,
        attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        security_descriptor: ptr::null_mut(),
        security_quality_of_service: ptr::null_mut(),
    };
    let mut handle = ptr::null_mut();
    let mut io_status = MaybeUninit::<IoStatusBlock>::uninit();
    let access = if directory {
        // FILE_LIST_DIRECTORY and FILE_READ_DATA share the same access bit.
        FILE_TRAVERSE | if list { FILE_READ_DATA } else { 0 }
    } else if mode == Access::Rename {
        0
    } else {
        FILE_READ_DATA
    };
    const DELETE: u32 = 0x10000;
    const WRITE_ATTRIBUTES: u32 = 0x100;
    const WRITE_DATA: u32 = 2;
    const FILE_OPEN: u32 = 1;
    const FILE_CREATE: u32 = 2;
    let extra = match mode {
        Access::Create if directory => WRITE_ATTRIBUTES,
        Access::Create => WRITE_ATTRIBUTES | WRITE_DATA | DELETE,
        Access::Remove | Access::Rename => DELETE,
        _ => 0,
    };
    let sharing = match mode {
        Access::Create if !directory => FILE_SHARE_READ,
        Access::Remove | Access::Rename | Access::Verify => FILE_SHARE_READ,
        _ => FILE_SHARE_READ | FILE_SHARE_WRITE | if allow_delete { 4 } else { 0 },
    };
    let (disposition, kind) = if mode == Access::Create {
        (FILE_CREATE, if directory { 1 } else { 0x40 })
    } else {
        (FILE_OPEN, 0)
    };
    // SAFETY: the counted name, borrowed parent and output storage live through
    // synchronous I/O. FILE_CREATE never truncates or opens an existing entry.
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            access | extra | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            &mut attributes,
            io_status.as_mut_ptr(),
            ptr::null(),
            0,
            sharing,
            disposition,
            FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT | kind,
            ptr::null(),
            0,
        )
    };
    if status < 0 {
        return Err(nt_error(status));
    }
    if handle.is_null() {
        return Err(invalid());
    }
    // SAFETY: successful NtCreateFile transfers one owned handle. File now closes it
    // exactly once, including when one of the checks below fails.
    let file = unsafe { File::from_raw_handle(handle) };
    // SAFETY: the File keeps this borrowed handle live for GetFileType.
    if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK {
        return Err(invalid());
    }
    let info = file.metadata()?;
    if info.file_attributes() & (FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_REPARSE_POINT) != 0
        || info.is_dir() != directory
    {
        return Err(invalid());
    }
    Ok(file)
}

pub(super) fn open(root: &Path, key: &str) -> Result<File, String> {
    let raw = root.to_str().ok_or(READ_ERROR)?;
    let (dos, verbatim) = raw
        .strip_prefix(r"\\?\")
        .map_or((raw, false), |path| (path, true));
    let separator = |c| c == '\\' || (!verbatim && c == '/');
    let &[drive, b':', slash, ..] = dos.as_bytes() else {
        return Err(READ_ERROR.into());
    };
    if !drive.is_ascii_alphabetic() || !separator(char::from(slash)) {
        return Err(READ_ERROR.into());
    }
    let names: Vec<_> = dos[3..]
        .split_terminator(separator)
        .chain(key.split('/'))
        .collect();
    if !names.iter().all(|name| valid_name(name)) {
        return Err(READ_ERROR.into());
    }
    let (file, dirs) = names.split_last().ok_or(READ_ERROR)?;
    let mut dir = open_at(None, &volume_root(drive)?, true, false).map_err(|_| READ_ERROR)?;
    // Keep every ancestor open without delete sharing until the leaf is open.
    // Each lookup is a single name relative to a checked parent, never a reopened path.
    let mut ancestors = Vec::with_capacity(dirs.len());
    for name in dirs {
        let next = open_at(Some(&dir), name, true, false).map_err(|_| READ_ERROR)?;
        ancestors.push(dir);
        dir = next;
    }
    open_at(Some(&dir), file, false, false).map_err(|_| READ_ERROR.into())
}
