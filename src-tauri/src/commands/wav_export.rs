use super::collaboration::runtime;
use crate::state::AppState;
use annotator_core::{
    collaboration::{
        atomic, organization::Organization, CollaborationRepository, WavExportMetadataStamp,
    },
    error::{AppError, ErrorCode, Result},
    exchange::{safe_file_name, WavExportDirectory},
    media::{identity::document_source_path, is_riff_wave},
    model::{MediaDescriptor, ProjectDocument},
    project::LocalProject,
};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
};
use tauri::State;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    project_id: String,
    runtime_nonce: Option<String>,
    media_ids: Vec<String>,
    base_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewIdentity {
    mixed: bool,
    signature: [u8; 32],
}

pub(crate) struct PreviewSigner([u8; 32]);

impl Default for PreviewSigner {
    fn default() -> Self {
        let mut bytes = [0; 32];
        bytes[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        bytes[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        Self(bytes)
    }
}

impl PreviewSigner {
    fn mac(&self, plan: &Plan, mixed: bool) -> Result<Hmac<Sha256>> {
        let encoded = serde_json::to_vec(&(plan, mixed))
            .map_err(|_| AppError::invalid("无法生成 WAV 导出预览"))?;
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&self.0).expect("HMAC accepts fixed-size keys");
        mac.update(&encoded);
        Ok(mac)
    }
}

#[derive(Serialize)]
struct Plan {
    nonce: String,
    project_id: String,
    layout_revision: Option<u64>,
    base_name: String,
    entries: Vec<Entry>,
}

#[derive(Serialize)]
struct Entry {
    #[serde(skip)]
    document_index: usize,
    #[serde(skip)]
    uses_display_name: bool,
    media_id: String,
    original_name: String,
    source_ref: String,
    sha256: String,
    byte_length: u64,
    output_name: Option<String>,
}

fn has_wav_suffix(name: &str) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(_, suffix)| suffix.eq_ignore_ascii_case("wav"))
}

fn media_basename(display_name: &str) -> &str {
    display_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(display_name)
}

fn normalize_name(name: &str) -> Result<&str> {
    let mut base = name.trim();
    while has_wav_suffix(base) {
        base = base[..base.len() - 4].trim_end();
    }
    safe_file_name(base).map_err(|_| AppError::invalid("请输入有效的 WAV 导出名称"))?;
    Ok(base)
}

