//! Same-directory immutable publication. Cleanup only ever names our own temporary file.
use super::validation::{limit, require};
use crate::error::{AppError, ErrorCode, Result};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublishFault {
    BeforeRecord,
    AfterRecord,
    PartialWrite,
    Sync,
    Rename,
    AfterPublish,
    CancelAfterWrite,
}

pub(crate) fn io(error: std::io::Error) -> AppError {
    let mut error = AppError::new(
        ErrorCode::SaveFailed,
        format!("Collaboration I/O failed: {error}"),
    );
    error.retryable = true;
    error
}
/// Preserve the OS code and exact failed operation for remote filesystem diagnostics.
pub(crate) fn io_at(path: &Path, operation: &str, source: std::io::Error) -> AppError {
    let os_code = source.raw_os_error();
    let mut error = io(source);
    error.message = format!("{} [{}: {}]", error.message, operation, path.display());
    error.details =
        Some(serde_json::json!({"operation": operation, "path": path, "osCode": os_code}));
    error
}
pub(crate) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}
#[cfg(windows)]
fn reparse_attribute(path: &Path) -> Option<bool> {
    use std::{
        os::windows::ffi::OsStrExt,
        path::{Component, Prefix},
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileAttributesW, FILE_ATTRIBUTE_REPARSE_POINT, INVALID_FILE_ATTRIBUTES,
    };
    // Only verbatim absolute paths have identical spelling for std and Win32 here.
    // In particular, retain std's normalization/error handling for ordinary paths.
    let mut components = path.components();
    let prefix = match components.next()? {
        Component::Prefix(prefix) => prefix.kind(),
        _ => return None,
    };
    if !matches!(prefix, Prefix::VerbatimDisk(_) | Prefix::VerbatimUNC(_, _))
        || !matches!(components.next(), Some(Component::RootDir))
        || components
            .clone()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return None;
    }
    // GetFileAttributesW cannot query a share root (ERROR_BAD_NETPATH).
    if matches!(prefix, Prefix::VerbatimUNC(_, _)) && components.next().is_none() {
        return None;
    }
    let mut wide: Vec<_> = path.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return None;
    }
    wide.push(0);
    // The buffer is NUL terminated and lives throughout the call. This API reports
    // the named link's own attributes, not its target's attributes.
    let attributes = unsafe { GetFileAttributesW(wide.as_ptr()) };
    (attributes != INVALID_FILE_ATTRIBUTES)
        .then_some(attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

pub fn safe_existing(path: &Path) -> Result<()> {
    // Check every existing ancestor, including the caller-supplied root before canonicalizing it.
    for part in path.ancestors() {
        if part.as_os_str().is_empty() {
            continue;
        }
        #[cfg(windows)]
        let link = reparse_attribute(part)
            .map(Ok)
            .unwrap_or_else(|| fs::symlink_metadata(part).map(|metadata| is_link(&metadata)))
            .map_err(|e| io_at(part, "inspect path", e))?;
        #[cfg(not(windows))]
        let link =
            is_link(&fs::symlink_metadata(part).map_err(|e| io_at(part, "inspect path", e))?);
        require(!link, "Symlink/reparse paths are forbidden")?;
    }
    Ok(())
}
pub(crate) fn ensure_dir(path: &Path) -> Result<()> {
    safe_existing(
        path.parent()
            .ok_or_else(|| AppError::invalid("Missing parent directory"))?,
    )?;
    match fs::create_dir(path) {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(io(e)),
    }
    safe_existing(path)?;
    require(
        fs::metadata(path).map_err(io)?.is_dir(),
        "Expected collaboration directory",
    )
}
pub(crate) fn read(path: &Path, max: usize) -> Result<Vec<u8>> {
    safe_existing(path)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    let file = options
        .open(path)
        .map_err(|e| io_at(path, "open file", e))?;
    let metadata = file
        .metadata()
        .map_err(|e| io_at(path, "read file metadata", e))?;
    require(
        metadata.is_file() && !is_link(&metadata),
        "Expected regular collaboration file",
    )?;
    limit(metadata.len() <= max as u64)?;
    let mut bytes = Vec::new();
    file.take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| io_at(path, "read file bytes", e))?;
    limit(bytes.len() <= max)?;
    safe_existing(path)?;
    Ok(bytes)
}
pub(crate) fn lock(path: &Path) -> Result<File> {
    safe_existing(
        path.parent()
            .ok_or_else(|| AppError::invalid("Missing lock parent"))?,
    )?;
    if path
        .try_exists()
        .map_err(|e| io_at(path, "inspect lock path", e))?
    {
        safe_existing(path)?;
    }
    let mut options = OpenOptions::new();
    options.create(true).truncate(false).read(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000).share_mode(0x1 | 0x2);
    }
    let file = options
        .open(path)
        .map_err(|e| io_at(path, "open file", e))?;
    require(
        file.metadata()
            .map_err(|e| io_at(path, "read file metadata", e))?
            .is_file()
            && !is_link(
                &file
                    .metadata()
                    .map_err(|e| io_at(path, "read file metadata", e))?,
            ),
        "Invalid lock file",
    )?;
    file.try_lock().map_err(|_| {
        AppError::new(
            ErrorCode::ProjectLocked,
            "This author already has a writable session, or its OS lock is unavailable",
        )
    })?;
    safe_existing(path)?;
    Ok(file)
}
/// Verify an exact held file identity before native owned-file cleanup.
pub fn verify_lock_path(path: &Path, held: &File) -> Result<()> {
    safe_existing(path)?;
    let current = File::open(path).map_err(io)?;
    #[cfg(windows)]
    let same = {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        fn identity(file: &File) -> Result<(u32, u32, u32)> {
            // The OS fills a fixed-layout output record; both handles remain live throughout.
            let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
            if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
                return Err(io(std::io::Error::last_os_error()));
            }
            Ok((
                info.dwVolumeSerialNumber,
                info.nFileIndexHigh,
                info.nFileIndexLow,
            ))
        }
        identity(held)? == identity(&current)?
    };
    #[cfg(not(windows))]
    let same = {
        use std::os::unix::fs::MetadataExt;
        let a = held.metadata().map_err(io)?;
        let b = current.metadata().map_err(io)?;
        a.dev() == b.dev() && a.ino() == b.ino()
    };
    require(same, "Writer lock file authority changed")
}
/// Payload-free identity of the stable lease object. Reading the lock bytes is
/// forbidden on Windows while another process holds its mandatory byte lock.
pub(crate) fn lock_identity(path: &Path) -> Result<String> {
    safe_existing(path)?;
    let file = File::open(path).map_err(io)?;
    file_identity(&file)
}
pub(crate) fn file_identity(file: &File) -> Result<String> {
    #[cfg(windows)]
    let identity = {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io(std::io::Error::last_os_error()));
        }
        format!(
            "{}:{}:{}",
            info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
        )
    };
    #[cfg(not(windows))]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata().map_err(io)?;
        format!("{}:{}", metadata.dev(), metadata.ino())
    };
    Ok(super::validation::hash(identity.as_bytes()))
}

