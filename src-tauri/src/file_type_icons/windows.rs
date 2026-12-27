use std::{ffi::c_void, mem::size_of, ptr};
use windows::Win32::{
    Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, SelectObject,
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
    },
    Storage::FileSystem::FILE_ATTRIBUTE_NORMAL,
    System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
    UI::{
        Shell::{
            AssocQueryStringW, SHGetFileInfoW, ASSOCF_INIT_IGNOREUNKNOWN, ASSOCSTR_PROGID,
            SHFILEINFOW, SHGFI_ICON, SHGFI_USEFILEATTRIBUTES,
        },
        WindowsAndMessaging::{DestroyIcon, DrawIconEx, DI_NORMAL, HICON},
    },
};
use windows_core::{PCWSTR, PWSTR};

const SIZE: i32 = 32;
const BYTE_COUNT: usize = (SIZE * SIZE * 4) as usize;

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: the guard stays on the blocking worker that initialized COM.
        unsafe { CoUninitialize() };
    }
}

struct Icon(HICON);
impl Drop for Icon {
    fn drop(&mut self) {
        if !self.0 .0.is_null() {
            // SAFETY: SHGFI_ICON transferred ownership of this icon handle.
            let _ = unsafe { DestroyIcon(self.0) };
        }
    }
}

#[derive(Default)]
struct Surface {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
}
impl Drop for Surface {
    fn drop(&mut self) {
        // SAFETY: the private DC and DIB were created here. Deselect the DIB
        // and dispose of the DC before freeing the DIB's pixel storage.
        unsafe {
            if !self.dc.0.is_null() {
                if !self.previous.0.is_null() {
                    let _ = SelectObject(self.dc, self.previous);
                }
                let _ = DeleteDC(self.dc);
            }
            if !self.bitmap.0.is_null() {
                let _ = DeleteObject(self.bitmap.into());
            }
        }
    }
}

pub(super) fn lookup(extension: &str) -> Option<Vec<u8>> {
    let suffix: Vec<u16> = format!(".{extension}").encode_utf16().chain([0]).collect();
    let sample: Vec<u16> = format!("type-icon.{extension}")
        .encode_utf16()
        .chain([0])
        .collect();
    let mut association = [0u16; 512];
    let mut length = association.len() as u32;
    let mut info = SHFILEINFOW::default();
    // SAFETY: this worker initializes COM and owns all resources until lookup
    // ends. Strings are NUL terminated and the output buffers match the sizes.
    // USEFILEATTRIBUTES makes the synthetic name a type hint, not a file to open.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().ok()?;
        let _apartment = Apartment;
        if AssocQueryStringW(
            ASSOCF_INIT_IGNOREUNKNOWN,
            ASSOCSTR_PROGID,
            PCWSTR(suffix.as_ptr()),
            PCWSTR::null(),
            Some(PWSTR(association.as_mut_ptr())),
            &mut length,
        )
        .is_err()
            || association[0] == 0
        {
            return None;
        }
        let result = SHGetFileInfoW(
            PCWSTR(sample.as_ptr()),
            FILE_ATTRIBUTE_NORMAL,
            Some(&mut info),
            size_of::<SHFILEINFOW>() as u32,
            SHGFI_USEFILEATTRIBUTES | SHGFI_ICON,
        );
        let icon = Icon(info.hIcon);
        if result == 0 || info.hIcon.0.is_null() {
            return None;
        }
        raster(&icon)
    }
}

fn raster(icon: &Icon) -> Option<Vec<u8>> {
    // SAFETY: the DC is private to this thread. The top-down 32-bit DIB has
    // exactly SIZE * SIZE * 4 bytes, aligned by its naturally padded stride.
    // Access its bits only while it is alive and after flushing GDI writes.
    unsafe {
        let mut surface = Surface {
            dc: CreateCompatibleDC(None),
            ..Surface::default()
        };
        if surface.dc.0.is_null() {
            return None;
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: SIZE,
                biHeight: -SIZE,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut address: *mut c_void = ptr::null_mut();
        surface.bitmap = CreateDIBSection(
            Some(surface.dc),
            &info,
            DIB_RGB_COLORS,
            &mut address,
            None,
            0,
        )
        .ok()?;
        if address.is_null() {
            return None;
        }
        let previous = SelectObject(surface.dc, surface.bitmap.into());
        if previous.0.is_null() || previous.0 as isize == -1 {
            return None;
        }
        surface.previous = previous;
        let bits = address.cast::<u8>();
        let render = |background| {
            for pixel in std::slice::from_raw_parts_mut(bits, BYTE_COUNT).chunks_exact_mut(4) {
                pixel.copy_from_slice(&[background, background, background, 255]);
            }
            DrawIconEx(surface.dc, 0, 0, icon.0, SIZE, SIZE, 0, None, DI_NORMAL).ok()?;
            GdiFlush()
                .as_bool()
                .then(|| std::slice::from_raw_parts(bits, BYTE_COUNT).to_vec())
        };
        let black = render(0)?;
        let white = render(255)?;
        let mut rgba = Vec::with_capacity(BYTE_COUNT + 1);
        rgba.push(0x52);
        // Reconstruct alpha from two opaque backgrounds. This covers both
        // alpha-blended icons and older AND-mask icons without using DIB alpha.
        for (dark, light) in black.chunks_exact(4).zip(white.chunks_exact(4)) {
            let transmission = (0..3)
                .map(|index| light[index].saturating_sub(dark[index]))
                .max()?;
            let alpha = 255 - transmission;
            for color in [dark[2], dark[1], dark[0]] {
                let value = if alpha == 0 {
                    0
                } else {
                    (u16::from(color) * 255 / u16::from(alpha)).min(255) as u8
                };
                rgba.push(value);
            }
            rgba.push(alpha);
        }
        Some(rgba)
    }
}
