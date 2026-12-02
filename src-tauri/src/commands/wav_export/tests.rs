use super::*;
use annotator_core::collaboration::organization::{Folder, MediaMembership};
use std::fs;

const WAV: &[u8] = include_bytes!("../../../../tests/fixtures/audio/mono16.wav");
const OTHER: &[u8] = b"fLaCnot-a-wave";

struct Fixture {
    dir: PathBuf,
    root: PathBuf,
    target: PathBuf,
    doc: ProjectDocument,
    layout: Organization,
    signer: PreviewSigner,
}
impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("selected-wav-{}", uuid::Uuid::new_v4()));
        let root = dir.join("source");
        let target = dir.join("export");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir(&target).unwrap();
        let mut doc: ProjectDocument =
            serde_json::from_str(include_str!("../../../../tests/fixtures/document-v3.json"))
                .unwrap();
        let mut second = doc.media[0].clone();
        second.id = uuid::Uuid::new_v4().to_string();
        second.display_name = r"legacy\002.WAV".into();
        second.source_ref = "002.WAV".into();
        doc.media[0].source_ref = "001.wav".into();
        doc.analysis
            .insert(second.id.clone(), doc.analysis[&doc.media[0].id].clone());
        doc.playback_mix.insert(
            second.id.clone(),
            doc.playback_mix[&doc.media[0].id].clone(),
        );
        doc.media.push(second);
        for media in &mut doc.media {
            let source = root.join(&media.source_ref);
            fs::write(&source, WAV).unwrap();
            media.byte_length = WAV.len() as u64;
            media.sha256 =
                annotator_core::media::identity::fingerprint(&source, &Default::default(), |_| {})
                    .unwrap();
        }
        let mut layout = Organization::empty(doc.project_id.clone());
        let group = uuid::Uuid::new_v4().to_string();
        layout.folders.push(Folder {
            id: group.clone(),
            name: "车间A".into(),
            parent_id: None,
        });
        layout.media.push(MediaMembership {
            media_id: doc.media[0].id.clone(),
            folder_id: Some(group),
            original_filename: "001".into(),
        });
        layout.media.push(MediaMembership {
            media_id: doc.media[1].id.clone(),
            folder_id: None,
            original_filename: "002.WAV".into(),
        });
        Self {
            dir,
            root,
            target,
            doc,
            layout,
            signer: PreviewSigner::default(),
        }
    }

    fn plan(&self, targets: &[usize], base: &str) -> Result<Plan> {
        let ids = targets
            .iter()
            .map(|&i| self.doc.media[i].id.clone())
            .collect();
        Plan::capture("workspace", &self.doc, Some(&self.layout), ids, base)
    }

    fn preview(&self, plan: &Plan) -> Preview {
        preview_plan(plan, &self.root, &self.signer).unwrap()
    }

    fn export(&self, plan: &Plan, preview: &Preview) -> Result<Vec<ExportRow>> {
        export_plan(
            plan,
            &self.root,
            &self.signer,
            &preview.identity,
            &self.target,
            |_| Ok(()),
        )
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn naming_uses_deduplicated_selection_and_current_direct_parent() {
    let mut f = Fixture::new();
    let single = f.preview(&f.plan(&[0, 0], " 复核.WaV ").unwrap());
    assert_eq!(single.rows.len(), 1);
    assert_eq!(single.rows[0].output_name.as_deref(), Some("复核.wav"));
    let batch = f.preview(&f.plan(&[0, 1], "复核").unwrap());
    assert_eq!(
        batch.rows[0].output_name.as_deref(),
        Some("复核_车间A_001.wav")
    );
    assert_eq!(
        batch.rows[1].output_name.as_deref(),
        Some("复核_根目录_002.WAV")
    );
    f.layout.media[0].folder_id = None;
    f.layout.media.pop();
    let legacy = f.preview(&f.plan(&[0, 1], "复核").unwrap());
    assert_eq!(
        legacy.rows[0].output_name.as_deref(),
        Some("复核_根目录_001.wav")
    );
    assert_eq!(legacy.rows[1].original_name, "002.WAV");
    assert_eq!(
        legacy.rows[1].output_name.as_deref(),
        Some("复核_根目录_002.WAV")
    );
}

#[test]
fn names_reject_invalid_base_and_report_invalid_composition_per_item() {
    let mut f = Fixture::new();
    for name in [
        "",
        ".wav",
        "../escape",
        r"foo\bar",
        "CON.wav",
        "LPT²",
        "a:stream",
        "tail.",
    ] {
        assert!(f.plan(&[0], name).is_err(), "accepted {name}");
    }
    f.layout.folders[0].name = "车间:非法".into();
    let plan = f.plan(&[0, 1], "复核").unwrap();
    let preview = f.preview(&plan);
    assert_eq!(preview.rows[0].status, PreviewStatus::Failed);
    let rows = f.export(&plan, &preview).unwrap();
    assert!(rows[0].error.is_some());
    assert!(rows[1].error.is_none());
    assert_eq!(fs::read(f.target.join("复核_根目录_002.WAV")).unwrap(), WAV);
}

#[test]
fn mixed_and_tampered_preview_are_rejected_before_writes() {
    let f = Fixture::new();
    fs::write(f.root.join("002.WAV"), OTHER).unwrap();
    let plan = f.plan(&[0, 1], "复核").unwrap();
    let mut preview = f.preview(&plan);
    assert_eq!(preview.rows[1].status, PreviewStatus::NonWav);
    assert!(f.export(&plan, &preview).is_err());
    let mut wire = serde_json::to_value(&preview.identity).unwrap();
    wire.as_object_mut().unwrap().remove("mixed");
    assert!(serde_json::from_value::<PreviewIdentity>(wire).is_err());
    preview.identity.mixed = false;
    assert!(f.export(&plan, &preview).is_err());
    assert_eq!(fs::read_dir(&f.target).unwrap().count(), 0);
}

#[test]
fn initial_and_later_source_failure_leave_other_wavs_exportable() {
    for changed in [None, Some(OTHER), Some(&[][..])] {
        let f = Fixture::new();
        let source = f.root.join("002.WAV");
        if changed.is_none() {
            fs::remove_file(&source).unwrap();
        }
        let plan = f.plan(&[0, 1], "复核").unwrap();
        let preview = f.preview(&plan);
        if changed.is_none() {
            assert_eq!(preview.rows[1].status, PreviewStatus::Failed);
            assert_eq!(
                preview.rows[1].output_name.as_deref(),
                Some("复核_根目录_002.WAV")
            );
        } else if changed == Some(OTHER) {
            fs::write(&source, OTHER).unwrap();
        } else {
            fs::remove_file(&source).unwrap();
        }
        let rows = f.export(&plan, &preview).unwrap();
        assert!(rows[0].error.is_none());
        assert!(rows[1].error.is_some());
        assert_eq!(fs::read(f.target.join("复核_车间A_001.wav")).unwrap(), WAV);
        assert_eq!(fs::read_dir(&f.target).unwrap().count(), 1);
    }
}

#[test]
fn existing_same_source_and_racing_destination_are_never_overwritten() {
    let f = Fixture::new();
    let plan = f.plan(&[0], "001").unwrap();
    let preview = f.preview(&plan);
    let same_source = export_plan(
        &plan,
        &f.root,
        &f.signer,
        &preview.identity,
        &f.root,
        |_| Ok(()),
    )
    .unwrap();
    assert!(same_source[0].error.is_some());
    assert_eq!(fs::read(f.root.join("001.wav")).unwrap(), WAV);
    let target = f.target.join("001.wav");
    let competing = b"competing bytes";
    let race = export_plan(
        &plan,
        &f.root,
        &f.signer,
        &preview.identity,
        &f.target,
        |_| {
            assert!(
                fs::read_dir(&f.target).unwrap().next().is_some(),
                "copy should already be staged"
            );
            fs::write(&target, competing).unwrap();
            Ok(())
        },
    )
    .unwrap();
    assert!(race[0].error.is_some());
    assert!(f.export(&plan, &preview).unwrap()[0].error.is_some());
    assert_eq!(fs::read(&target).unwrap(), competing);
    assert_eq!(fs::read_dir(&f.target).unwrap().count(), 1);
    assert!(export_plan(
        &plan,
        &f.root,
        &f.signer,
        &preview.identity,
        &target,
        |_| Ok(())
    )
    .is_err());
}

#[test]
fn failed_publication_preserves_a_replacement_at_the_staging_path() {
    let f = Fixture::new();
    let plan = f.plan(&[0], "复核").unwrap();
    let preview = f.preview(&plan);
    let mut replacement = None;
    let rows = export_plan(
        &plan,
        &f.root,
        &f.signer,
        &preview.identity,
        &f.target,
        |_| {
            let staged = fs::read_dir(&f.target)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            if fs::rename(&staged, f.dir.join("removed-stage.wav")).is_ok() {
                fs::write(&staged, b"another writer's file").unwrap();
                replacement = Some(staged);
            }
            fs::write(f.target.join("复核.wav"), b"another writer's destination").unwrap();
            Ok(())
        },
    )
    .unwrap();
    assert!(rows[0].error.is_some());
    assert_eq!(
        fs::read(f.target.join("复核.wav")).unwrap(),
        b"another writer's destination"
    );
    if let Some(replacement) = replacement {
        assert_eq!(fs::read(replacement).unwrap(), b"another writer's file");
    } else {
        assert_eq!(fs::read_dir(&f.target).unwrap().count(), 1);
    }
}

#[test]
fn identical_direct_parent_names_collide_even_under_distinct_ancestors() {
    let mut f = Fixture::new();
    for name in ["楼上", "楼下"] {
        f.layout.folders.push(Folder {
            id: uuid::Uuid::new_v4().to_string(),
            name: name.into(),
            parent_id: None,
        });
    }
    f.layout.folders[0].parent_id = Some(f.layout.folders[1].id.clone());
    let folder = Folder {
        id: uuid::Uuid::new_v4().to_string(),
        name: "车间A".into(),
        parent_id: Some(f.layout.folders[2].id.clone()),
    };
    f.layout.media[1].folder_id = Some(folder.id.clone());
    f.layout.media[1].original_filename = "001.wav".into();
    f.layout.folders.push(folder);
    let plan = f.plan(&[0, 1], "复核").unwrap();
    let preview = f.preview(&plan);
    assert_eq!(preview.rows[0].output_name, preview.rows[1].output_name);
    let rows = f.export(&plan, &preview).unwrap();
    assert!(rows[0].error.is_none());
    assert!(rows[1].error.is_some());
    assert_eq!(fs::read_dir(&f.target).unwrap().count(), 1);
}

#[test]
fn layout_project_and_session_changes_invalidate_preview_without_writes() {
    let mut f = Fixture::new();
    let plan = f.plan(&[0], "复核").unwrap();
    let preview = f.preview(&plan);
    assert_eq!(preview.identity, f.preview(&plan).identity);
    f.layout.layout_revision += 1;
    assert!(f.export(&f.plan(&[0], "复核").unwrap(), &preview).is_err());
    let ids = vec![f.doc.media[0].id.clone()];
    let other = Plan::capture(
        "other workspace",
        &f.doc,
        Some(&f.layout),
        ids.clone(),
        "复核",
    )
    .unwrap();
    assert!(f.export(&other, &preview).is_err());
    f.doc.project_id = uuid::Uuid::new_v4().to_string();
    assert!(f.export(&f.plan(&[0], "复核").unwrap(), &preview).is_err());
    assert_eq!(fs::read_dir(&f.target).unwrap().count(), 0);
}

#[test]
fn active_read_only_document_can_export_without_mutating_it() {
    let f = Fixture::new();
    let state = AppState::default();
    let project = LocalProject::transient(f.root.clone(), f.doc.clone()).unwrap();
    *state.0.lock().unwrap() = Some(project);
    let request = Request {
        project_id: f.doc.project_id.clone(),
        runtime_nonce: None,
        media_ids: vec![f.doc.media[0].id.clone()],
        base_name: "复核".into(),
    };
    let preview = tauri::async_runtime::block_on(preview_owned(&state, request.clone())).unwrap();
    let rows = tauri::async_runtime::block_on(export_owned(
        &state,
        request,
        preview.identity,
        f.target.to_string_lossy().into(),
    ))
    .unwrap();
    assert!(rows[0].error.is_none());
    assert_eq!(fs::read(f.target.join("复核.wav")).unwrap(), WAV);
    assert_eq!(
        state
            .0
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .snapshot()
            .unwrap()
            .document,
        f.doc
    );
}

#[test]
fn relink_after_staging_invalidates_the_export_even_without_a_session_change() {
    let f = Fixture::new();
    let state = AppState::default();
    *state.0.lock().unwrap() =
        Some(LocalProject::transient(f.root.clone(), f.doc.clone()).unwrap());
    let request = Request {
        project_id: f.doc.project_id.clone(),
        runtime_nonce: None,
        media_ids: vec![f.doc.media[0].id.clone()],
        base_name: "复核".into(),
    };
    let preview = tauri::async_runtime::block_on(preview_owned(&state, request.clone())).unwrap();
    let mut relinked = f.doc.clone();
    relinked.media[0].source_ref = f.doc.media[1].source_ref.clone();
    let project = LocalProject::transient(f.root.clone(), relinked).unwrap();
    let current = state.0.clone();
    let target = f.target.clone();
    *state.6.hook.lock().unwrap() = Some(Box::new(move || {
        assert_eq!(fs::read_dir(&target).unwrap().count(), 1);
        *current.lock().unwrap() = Some(project);
    }));
    let result = tauri::async_runtime::block_on(export_owned(
        &state,
        request,
        preview.identity,
        f.target.to_string_lossy().into(),
    ));
    assert!(matches!(result, Err(error) if error.code == ErrorCode::RevisionConflict));
    assert_eq!(fs::read_dir(&f.target).unwrap().count(), 0);
}

#[test]
fn view_only_shared_export_checks_layout_and_trash_after_staging() {
    use annotator_core::collaboration::{
        organization::OrganizationOperation, recycle::RecycleOperation,
    };

    for change in ["layout", "trash", "unchanged"] {
        let f = Fixture::new();
        let state = AppState::default();
        state.6.set_local(f.dir.join("local")).unwrap();
        let shared = f.dir.join("shared");
        fs::create_dir(&shared).unwrap();
        tauri::async_runtime::block_on(super::super::collaboration::defaults::create(
            &state,
            shared.to_string_lossy().into(),
            "WAV".into(),
        ))
        .unwrap();
        let repo = state.6.current.lock().unwrap().repo.clone().unwrap();
        let actor = state
            .0
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .workspace()
            .unwrap()
            .author_session()
            .unwrap();
        let folder = uuid::Uuid::new_v4().to_string();
        repo.apply_organization(
            &actor,
            0,
            OrganizationOperation::CreateFolder {
                id: folder.clone(),
                name: "before".into(),
                parent_id: None,
            },
        )
        .unwrap();
        let cancel = AtomicBool::new(false);
        let prepared = repo
            .prepare_media(&f.root.join("001.wav"), &f.dir.join("pcm"), &cancel)
            .unwrap();
        repo.append_media(&actor, &prepared, &cancel).unwrap();
        let media_id = prepared.media().id.clone();
        let repo = Arc::new(repo.reload_catalog().unwrap());
        let view = LocalProject::open_shared_view_only(repo.clone(), &f.dir.join("local")).unwrap();
        let project_id = view.snapshot().unwrap().document.project_id;
        state.6.install(Some(repo.clone())).unwrap();
        *state.0.lock().unwrap() = Some(view);
        let nonce = state.6.current.lock().unwrap().nonce.clone();
        let request = Request {
            project_id,
            runtime_nonce: Some(nonce),
            media_ids: vec![media_id.clone()],
            base_name: "复核".into(),
        };
        let preview =
            tauri::async_runtime::block_on(preview_owned(&state, request.clone())).unwrap();
        assert_eq!(preview.rows[0].status, PreviewStatus::Ready);
        let target = f.target.clone();
        *state.6.hook.lock().unwrap() = Some(Box::new(move || {
            assert_eq!(fs::read_dir(&target).unwrap().count(), 1);
            if change == "trash" {
                repo.apply_recycle_controlled(
                    &actor,
                    0,
                    RecycleOperation {
                        operation_id: uuid::Uuid::new_v4().to_string(),
                        media_ids: vec![media_id],
                        trash: true,
                    },
                    &cancel,
                    || Ok(()),
                )
                .unwrap();
            } else if change == "layout" {
                let revision = repo.read_organization().unwrap().revision;
                repo.apply_organization(
                    &actor,
                    revision,
                    OrganizationOperation::RenameFolder {
                        id: folder,
                        name: "after".into(),
                    },
                )
                .unwrap();
            }
        }));
        let lock = shared.join("catalog/.commit.lock");
        let original_permissions = fs::metadata(&lock).unwrap().permissions();
        if change == "unchanged" {
            let mut read_only = original_permissions.clone();
            read_only.set_readonly(true);
            fs::set_permissions(&lock, read_only).unwrap();
            assert!(fs::OpenOptions::new().write(true).open(&lock).is_err());
        }
        let result = tauri::async_runtime::block_on(export_owned(
            &state,
            request,
            preview.identity,
            f.target.to_string_lossy().into(),
        ));
        if change == "unchanged" {
            fs::set_permissions(&lock, original_permissions).unwrap();
            let rows = result.unwrap();
            assert!(rows[0].error.is_none(), "{:?}", rows[0].error);
            assert_eq!(fs::read(f.target.join("复核.wav")).unwrap(), WAV);
        } else {
            assert!(matches!(result, Err(error) if error.code == ErrorCode::RevisionConflict));
            assert_eq!(fs::read_dir(&f.target).unwrap().count(), 0);
        }
    }
}

#[test]
fn replacing_the_selected_directory_between_items_never_redirects_output() {
    let f = Fixture::new();
    let plan = f.plan(&[0, 1], "复核").unwrap();
    let preview = f.preview(&plan);
    let moved = f.dir.join("moved");
    let mut attempted = false;
    let mut replaced = false;
    let rows = export_plan(
        &plan,
        &f.root,
        &f.signer,
        &preview.identity,
        &f.target,
        |_| {
            if !attempted {
                attempted = true;
                if fs::rename(&f.target, &moved).is_ok() {
                    fs::create_dir(&f.target).unwrap();
                    replaced = true;
                }
            }
            Ok(())
        },
    )
    .unwrap();
    assert!(attempted);
    if replaced {
        assert_eq!(fs::read_dir(&f.target).unwrap().count(), 0);
    } else {
        assert!(rows.iter().all(|row| row.error.is_none()));
        assert_eq!(fs::read_dir(&f.target).unwrap().count(), 2);
    }
}

#[test]
fn stale_preview_after_a_success_skips_remaining_files_without_staging_them() {
    let mut f = Fixture::new();
    let mut third = f.doc.media[1].clone();
    third.id = uuid::Uuid::new_v4().to_string();
    third.display_name = "third.wav".into();
    f.doc.media.push(third);
    let plan = f.plan(&[0, 1, 2], "复核").unwrap();
    let preview = f.preview(&plan);
    let mut publication_checks = 0;
    let rows = export_plan(
        &plan,
        &f.root,
        &f.signer,
        &preview.identity,
        &f.target,
        |_| {
            publication_checks += 1;
            if publication_checks == 2 {
                return Err(refresh_preview());
            }
            Ok(())
        },
    )
    .unwrap();
    assert_eq!(publication_checks, 2);
    assert!(rows[0].error.is_none());
    for row in &rows[1..] {
        assert_eq!(
            row.error.as_ref().unwrap().code,
            ErrorCode::RevisionConflict
        );
    }
    assert_eq!(fs::read_dir(&f.target).unwrap().count(), 1);
}

#[test]
fn directory_probe_and_failed_publish_leave_no_owned_temporary_files() {
    let f = Fixture::new();
    let directory = WavExportDirectory::open(&f.target).unwrap();
    assert_eq!(fs::read_dir(&f.target).unwrap().count(), 0);
    let result = directory.publish(
        "unpublished.wav",
        &AtomicBool::new(false),
        |stage| {
            stage.write_all(WAV).unwrap();
            Err(AppError::new(ErrorCode::SaveFailed, "stage failed"))
        },
        || Ok(()),
    );
    assert!(matches!(result, Err(error) if error.message == "stage failed"));
    assert_eq!(fs::read_dir(&f.target).unwrap().count(), 0);
}

#[test]
fn non_shared_export_follows_a_junction_but_shared_sources_are_strict() {
    let mut f = Fixture::new();
    let junction = f.dir.join("media-link");
    let result = std::process::Command::new("pwsh")
        .args(["-NoProfile", "-NonInteractive", "-Command",
            "New-Item -ItemType Junction -Path $env:ANNOTATOR_WAV_TEST_LINK -Target $env:ANNOTATOR_WAV_TEST_SOURCE -ErrorAction Stop | Out-Null"])
        .env("ANNOTATOR_WAV_TEST_LINK", &junction)
        .env("ANNOTATOR_WAV_TEST_SOURCE", &f.root)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let linked = junction.join("001.wav");
    assert!(atomic::safe_existing(&linked).is_err());
    f.doc.media[0].source_ref = linked.to_string_lossy().into();
    let strict = f.preview(&f.plan(&[0], "复核").unwrap());
    assert_eq!(strict.rows[0].status, PreviewStatus::Failed);

    let legacy = f.dir.join("legacy-project");
    fs::create_dir(&legacy).unwrap();
    drop(annotator_core::project::FileStore::create(&legacy, &f.doc).unwrap());
    let projects = [
        LocalProject::transient(f.root.clone(), f.doc.clone()).unwrap(),
        LocalProject::open(&legacy).unwrap(),
    ];
    for project in projects {
        let state = AppState::default();
        *state.0.lock().unwrap() = Some(project);
        let request = Request {
            project_id: f.doc.project_id.clone(),
            runtime_nonce: None,
            media_ids: vec![f.doc.media[0].id.clone()],
            base_name: "复核".into(),
        };
        let preview =
            tauri::async_runtime::block_on(preview_owned(&state, request.clone())).unwrap();
        assert_eq!(preview.rows[0].status, PreviewStatus::Ready);
        let rows = tauri::async_runtime::block_on(export_owned(
            &state,
            request,
            preview.identity,
            f.target.to_string_lossy().into(),
        ))
        .unwrap();
        assert!(rows[0].error.is_none(), "{:?}", rows[0].error);
        let output = f.target.join("复核.wav");
        assert_eq!(fs::read(&output).unwrap(), WAV);
        fs::remove_file(output).unwrap();
    }
    fs::remove_dir(&junction).unwrap();
}

#[test]
fn distinct_unicode_names_with_equal_lowercase_export_separately() {
    let mut f = Fixture::new();
    let names = ["\u{0130}.wav", "i\u{307}.wav"];
    for (member, name) in f.layout.media.iter_mut().zip(names) {
        member.folder_id = None;
        member.original_filename = name.into();
    }

    let plan = f.plan(&[0, 1], "复核").unwrap();
    let rows = f.export(&plan, &f.preview(&plan)).unwrap();
    for (row, name) in rows.iter().zip(names) {
        assert!(row.error.is_none(), "{:?}", row.error);
        let output = format!("复核_根目录_{name}");
        assert_eq!(row.output_name.as_deref(), Some(output.as_str()));
        assert_eq!(fs::read(f.target.join(output)).unwrap(), WAV);
    }
    assert_eq!(fs::read_dir(&f.target).unwrap().count(), 2);
}