impl Plan {
    fn capture(
        nonce: &str,
        document: &ProjectDocument,
        layout: Option<&Organization>,
        ids: Vec<String>,
        base_name: &str,
    ) -> Result<Self> {
        let base_name = normalize_name(base_name)?;
        if ids.is_empty() {
            return Err(AppError::invalid("请至少选择一个 WAV 文件"));
        }
        let mut seen = HashSet::new();
        let ids: Vec<_> = ids
            .into_iter()
            .filter(|id| seen.insert(id.clone()))
            .collect();
        let all_media: HashMap<_, _> = document
            .media
            .iter()
            .enumerate()
            .map(|(index, media)| (media.id.as_str(), (index, media)))
            .collect();
        let members: HashMap<_, _> = layout
            .into_iter()
            .flat_map(|head| &head.media)
            .map(|member| (member.media_id.as_str(), member))
            .collect();
        let folders: HashMap<_, _> = layout
            .into_iter()
            .flat_map(|head| &head.folders)
            .map(|folder| (folder.id.as_str(), folder.name.as_str()))
            .collect();
        let entries = ids
            .iter()
            .map(|id| {
                let (document_index, m) = all_media
                    .get(id.as_str())
                    .copied()
                    .ok_or_else(refresh_preview)?;
                let membership = members.get(id.as_str());
                let folder = match membership.and_then(|member| member.folder_id.as_deref()) {
                    Some(folder) => folders.get(folder).copied().ok_or_else(refresh_preview)?,
                    None => "根目录",
                };
                let recorded_name = membership
                    .map(|member| member.original_filename.as_str())
                    .filter(|name| !name.is_empty());
                let original_name =
                    recorded_name.unwrap_or_else(|| media_basename(&m.display_name));
                let name = if ids.len() == 1 {
                    format!("{base_name}.wav")
                } else if has_wav_suffix(original_name) {
                    format!("{base_name}_{folder}_{original_name}")
                } else {
                    format!("{base_name}_{folder}_{original_name}.wav")
                };
                Ok(Entry {
                    document_index,
                    uses_display_name: recorded_name.is_none(),
                    media_id: id.clone(),
                    original_name: original_name.into(),
                    source_ref: m.source_ref.clone(),
                    sha256: m.sha256.clone(),
                    byte_length: m.byte_length,
                    output_name: safe_file_name(&name).is_ok().then_some(name),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Self {
            nonce: nonce.into(),
            project_id: document.project_id.clone(),
            layout_revision: layout.map(|head| head.layout_revision),
            base_name: base_name.into(),
            entries,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum PreviewStatus {
    Ready,
    NonWav,
    Failed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewRow {
    media_id: String,
    original_name: String,
    output_name: Option<String>,
    status: PreviewStatus,
    error: Option<AppError>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    identity: PreviewIdentity,
    rows: Vec<PreviewRow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRow {
    media_id: String,
    original_name: String,
    output_name: Option<String>,
    error: Option<AppError>,
}

impl ExportRow {
    fn for_entry(entry: &Entry, error: Option<AppError>) -> Self {
        Self {
            media_id: entry.media_id.clone(),
            original_name: entry.original_name.clone(),
            output_name: entry.output_name.clone(),
            error,
        }
    }
}

fn refresh_preview() -> AppError {
    let mut error = AppError::new(
        ErrorCode::RevisionConflict,
        "项目或目录已改变，请刷新 WAV 导出预览",
    );
    error.retryable = true;
    error
}

fn invalid_output_name() -> AppError {
    AppError::invalid("组合后的导出文件名无效或过长，请调整名称")
}

fn unsupported() -> AppError {
    AppError::new(ErrorCode::UnsupportedFormat, "源文件不是 WAV，请调整选择")
}

fn io_error(code: ErrorCode, operation: &str, cause: io::Error) -> AppError {
    let mut error = AppError::new(code, format!("{operation}：{cause}"));
    error.retryable = true;
    error
}

fn open_source(plan: &Plan, root: &Path, entry: &Entry) -> Result<File> {
    let path = document_source_path(root, &entry.source_ref);
    let path = if plan.layout_revision.is_some() {
        atomic::safe_existing(&path).map_err(|cause| {
            let mut error =
                AppError::new(ErrorCode::MissingMedia, format!("源音频不可读取：{cause}"));
            error.retryable = true;
            error
        })?;
        path
    } else {
        // Like the media decoder, resolve links in trusted ordinary project references.
        path.canonicalize()
            .map_err(|e| io_error(ErrorCode::MissingMedia, "无法解析源音频路径", e))?
    };
    let file =
        File::open(&path).map_err(|e| io_error(ErrorCode::MissingMedia, "无法打开源音频", e))?;
    if !file
        .metadata()
        .map_err(|e| io_error(ErrorCode::MissingMedia, "无法检查源音频", e))?
        .is_file()
    {
        return Err(AppError::new(ErrorCode::MissingMedia, "源音频路径不是文件"));
    }
    Ok(file)
}

fn probe_wave(file: File) -> Result<bool> {
    let mut header = Vec::with_capacity(12);
    file.take(12)
        .read_to_end(&mut header)
        .map_err(|e| io_error(ErrorCode::MissingMedia, "无法读取源音频文件头", e))?;
    Ok(is_riff_wave(&header))
}

fn preview_plan(plan: &Plan, root: &Path, signer: &PreviewSigner) -> Result<Preview> {
    let rows: Vec<_> = plan
        .entries
        .iter()
        .map(|entry| {
            let (status, error) = match open_source(plan, root, entry).and_then(probe_wave) {
                Ok(false) => (PreviewStatus::NonWav, Some(unsupported())),
                Ok(_) if entry.output_name.is_none() => {
                    (PreviewStatus::Failed, Some(invalid_output_name()))
                }
                Ok(_) => (PreviewStatus::Ready, None),
                Err(error) => (PreviewStatus::Failed, Some(error)),
            };
            PreviewRow {
                media_id: entry.media_id.clone(),
                original_name: entry.original_name.clone(),
                output_name: entry.output_name.clone(),
                status,
                error,
            }
        })
        .collect();
    let mixed = rows.iter().any(|row| row.status == PreviewStatus::NonWav);
    let signature = signer.mac(plan, mixed)?.finalize().into_bytes().into();
    Ok(Preview {
        identity: PreviewIdentity { mixed, signature },
        rows,
    })
}

fn copy_verified(mut source: File, destination: &mut File, entry: &Entry) -> Result<()> {
    let source_error = |e| io_error(ErrorCode::MissingMedia, "无法读取源 WAV", e);
    let output_error = |e| io_error(ErrorCode::SaveFailed, "无法写入导出文件", e);
    let changed = || {
        AppError::new(
            ErrorCode::IdentityMismatch,
            "源音频内容已改变，请重新校验或关联",
        )
    };
    let mut header = [0; 12];
    match source.read_exact(&mut header) {
        Ok(()) if is_riff_wave(&header) => {}
        Ok(()) => return Err(unsupported()),
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Err(unsupported()),
        Err(error) => return Err(source_error(error)),
    }
    let mut buffer = [0; 64 * 1024];
    let mut hash = Sha256::new();
    hash.update(header);
    destination.write_all(&header).map_err(output_error)?;
    let mut bytes = header.len() as u64;
    loop {
        let count = source.read(&mut buffer).map_err(source_error)?;
        if count == 0 {
            break;
        }
        bytes += count as u64;
        if bytes > entry.byte_length {
            return Err(changed());
        }
        hash.update(&buffer[..count]);
        destination
            .write_all(&buffer[..count])
            .map_err(output_error)?;
    }
    if bytes != entry.byte_length || format!("{:x}", hash.finalize()) != entry.sha256 {
        return Err(changed());
    }
    destination.sync_all().map_err(output_error)
}

fn export_plan<Guard>(
    plan: &Plan,
    root: &Path,
    signer: &PreviewSigner,
    identity: &PreviewIdentity,
    directory: &Path,
    mut before_publish: impl FnMut(&Entry) -> Result<Guard>,
) -> Result<Vec<ExportRow>> {
    signer
        .mac(plan, identity.mixed)?
        .verify_slice(&identity.signature)
        .map_err(|_| refresh_preview())?;
    if identity.mixed {
        return Err(unsupported());
    }
    let directory = WavExportDirectory::open(directory)?;
    let mut exported = HashSet::new();
    let cancel = AtomicBool::new(false);
    let mut rows = Vec::with_capacity(plan.entries.len());
    let mut entries = plan.entries.iter();
    while let Some(entry) = entries.next() {
        let result = (|| {
            let name = entry.output_name.as_ref().ok_or_else(invalid_output_name)?;
            if exported.contains(name.as_str()) {
                return Err(AppError::invalid(
                    "本次导出中已有同名文件，请调整名称或分批导出",
                ));
            }
            let source = open_source(plan, root, entry)?;
            directory.publish(
                name,
                &cancel,
                |destination| copy_verified(source, destination, entry),
                || before_publish(entry),
            )?;
            exported.insert(name.as_str());
            Ok(())
        })();
        match result {
            Err(error) if error.code == ErrorCode::RevisionConflict => {
                if exported.is_empty() {
                    return Err(error);
                }
                rows.push(ExportRow::for_entry(entry, Some(error)));
                let mut skipped = refresh_preview();
                skipped.message = "预览已失效，已跳过此文件。请刷新预览。".into();
                rows.extend(
                    entries.map(|entry| ExportRow::for_entry(entry, Some(skipped.clone()))),
                );
                break;
            }
            result => rows.push(ExportRow::for_entry(entry, result.err())),
        }
    }
    Ok(rows)
}

struct Capture {
    plan: Plan,
    root: PathBuf,
    signer: Arc<PreviewSigner>,
    repository: Option<Arc<CollaborationRepository>>,
}

fn live_layout(
    repo: Option<&CollaborationRepository>,
    media_ids: &[String],
) -> Result<Option<Organization>> {
    let Some(repo) = repo else {
        return Ok(None);
    };
    let layout = repo.read_organization()?;
    let ids: HashSet<_> = media_ids.iter().collect();
    if repo
        .read_recycle()?
        .trashed
        .iter()
        .any(|row| ids.contains(&row.media_id))
    {
        return Err(refresh_preview());
    }
    Ok(Some(layout))
}

/// Capture document-owned sources and the live layout without consulting write permissions.
fn capture(state: &AppState, request: &Request) -> Result<Capture> {
    let (document, root, nonce, repository, signer) = {
        let project = state.0.lock().map_err(|_| runtime::unavailable())?;
        let project = project.as_ref().ok_or_else(refresh_preview)?;
        let current = state.6.current.lock().map_err(|_| runtime::unavailable())?;
        let document = project.snapshot()?.document;
        if document.project_id != request.project_id
            || (project.is_shared() || request.runtime_nonce.is_some())
                && request.runtime_nonce.as_deref() != Some(current.nonce.as_str())
        {
            return Err(refresh_preview());
        }
        let repository = if project.is_shared() {
            Some(current.repo.clone().ok_or_else(refresh_preview)?)
        } else {
            None
        };
        (
            document,
            project.root().to_path_buf(),
            current.nonce.clone(),
            repository,
            current.wav_export.clone(),
        )
    };
    let layout = live_layout(repository.as_deref(), &request.media_ids)?;
    let plan = Plan::capture(
        &nonce,
        &document,
        layout.as_ref(),
        request.media_ids.clone(),
        &request.base_name,
    )?;
    Ok(Capture {
        plan,
        root,
        signer,
        repository,
    })
}

fn session_guard<'a>(
    state: &'a AppState,
    plan: &Plan,
) -> Result<std::sync::MutexGuard<'a, Option<LocalProject>>> {
    let guard = state.0.lock().map_err(|_| runtime::unavailable())?;
    let current = state.6.current.lock().map_err(|_| runtime::unavailable())?;
    if guard.is_none() || current.nonce != plan.nonce {
        return Err(refresh_preview());
    }
    Ok(guard)
}

#[derive(Default)]
struct PublicationChecks {
    metadata: Option<WavExportMetadataStamp>,
    reordered_media: Option<(u64, HashMap<String, usize>)>,
}

impl PublicationChecks {
    fn selected_media<'a>(
        &mut self,
        document: &'a ProjectDocument,
        entry: &Entry,
    ) -> Option<&'a MediaDescriptor> {
        if let Some(media) = document
            .media
            .get(entry.document_index)
            .filter(|media| media.id == entry.media_id)
        {
            return Some(media);
        }
        // A catalog adoption can reorder the media without changing the selected items.
        if self
            .reordered_media
            .as_ref()
            .is_none_or(|(revision, _)| *revision != document.revision)
        {
            let indexes = document
                .media
                .iter()
                .enumerate()
                .map(|(index, media)| (media.id.clone(), index))
                .collect();
            self.reordered_media = Some((document.revision, indexes));
        }
        let index = self.reordered_media.as_ref()?.1.get(&entry.media_id)?;
        document
            .media
            .get(*index)
            .filter(|media| media.id == entry.media_id)
    }
}

fn publication_guard<'a>(
    state: &'a AppState,
    capture: &Capture,
    request: &Request,
    entry: &Entry,
    checked: &mut PublicationChecks,
) -> Result<(
    Option<File>,
    std::sync::MutexGuard<'a, Option<LocalProject>>,
)> {
    // Repository writers acquire their commit lock before the active-project lock.
    let repository = capture.repository.as_deref();
    let commit = repository
        .map(CollaborationRepository::read_commit_guard)
        .transpose()?
        .flatten();
    if let Some(repository) = repository {
        let stamp = commit
            .as_ref()
            .map(|_| repository.wav_export_metadata_stamp())
            .transpose()?;
        if stamp.is_none() || stamp != checked.metadata {
            let layout = live_layout(Some(repository), &request.media_ids)?;
            if layout.as_ref().map(|head| head.layout_revision) != capture.plan.layout_revision {
                return Err(refresh_preview());
            }
            checked.metadata = stamp;
        }
    }
    let guard = session_guard(state, &capture.plan)?;
    let project = guard.as_ref().ok_or_else(refresh_preview)?;
    let document = project.current_document()?;
    let current = checked
        .selected_media(document, entry)
        .ok_or_else(refresh_preview)?;
    if project.root() != capture.root
        || document.project_id != capture.plan.project_id
        || current.source_ref != entry.source_ref
        || current.sha256 != entry.sha256
        || current.byte_length != entry.byte_length
        || entry.uses_display_name && media_basename(&current.display_name) != entry.original_name
    {
        return Err(refresh_preview());
    }
    Ok((commit, guard))
}

async fn preview_owned(state: &AppState, request: Request) -> Result<Preview> {
    let state = state.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let capture = capture(&state, &request)?;
        let preview = preview_plan(&capture.plan, &capture.root, &capture.signer)?;
        drop(session_guard(&state, &capture.plan)?);
        Ok(preview)
    })
    .await
    .map_err(|_| AppError::invalid("WAV 导出预览任务中断"))?
}

async fn export_owned(
    state: &AppState,
    request: Request,
    identity: PreviewIdentity,
    directory: String,
) -> Result<Vec<ExportRow>> {
    let state = state.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let capture = capture(&state, &request)?;
        drop(session_guard(&state, &capture.plan)?);
        let mut checked = PublicationChecks::default();
        export_plan(
            &capture.plan,
            &capture.root,
            &capture.signer,
            &identity,
            Path::new(&directory),
            |entry| {
                #[cfg(test)]
                state.6.run_hook();
                publication_guard(&state, &capture, &request, entry, &mut checked)
            },
        )
    })
    .await
    .map_err(|_| AppError::invalid("WAV 导出任务中断"))?
}

#[tauri::command]
pub async fn wav_export_preview(state: State<'_, AppState>, request: Request) -> Result<Preview> {
    preview_owned(state.inner(), request).await
}

#[tauri::command]
pub async fn wav_export(
    state: State<'_, AppState>,
    request: Request,
    identity: PreviewIdentity,
    directory: String,
) -> Result<Vec<ExportRow>> {
    export_owned(state.inner(), request, identity, directory).await
}

#[cfg(all(test, windows))]
mod tests;
