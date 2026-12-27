use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSWorkspace};
use objc2_foundation::{NSArray, NSDictionary, NSString};
use objc2_uniform_type_identifiers::UTType;

// Called on the AppKit main thread. No file URL or real filename is involved.
pub(super) fn lookup(extension: &str) -> Option<Vec<u8>> {
    let kind = UTType::typeWithFilenameExtension(&NSString::from_str(extension))?;
    if kind.isDynamic() {
        return None;
    }
    let icon = NSWorkspace::sharedWorkspace().iconForContentType(&kind);
    let tiff = icon.TIFFRepresentation()?;
    let reps = NSBitmapImageRep::imageRepsWithData(&tiff);
    let rep = (0..reps.count())
        .map(|index| reps.objectAtIndex(index))
        .filter(|rep| (1..=64).contains(&rep.pixelsWide()) && (1..=64).contains(&rep.pixelsHigh()))
        .min_by_key(|rep| {
            let size = rep.pixelsWide().max(rep.pixelsHigh());
            (size < 32, size.abs_diff(32))
        })?;
    let selected = NSArray::from_retained_slice(&[rep]);
    // SAFETY: the empty properties dictionary contains no keys or values of an invalid type.
    let png = unsafe {
        NSBitmapImageRep::representationOfImageRepsInArray_usingType_properties(
            &selected,
            NSBitmapImageFileType::PNG,
            &NSDictionary::new(),
        )
    }?;
    (png.len() <= 24 * 1024).then(|| png.to_vec())
}