/// A Windows cleanup handle forbids replacement/writes until exact-object deletion.
pub(crate) fn cleanup_handle(path: &Path) -> Result<File> {
    safe_existing(path)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options
            .access_mode(0x80000000 | 0x00010000)
            .share_mode(1)
            .custom_flags(0x00200000);
    }
    let file = options.open(path).map_err(io)?;
    let metadata = file.metadata().map_err(io)?;
    require(
        metadata.is_file() && !is_link(&metadata),
        "Cleanup requires a regular file",
    )?;
    verify_lock_path(path, &file)?;
    Ok(file)
}
pub(crate) fn unlink_held(path: &Path, file: &File) -> Result<()> {
    verify_lock_path(path, file)?;
    #[cfg(windows)]
    return mark_held_for_deletion(file).map_err(io);
    #[cfg(not(windows))]
    fs::remove_file(path).map_err(io)
}

#[cfg(windows)]
pub(crate) fn mark_held_for_deletion(file: &File) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // The handle names the exact file to remove when it closes.
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            &info as *const _ as *const _,
            std::mem::size_of_val(&info) as u32,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

fn check(
    fault: Option<PublishFault>,
    point: PublishFault,
    cancel: Option<&AtomicBool>,
) -> Result<()> {
    if cancel.is_some_and(|c| c.load(Ordering::Acquire))
        || (fault == Some(PublishFault::CancelAfterWrite) && point == PublishFault::PartialWrite)
    {
        return Err(AppError::new(ErrorCode::Cancelled, "Publication cancelled"));
    }
    if fault == Some(point) {
        return Err(io(std::io::Error::other(format!(
            "Injected publication fault: {point:?}"
        ))));
    }
    Ok(())
}
/// Create a new immutable file, never replace one. Also used by collaboration creation.
pub fn publish_new(
    path: &Path,
    bytes: &[u8],
    fault: Option<PublishFault>,
    cancel: Option<&AtomicBool>,
) -> Result<()> {
    publish_new_owned(path, bytes, fault, cancel, |_, _| Ok(()), |_| Ok(()))
}
/// Persist exact empty staging-object ownership before writing any payload.
/// The second callback observes partial write and sync, before rename.
pub(crate) fn publish_new_owned(
    path: &Path,
    bytes: &[u8],
    fault: Option<PublishFault>,
    cancel: Option<&AtomicBool>,
    before_write: impl FnOnce(&Path, &File) -> Result<()>,
    mut after_write: impl FnMut(PublishFault) -> Result<()>,
) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::invalid("Missing publication parent"))?;
    safe_existing(parent)?;
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(AppError::new(ErrorCode::Cancelled, "Publication cancelled"));
    }
    let tmp = parent.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let mut owned_identity = None;
    let result = (|| {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp)
            .map_err(io)?;
        owned_identity = Some(file_identity(&file)?);
        before_write(&tmp, &file)?;
        let split = bytes.len() / 2;
        file.write_all(&bytes[..split]).map_err(io)?;
        check(fault, PublishFault::PartialWrite, cancel)?;
        after_write(PublishFault::PartialWrite)?;
        file.write_all(&bytes[split..]).map_err(io)?;
        file.flush().map_err(io)?;
        check(fault, PublishFault::Sync, cancel)?;
        file.sync_all().map_err(io)?;
        after_write(PublishFault::Sync)?;
        drop(file);
        check(fault, PublishFault::Rename, cancel)?;
        safe_existing(parent)?;
        no_replace(&tmp, path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                AppError::new(
                    ErrorCode::RevisionConflict,
                    "Immutable publication already exists",
                )
            } else {
                io(e)
            }
        })?;
        check(fault, PublishFault::AfterPublish, None)
    })();
    if let Some(identity) = owned_identity {
        // A failed publication may leave our exact staged object. Never unlink
        // a replacement at the temporary name. Owned callers retain durable
        // intent if best-effort cleanup itself is unavailable after I/O failure.
        if let Ok(held) = cleanup_handle(&tmp) {
            if file_identity(&held).is_ok_and(|current| current == identity) {
                let _ = unlink_held(&tmp, &held);
            }
        }
    }
    result
}
#[cfg(windows)]
pub(crate) fn no_replace(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
    let from: Vec<_> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<_> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    // Deliberately omit MOVEFILE_REPLACE_EXISTING: the destination is a compare-and-create boundary.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}
#[cfg(not(windows))]
pub(crate) fn no_replace(source: &Path, target: &Path) -> std::io::Result<()> {
    // Hard-link creation is atomic and fails if the destination exists; rename would overwrite.
    fs::hard_link(source, target)?;
    fs::remove_file(source)?;
    File::open(target.parent().unwrap())?.sync_all()
}

#[cfg(all(test, windows))]
mod attribute_tests {
    use super::*;
    use std::os::windows::ffi::OsStringExt;
    #[test]
    fn attribute_fallback_preserves_owned_access_denied_errors() {
        if let Some(path) = std::env::var_os("ANNOTATOR_ATTRIBUTE_DENIED_FILE") {
            let path = Path::new(&path);
            let old = fs::symlink_metadata(path).unwrap_err();
            assert_eq!(old.kind(), std::io::ErrorKind::PermissionDenied);
            assert_eq!(reparse_attribute(path), None);
            assert!(safe_existing(path).is_err());
            return;
        }
        let root = std::env::temp_dir().join(format!("attribute-dacl-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let file = fs::canonicalize(&root).unwrap().join("owned-denied-file");
        fs::write(&file, b"owned fixture").unwrap();
        let script = r#"
$ErrorActionPreference='Stop'
$p=Split-Path -Parent $env:ANNOTATOR_ATTRIBUTE_FIXTURE
$original=Get-Acl -LiteralPath $p
$sddl=$original.Sddl
try {
    $denied=Get-Acl -LiteralPath $p
    $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $rule=[System.Security.AccessControl.FileSystemAccessRule]::new($sid,[System.Security.AccessControl.FileSystemRights]::ReadAndExecute,[System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Deny)
    $denied.AddAccessRule($rule)
    Set-Acl -LiteralPath $p -AclObject $denied
    $env:ANNOTATOR_ATTRIBUTE_DENIED_FILE=$env:ANNOTATOR_ATTRIBUTE_FIXTURE
    & $env:ANNOTATOR_ATTRIBUTE_TEST_EXE --exact collaboration::atomic::attribute_tests::attribute_fallback_preserves_owned_access_denied_errors --nocapture
    if($LASTEXITCODE -ne 0){throw 'Denied-file characterization failed'}
} finally {
    Set-Acl -LiteralPath $p -AclObject $original
    if((Get-Acl -LiteralPath $p).Sddl -ne $sddl){throw 'Exact owned DACL restoration failed'}
}
"#;
        let result = std::process::Command::new("pwsh")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("ANNOTATOR_ATTRIBUTE_FIXTURE", &file)
            .env(
                "ANNOTATOR_ATTRIBUTE_TEST_EXE",
                std::env::current_exe().unwrap(),
            )
            .output()
            .unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert!(
            result.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
    }
    #[test]
    fn canonical_attribute_checks_match_metadata_and_reject_reparse_ancestors() {
        let root = std::env::temp_dir().join(format!("attribute-parity-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let unicode = root.join("原始音频-é-🎵");
        fs::create_dir(&unicode).unwrap();
        let file = unicode.join("source.wav");
        fs::write(&file, b"sample").unwrap();
        let long = (0..12).fold(unicode.clone(), |p, _| p.join("long-directory-segment"));
        fs::create_dir_all(&long).unwrap();
        fs::write(long.join("leaf"), b"sample").unwrap();
        for path in [&file, &long.join("leaf")] {
            for part in path.ancestors() {
                assert_eq!(
                    reparse_attribute(part),
                    Some(is_link(&fs::symlink_metadata(part).unwrap())),
                    "{part:?}"
                );
            }
            safe_existing(path).unwrap();
        }
        assert_eq!(reparse_attribute(&root.join("absent")), None);
        assert!(safe_existing(&root.join("absent")).is_err());
        assert_eq!(reparse_attribute(Path::new("relative")), None);
        assert_eq!(reparse_attribute(Path::new(r"C:\Windows")), None);
        assert_eq!(reparse_attribute(Path::new(r"\\?\UNC\server\share\")), None);
        // A real SMB root can be supplied by the Windows release verification run.
        if let Some(unc) = std::env::var_os("ANNOTATOR_ATTRIBUTE_UNC_ROOT") {
            let unc = Path::new(&unc);
            assert_eq!(reparse_attribute(unc), None);
            let baseline = unc
                .ancestors()
                .filter(|p| !p.as_os_str().is_empty())
                .all(|p| fs::symlink_metadata(p).is_ok_and(|metadata| !is_link(&metadata)));
            assert_eq!(safe_existing(unc).is_ok(), baseline);
        }
        let nul = std::ffi::OsString::from_wide(&[92, 92, 63, 92, 67, 58, 92, 0, 120]);
        assert_eq!(reparse_attribute(Path::new(&nul)), None);
        assert!(safe_existing(Path::new(&nul)).is_err());
        let junction = root.join("alias");
        let result = std::process::Command::new("pwsh").args(["-NoProfile", "-NonInteractive", "-Command", "New-Item -ItemType Junction -Path $env:ANNOTATOR_PARITY_LINK -Target $env:ANNOTATOR_PARITY_TARGET -ErrorAction Stop | Out-Null"]).env("ANNOTATOR_PARITY_LINK", &junction).env("ANNOTATOR_PARITY_TARGET", &unicode).output().unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert_eq!(reparse_attribute(&junction), Some(true));
        assert!(safe_existing(&junction).is_err());
        assert!(safe_existing(&junction.join("source.wav")).is_err());
        fs::remove_dir(&junction).unwrap();
        fs::remove_dir_all(&root).unwrap();
    }
}

pub(crate) fn read_shared_lock(path: &Path) -> Result<Option<File>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000).share_mode(0x1 | 0x2);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io(error)),
    };
    let metadata = file.metadata().map_err(io)?;
    require(metadata.is_file() && !is_link(&metadata), "Invalid catalog commit lock")?;
    file.try_lock_shared().map_err(|_| {
        let mut error = AppError::new(ErrorCode::ProjectLocked, "共享项目正在更新，请重试 WAV 导出");
        error.retryable = true;
        error
    })?;
    verify_lock_path(path, &file)?;
    Ok(Some(file))
}

#[derive(PartialEq, Eq)]
pub(crate) struct ReadStamp(String, u64, std::time::SystemTime);

pub(crate) fn read_stamp(path: &Path) -> Result<Option<ReadStamp>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io(error)),
    };
    let metadata = file.metadata().map_err(io)?;
    require(
        metadata.is_file() && !is_link(&metadata),
        "Invalid catalog metadata file",
    )?;
    Ok(Some(ReadStamp(
        file_identity(&file)?,
        metadata.len(),
        metadata.modified().map_err(io)?,
    )))
}

pub(crate) fn short_lock(path: &Path) -> Result<File> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        match lock(path) {
            Err(error)
                if error.code == ErrorCode::ProjectLocked
                    && std::time::Instant::now() < deadline =>
            {
                std::thread::sleep(std::time::Duration::from_millis(10))
            }
            result => return result,
        }
    }
}

/// Atomic replacement for bounded mutable metadata; never used for immutable layers/catalogs.
pub(crate) fn replace_metadata(target: &Path, bytes: &[u8]) -> Result<()> {
    replace_metadata_controlled(target, bytes, None, None)
}
pub(crate) fn replace_metadata_controlled(
    target: &Path,
    bytes: &[u8],
    fault: Option<PublishFault>,
    cancel: Option<&AtomicBool>,
) -> Result<()> {
    let parent = target
        .parent()
        .ok_or_else(|| AppError::invalid("Missing metadata parent"))?;
    safe_existing(parent)?;
    let temporary = parent.join(format!(".metadata.{}.tmp", uuid::Uuid::new_v4()));
    let mut owned = false;
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(io)?;
        owned = true;
        check(fault, PublishFault::PartialWrite, cancel)?;
        file.write_all(bytes).map_err(io)?;
        check(fault, PublishFault::Sync, cancel)?;
        file.sync_all().map_err(io)?;
        drop(file);
        check(fault, PublishFault::Rename, cancel)?;
        safe_existing(target)?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let mut delay_ms = 10;
        loop {
            check(None, PublishFault::Rename, cancel)?;
            match crate::project::store::atomic_replace(&temporary, target) {
                Ok(()) => break,
                Err(error) => {
                    // SMB readers, indexing and antivirus can briefly deny replacement.
                    // Keep the original file in place and retry only this atomic boundary.
                    let transient =
                        cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33));
                    if !transient || std::time::Instant::now() >= deadline {
                        let raw = error.raw_os_error();
                        let mut error = io(error);
                        error.details = Some(serde_json::json!({
                            "operation": "replaceMetadata", "path": target, "osError": raw
                        }));
                        return Err(error);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                    delay_ms = (delay_ms * 2).min(100);
                    safe_existing(target)?;
                }
            }
        }
        check(fault, PublishFault::AfterPublish, None)
    })();
    if owned && result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(all(test, windows))]
