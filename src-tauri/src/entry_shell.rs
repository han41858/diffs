use std::{io, path::Path};

#[cfg(target_os = "macos")]
pub fn show(path: &Path, reveal: bool) -> io::Result<()> {
    let mut command = std::process::Command::new("/usr/bin/open");
    if reveal {
        command.arg("-R");
    }
    let result = command.arg("--").arg(path).output()?;
    if !result.status.success() {
        let detail = String::from_utf8_lossy(&result.stderr);
        return Err(io::Error::other(format!(
            "macOS에서 요청을 처리하지 못했습니다 ({}): {}",
            result.status,
            detail.trim()
        )));
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn show(_: &Path, _: bool) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "이 운영체제에서는 기본 프로그램 열기와 파일 관리자에서 보기를 지원하지 않습니다.",
    ))
}

#[cfg(windows)]
pub use windows_shell::show;

#[cfg(windows)]
mod windows_shell {
    use super::{io, Path};
    use std::{
        ffi::c_void,
        os::windows::ffi::OsStrExt,
        path::{Component, PathBuf, Prefix},
        ptr::{null, null_mut},
    };

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(
            window: *mut c_void,
            verb: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> isize;
        fn SHParseDisplayName(
            name: *const u16,
            context: *mut c_void,
            item: *mut *mut c_void,
            mask: u32,
            attributes: *mut u32,
        ) -> i32;
        fn SHOpenFolderAndSelectItems(
            item: *const c_void,
            count: u32,
            children: *const *const c_void,
            flags: u32,
        ) -> i32;
    }

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, mode: u32) -> i32;
        fn CoUninitialize();
        fn CoTaskMemFree(memory: *mut c_void);
    }

    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            // SAFETY: the guard is created only after successful initialization on this thread.
            unsafe { CoUninitialize() }
        }
    }

    fn check_hresult(status: i32) -> io::Result<()> {
        if status < 0 {
            return Err(io::Error::other(format!(
                "Windows 셸 요청 실패 (HRESULT 0x{:08X})",
                status as u32
            )));
        }
        Ok(())
    }

    pub fn show(path: &Path, reveal: bool) -> io::Result<()> {
        // The comparison checked the components. Use the local DOS spelling for the shell.
        let mut components = path.components();
        let Some(Component::Prefix(prefix)) = components.next() else {
            return Err(io::Error::other("로컬 드라이브 경로가 필요합니다."));
        };
        let (Prefix::Disk(drive) | Prefix::VerbatimDisk(drive)) = prefix.kind() else {
            return Err(io::Error::other("로컬 드라이브 경로가 필요합니다."));
        };
        if components.next() != Some(Component::RootDir) {
            return Err(io::Error::other("절대 경로가 필요합니다."));
        }
        let mut local = PathBuf::from(format!("{}:\\", char::from(drive)));
        local.push(components.as_path());
        let path: Vec<u16> = local.as_os_str().encode_wide().chain([0]).collect();
        std::thread::Builder::new()
            .spawn(move || run(&path, reveal))?
            .join()
            .map_err(|_| io::Error::other("Windows 셸 요청이 중단되었습니다."))?
    }

    fn run(path: &[u16], reveal: bool) -> io::Result<()> {
        // SAFETY: use a dedicated STA. The validated, NUL-terminated path is an
        // API argument, not a command line. The PIDL is freed with the COM allocator.
        unsafe {
            check_hresult(CoInitializeEx(null_mut(), 2))?;
            let _apartment = Apartment;
            if reveal {
                let mut item = null_mut();
                check_hresult(SHParseDisplayName(
                    path.as_ptr(),
                    null_mut(),
                    &mut item,
                    0,
                    null_mut(),
                ))?;
                if item.is_null() {
                    return Err(io::Error::other("탐색기 항목을 찾을 수 없습니다."));
                }
                let result = SHOpenFolderAndSelectItems(item, 0, null(), 0);
                CoTaskMemFree(item);
                check_hresult(result)
            } else {
                let verb: Vec<u16> = "open".encode_utf16().chain([0]).collect();
                let result = ShellExecuteW(
                    null_mut(),
                    verb.as_ptr(),
                    path.as_ptr(),
                    null(),
                    null(),
                    1,
                );
                if result <= 32 {
                    let reason = match result {
                        2 | 3 => "파일이나 경로를 찾을 수 없습니다.",
                        5 => "파일을 열 권한이 없습니다.",
                        27 | 31 => "연결된 기본 프로그램을 사용할 수 없습니다.",
                        _ => "Windows 셸에서 파일을 열지 못했습니다.",
                    };
                    return Err(io::Error::other(format!("{reason} ({result})")));
                }
                Ok(())
            }
        }
    }
}
