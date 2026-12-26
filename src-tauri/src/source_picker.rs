//! Native file-open dialog with a second action for the current folder.
use std::{cell::RefCell, rc::Rc};
use windows::Win32::{
    Foundation::{ERROR_CANCELLED, HWND, S_OK},
    System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    },
    UI::Shell::*,
};
use windows_core::{implement, w, Interface, Ref, Result, BOOL};

const CURRENT_FOLDER: u32 = 101;

#[implement(IFileDialogEvents, IFileDialogControlEvents)]
struct Events {
    folder: Rc<RefCell<Option<IShellItem>>>,
}

impl IFileDialogControlEvents_Impl for Events_Impl {
    fn OnButtonClicked(&self, controls: Ref<IFileDialogCustomize>, id: u32) -> Result<()> {
        if id == CURRENT_FOLDER {
            let dialog: IFileDialog = controls.ok()?.cast()?;
            // The address bar, not a highlighted child, identifies this folder.
            unsafe {
                let folder = dialog.GetFolder()?;
                dialog.Close(S_OK)?;
                self.folder.replace(Some(folder));
            }
        }
        Ok(())
    }
    fn OnItemSelected(&self, _: Ref<IFileDialogCustomize>, _: u32, _: u32) -> Result<()> {
        Ok(())
    }
    fn OnCheckButtonToggled(&self, _: Ref<IFileDialogCustomize>, _: u32, _: BOOL) -> Result<()> {
        Ok(())
    }
    fn OnControlActivating(&self, _: Ref<IFileDialogCustomize>, _: u32) -> Result<()> {
        Ok(())
    }
}

// Advise takes IFileDialogEvents and queries that sink for control events.
impl IFileDialogEvents_Impl for Events_Impl {
    fn OnFileOk(&self, _: Ref<IFileDialog>) -> Result<()> {
        Ok(())
    }
    fn OnFolderChanging(&self, _: Ref<IFileDialog>, _: Ref<IShellItem>) -> Result<()> {
        Ok(())
    }
    fn OnFolderChange(&self, _: Ref<IFileDialog>) -> Result<()> {
        Ok(())
    }
    fn OnSelectionChange(&self, _: Ref<IFileDialog>) -> Result<()> {
        Ok(())
    }
    fn OnShareViolation(
        &self,
        _: Ref<IFileDialog>,
        _: Ref<IShellItem>,
    ) -> Result<FDE_SHAREVIOLATION_RESPONSE> {
        Ok(FDESVR_DEFAULT)
    }
    fn OnTypeChange(&self, _: Ref<IFileDialog>) -> Result<()> {
        Ok(())
    }
    fn OnOverwrite(
        &self,
        _: Ref<IFileDialog>,
        _: Ref<IShellItem>,
    ) -> Result<FDE_OVERWRITE_RESPONSE> {
        Ok(FDEOR_DEFAULT)
    }
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

pub fn choose(owner: isize) -> Result<Option<String>> {
    // All COM references are released on this STA before the apartment guard.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let _apartment = Apartment;
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(
            dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST | FOS_NOCHANGEDIR,
        )?;
        let controls: IFileDialogCustomize = dialog.cast()?;
        controls.AddPushButton(CURRENT_FOLDER, w!("현재 폴더 선택"))?;
        let folder = Rc::new(RefCell::new(None));
        let sink: IFileDialogEvents = Events {
            folder: folder.clone(),
        }
        .into();
        let cookie = dialog.Advise(&sink)?;
        let shown = dialog.Show(Some(HWND(owner as _)));
        dialog.Unadvise(cookie)?;
        if let Err(err) = shown {
            if err.code() == ERROR_CANCELLED.to_hresult() {
                return Ok(None);
            }
            return Err(err);
        }
        let item = match folder.take() {
            Some(folder) => folder,
            None => dialog.GetResult()?,
        };
        let raw = item.GetDisplayName(SIGDN_FILESYSPATH)?;
        let path = raw.to_string();
        CoTaskMemFree(Some(raw.0.cast()));
        Ok(Some(path?))
    }
}