mod metadata_retry_tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;
    #[test]
    fn metadata_replacement_waits_for_a_short_lived_windows_reader() {
        let root = std::env::temp_dir().join(format!("metadata-retry-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = root.join("organization.json");
        fs::write(&path, b"old").unwrap();
        let held = OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(&path)
            .unwrap();
        let reader = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(120));
            drop(held);
        });
        let result = replace_metadata(&path, b"new");
        reader.join().unwrap();
        let contents = fs::read(&path).unwrap();
        fs::remove_file(&path).unwrap();
        fs::remove_dir(&root).unwrap();
        assert!(result.is_ok(), "{result:?}");
        assert_eq!(contents, b"new");
    }
    #[test]
    fn metadata_replacement_can_cancel_while_waiting_and_keeps_original() {
        let root = std::env::temp_dir().join(format!("metadata-cancel-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = root.join("organization.json");
        fs::write(&path, b"old").unwrap();
        let held = OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(&path)
            .unwrap();
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let signal = cancel.clone();
        let trigger = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(60));
            signal.store(true, Ordering::Release);
        });
        let result = replace_metadata_controlled(&path, b"new", None, Some(&cancel));
        trigger.join().unwrap();
        drop(held);
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
        assert_eq!(fs::read(&path).unwrap(), b"old");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn metadata_replacement_has_bounded_retries_and_reports_target() {
        let root = std::env::temp_dir().join(format!("metadata-timeout-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = root.join("organization.json");
        fs::write(&path, b"old").unwrap();
        let held = OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(&path)
            .unwrap();
        let start = std::time::Instant::now();
        let error = replace_metadata(&path, b"new").unwrap_err();
        drop(held);
        assert!(start.elapsed() < std::time::Duration::from_secs(4));
        assert_eq!(error.details.unwrap()["path"], path.to_str().unwrap());
        assert_eq!(fs::read(&path).unwrap(), b"old");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
    }
}

#[cfg(test)]
mod io_context_tests {
    use super::*;
    #[test]
    fn missing_read_preserves_failed_path_and_os_code() {
        let path = std::env::temp_dir().join(format!("missing-read-{}", uuid::Uuid::new_v4()));
        let error = read(&path, 64).unwrap_err();
        let details = error.details.unwrap();
        assert_eq!(details["path"], path.to_string_lossy().as_ref());
        assert_eq!(details["operation"], "inspect path");
        assert!(details["osCode"].is_number());
        assert!(error.retryable);
    }
    #[test]
    fn resource_failure_preserves_raw_code_without_changing_retry_contract() {
        let error = io_at(
            Path::new("catalog/item.json"),
            "open file",
            std::io::Error::from_raw_os_error(4),
        );
        assert_eq!(error.code, ErrorCode::SaveFailed);
        assert!(error.retryable);
        assert_eq!(error.details.unwrap()["osCode"], 4);
        assert!(error.message.contains("catalog/item.json"));
    }
}
