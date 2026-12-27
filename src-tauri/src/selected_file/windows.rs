use super::path::{verify_physical, Error, SharePath};
use crate::image::platform::{dos_target, nt_error, open_at_with_listing};
use std::{
    fs::File,
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, RawHandle},
};

#[repr(C)]
struct IoStatusBlock {
    status_or_pointer: usize,
    information: usize,
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtQueryInformationFile(
        file: RawHandle,
        status: *mut IoStatusBlock,
        buffer: *mut std::ffi::c_void,
        size: u32,
        class: u32,
    ) -> i32;
}

#[link(name = "mpr")]
unsafe extern "system" {
    fn WNetGetConnectionW(local: *const u16, remote: *mut u16, len: *mut u32) -> u32;
}

pub(super) fn query(drive: u8) -> Result<String, Error> {
    match dos_target(drive) {
        Ok(target) => Ok(target),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // A remembered, disconnected drive can lack a DOS link. Query its
            // status only; never connect it or use WNet as a source of targets.
            let name = [u16::from(drive), u16::from(b':'), 0];
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            // SAFETY: name is terminated and buf has len writable UTF-16 units.
            match unsafe { WNetGetConnectionW(name.as_ptr(), buf.as_mut_ptr(), &mut len) } {
                0 | 234 | 1201 | 1222 => Err(Error::Connection),
                _ => Err(Error::Drive),
            }
        }
        Err(_) => Err(Error::Drive),
    }
}

pub(super) fn physical_name(file: &File) -> Result<String, Error> {
    // FileNetworkPhysicalNameInformation reports the SMB redirector's actual
    // server/share, including a DFS referral's destination. A provider that
    // cannot report a physical name is not accepted.
    const FILE_NETWORK_PHYSICAL_NAME_INFORMATION: u32 = 49;
    let mut info = vec![0u32; 16_384];
    let mut status = IoStatusBlock {
        status_or_pointer: 0,
        information: 0,
    };
    let capacity = info.len() * size_of::<u32>();
    // SAFETY: the file is open for synchronous I/O, the status block is live,
    // and the aligned output buffer is initialized and writable for capacity bytes.
    let result = unsafe {
        NtQueryInformationFile(
            file.as_raw_handle(),
            &mut status,
            info.as_mut_ptr().cast(),
            capacity as u32,
            FILE_NETWORK_PHYSICAL_NAME_INFORMATION,
        )
    };
    if result < 0 {
        return Err(Error::from_io(nt_error(result)));
    }
    let len = info[0] as usize;
    if len == 0
        || len % 2 != 0
        || status.information > capacity
        || len + size_of::<u32>() > status.information
    {
        return Err(Error::Invalid);
    }
    // SAFETY: FileName begins after the ULONG length, is UTF-16 aligned, and
    // the checks above bound the slice to the initialized allocation.
    let units = unsafe { std::slice::from_raw_parts(info.as_ptr().add(1).cast::<u16>(), len / 2) };
    String::from_utf16(units).map_err(|_| Error::Invalid)
}

pub(super) fn open_checked(
    parent: Option<&File>,
    name: &str,
    directory: bool,
    expected: &str,
    list: bool,
    allow_delete: bool,
) -> Result<File, Error> {
    let file = open_at_with_listing(parent, name, directory, allow_delete, list)
        .map_err(Error::from_io)?;
    verify_physical(&physical_name(&file)?, expected, directory)?;
    Ok(file)
}

pub(super) fn pin(path: &SharePath) -> Result<File, Error> {
    path.pin(query, |parent, name, directory, expected| {
        // Ancestors disallow delete sharing during traversal. The pinned leaf
        // itself can be renamed or removed without redirecting the open handle.
        open_checked(parent, name, directory, expected, false, !directory)
    })
}

pub(super) fn pin_folder(path: &SharePath, list: bool) -> Result<Vec<File>, Error> {
    path.pin_chain(true, query, |parent, name, directory, expected, leaf| {
        open_checked(parent, name, directory, expected, list && leaf, false)
    })
}
