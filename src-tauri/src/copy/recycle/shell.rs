use super::Target;
use std::{
    io,
    os::windows::ffi::OsStrExt,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use windows::Win32::{
    Foundation::{E_ABORT, S_OK},
    System::Com::*,
    UI::Shell::*,
};
use windows_core::{implement, Ref, Result, HRESULT, PCWSTR};

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: this guard is local to the thread that successfully initialized COM.
        unsafe { CoUninitialize() };
    }
}

pub(super) fn volume_trash_available(drive: u8) -> bool {
    let root = [u16::from(drive), u16::from(b':'), u16::from(b'\\'), 0];
    let mut info = SHQUERYRBINFO {
        cbSize: std::mem::size_of::<SHQUERYRBINFO>() as u32,
        ..Default::default()
    };
    // SAFETY: the drive root is NUL-terminated and the initialized output lives
    // through this read-only Shell query.
    unsafe { SHQueryRecycleBinW(PCWSTR(root.as_ptr()), &mut info) }.is_ok()
}

pub(super) fn send(target: &Target<'_>) -> io::Result<()> {
    // Shell file operations require an STA. Don't change the Tauri worker's apartment.
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .spawn_scoped(scope, || run(target))?
            .join()
            .map_err(|_| io::Error::other("휴지통 작업이 중단되었습니다."))?
    })
}

fn run(target: &Target<'_>) -> io::Result<()> {
    let path: Vec<u16> = target.path.as_os_str().encode_wide().chain([0]).collect();
    let recycled = Arc::new(AtomicBool::new(false));
    // SAFETY: all COM objects are created and released inside this STA, the
    // validated filesystem path is NUL terminated and lives through the call.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(io::Error::other)?;
        let _apartment = Apartment;
        let operation: IFileOperation =
            CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)
                .map_err(io::Error::other)?;
        let item: IShellItem =
            SHCreateItemFromParsingName(PCWSTR(path.as_ptr()), None).map_err(io::Error::other)?;
        let sink: IFileOperationProgressSink = Sink {
            recycled: recycled.clone(),
            path: target.path.clone(),
            directory: target.directory,
            expected: target.expected.to_owned(),
        }
        .into();
        operation
            .SetOperationFlags(
                FOFX_RECYCLEONDELETE
                    | FOFX_EARLYFAILURE
                    | FOF_NOERRORUI
                    | FOF_SILENT
                    | FOF_WANTNUKEWARNING,
            )
            .map_err(io::Error::other)?;
        operation
            .DeleteItem(&item, &sink)
            .map_err(io::Error::other)?;
        target.check()?;
        operation.PerformOperations().map_err(io::Error::other)?;
        if operation
            .GetAnyOperationsAborted()
            .map_err(io::Error::other)?
            .as_bool()
            || !recycled.load(Ordering::Acquire)
        {
            return Err(io::Error::other(
                "휴지통 이동이 취소되었거나 확인되지 않았습니다.",
            ));
        }
    }
    Ok(())
}

#[implement(IFileOperationProgressSink)]
struct Sink {
    recycled: Arc<AtomicBool>,
    path: std::path::PathBuf,
    directory: bool,
    expected: String,
}

fn require_recycle(flags: u32) -> Result<()> {
    if flags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 == 0 {
        return Err(E_ABORT.into());
    }
    Ok(())
}

#[test]
fn rejects_permanent_delete_and_accepts_recycle_flag() {
    assert!(require_recycle(0).is_err());
    assert!(require_recycle(1).is_err());
    assert!(require_recycle(TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32).is_ok());
}

#[allow(non_snake_case)]
impl IFileOperationProgressSink_Impl for Sink_Impl {
    fn PreDeleteItem(&self, flags: u32, _: Ref<IShellItem>) -> Result<()> {
        // Veto permanent deletion, including retries without the recycle flag.
        require_recycle(flags)?;
        Target {
            path: self.path.clone(),
            directory: self.directory,
            expected: &self.expected,
        }
        .check()
        .map_err(|_| E_ABORT.into())
    }
    fn PostDeleteItem(
        &self,
        flags: u32,
        _: Ref<IShellItem>,
        hr: HRESULT,
        new_item: Ref<IShellItem>,
    ) -> Result<()> {
        self.recycled.store(
            hr == S_OK
                && flags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 != 0
                && !new_item.is_null(),
            Ordering::Release,
        );
        Ok(())
    }
    fn StartOperations(&self) -> Result<()> {
        Ok(())
    }
    fn FinishOperations(&self, hr: HRESULT) -> Result<()> {
        hr.ok()
    }
    fn UpdateProgress(&self, _: u32, _: u32) -> Result<()> {
        Ok(())
    }
    fn ResetTimer(&self) -> Result<()> {
        Ok(())
    }
    fn PauseTimer(&self) -> Result<()> {
        Ok(())
    }
    fn ResumeTimer(&self) -> Result<()> {
        Ok(())
    }
    fn PreRenameItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> Result<()> {
        Err(E_ABORT.into())
    }
    fn PostRenameItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn PreMoveItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
    ) -> Result<()> {
        Err(E_ABORT.into())
    }
    fn PostMoveItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn PreCopyItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
    ) -> Result<()> {
        Err(E_ABORT.into())
    }
    fn PostCopyItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn PreNewItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> Result<()> {
        Err(E_ABORT.into())
    }
    fn PostNewItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: &PCWSTR,
        _: u32,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
}
