use super::io;
use crate::error::{AppError, ErrorCode, Result};
use std::{fs::File, path::Path, sync::atomic::AtomicBool};

#[cfg(windows)]
use super::safe_file_name;
#[cfg(windows)]
use crate::{collaboration::atomic, media::identity::check_cancel};

/// A WAV export destination retained for the whole batch.
pub struct WavExportDirectory {
    #[cfg(windows)]
    path: std::path::PathBuf,
    #[cfg(windows)]
    directory: File,
    #[cfg(windows)]
    identity: String,
}

#[cfg(windows)]
impl WavExportDirectory {
    pub fn open(path: &Path) -> Result<Self> {
        if !path.is_absolute() {
            return Err(AppError::invalid("请选择有效的导出目录"));
        }
        let path = path.canonicalize().map_err(io)?;
        let directory = open_directory(&path)?;
        let identity = atomic::file_identity(&directory)?;
        let output = Self {
            path,
            directory,
            identity,
        };
        output.verify_path()?;
        let probe = open_stage(&output.path)?;
        atomic::mark_held_for_deletion(&probe).map_err(io)?;
        drop(probe);
        Ok(output)
    }

    fn verify_path(&self) -> Result<()> {
        if atomic::file_identity(&open_directory(&self.path)?)? != self.identity {
            return Err(AppError::new(
                ErrorCode::SaveFailed,
                "WAV 导出目录已改变，请重新选择",
            ));
        }
        Ok(())
    }

    pub fn publish<Guard>(
        &self,
        name: &str,
        cancel: &AtomicBool,
        write: impl FnOnce(&mut File) -> Result<()>,
        before_publish: impl FnOnce() -> Result<Guard>,
    ) -> Result<()> {
        safe_file_name(name)?;
        check_cancel(cancel)?;
        self.verify_path()?;
        if self.path.join(name).try_exists().map_err(io)? {
            return Err(AppError::invalid("目标已存在，请选择新的文件名"));
        }
        let mut staged = open_stage(&self.path)?;
        let result = (|| {
            self.verify_path()?;
            write(&mut staged)?;
            check_cancel(cancel)?;

            let _guard = before_publish()?;
            self.verify_path()?;
            check_cancel(cancel)?;
            rename_owned(&staged, &self.directory, name).map_err(io)
        })();
        result.map_err(|mut error| {
            if let Err(cleanup) = atomic::mark_held_for_deletion(&staged) {
                error
                    .message
                    .push_str(&format!("；无法清理 WAV 导出临时文件：{cleanup}"));
            }
            error
        })
    }
}

#[cfg(windows)]
fn open_stage(path: &Path) -> Result<File> {
    use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
    use windows_sys::Win32::{
        Foundation::{GENERIC_READ, GENERIC_WRITE},
        Storage::FileSystem::{DELETE, FILE_SHARE_READ},
    };
    // Keep this handle from creation through rename. Other processes cannot
    // write, replace, or delete the staged object while it is held.
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE)
        .share_mode(FILE_SHARE_READ)
        .open(path.join(format!(".wav-export-{}.tmp", uuid::Uuid::new_v4())))
        .map_err(io)
}

#[cfg(windows)]
fn open_directory(path: &Path) -> Result<File> {
    use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE,
    };
    atomic::safe_existing(path)?;
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES | FILE_TRAVERSE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(io)?;
    let metadata = file.metadata().map_err(io)?;
    if !metadata.is_dir() || atomic::is_link(&metadata) {
        return Err(AppError::invalid("请选择有效的导出目录"));
    }
    Ok(file)
}

#[cfg(windows)]
fn rename_owned(source: &File, directory: &File, name: &str) -> std::io::Result<()> {
    use std::{mem, os::windows::io::AsRawHandle};
    use windows_sys::{
        Wdk::Storage::FileSystem::{
            FileRenameInformation, NtSetInformationFile, FILE_RENAME_INFORMATION,
        },
        Win32::{
            Foundation::{RtlNtStatusToDosError, HANDLE},
            System::IO::IO_STATUS_BLOCK,
        },
    };

    #[repr(C)]
    struct RenameRequest {
        flags: u32,
        directory: HANDLE,
        name_bytes: u32,
        name: [u16; 256],
    }

    const _: () = assert!(
        mem::offset_of!(RenameRequest, name) == mem::offset_of!(FILE_RENAME_INFORMATION, FileName)
    );
    let mut request = RenameRequest {
        flags: 0,
        directory: directory.as_raw_handle(),
        name_bytes: 0,
        name: [0; 256],
    };
    // The caller has already validated one Windows-safe component of at most 255 UTF-16 units.
    for (index, unit) in name.encode_utf16().enumerate() {
        request.name[index] = unit;
        request.name_bytes += 2;
    }
    let mut completion = IO_STATUS_BLOCK::default();
    // A synchronous handle names the verified source, and the name is one component
    // relative to the held directory. Zero flags forbid replacing an existing file.
    let status = unsafe {
        NtSetInformationFile(
            source.as_raw_handle(),
            &mut completion,
            (&request as *const RenameRequest).cast(),
            mem::size_of::<RenameRequest>() as u32,
            FileRenameInformation,
        )
    };
    if status < 0 {
        Err(std::io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(status) } as i32,
        ))
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
impl WavExportDirectory {
    pub fn open(_path: &Path) -> Result<Self> {
        Err(AppError::new(
            ErrorCode::SaveFailed,
            "当前系统不支持安全的 WAV 导出",
        ))
    }

    pub fn publish<Guard>(
        &self,
        _name: &str,
        _cancel: &AtomicBool,
        _write: impl FnOnce(&mut File) -> Result<()>,
        _before_publish: impl FnOnce() -> Result<Guard>,
    ) -> Result<()> {
        Err(AppError::new(
            ErrorCode::SaveFailed,
            "当前系统不支持安全的 WAV 导出",
        ))
    }
}
