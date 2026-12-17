use super::*;
use crate::{
    collaboration::validation::{decode, limit, require, uuid, MAX_MEDIA},
    error::{AppError, Result},
    model::validation::MAX_SAFE_INTEGER,
};
use std::collections::{HashMap, HashSet};
pub(super) fn basename(name: &str, folder: bool) -> Result<()> {
    let chars = name.chars().count();
    require(
        chars > 0
            && chars <= if folder { 128 } else { 255 }
            && name.len() <= if folder { 512 } else { 1024 }
            && !name
                .chars()
                .any(|c| c.is_control() || c == '/' || c == '\\')
            && name != "."
            && name != ".."
            && (!folder || name.trim() == name),
        "Invalid organization name",
    )
}
fn membership_indices(media: &[MediaMembership], ids: &HashSet<&str>) -> Result<Vec<usize>> {
    let indices: Vec<_> = media
        .iter()
        .enumerate()
        .filter_map(|(index, membership)| {
            ids.contains(membership.media_id.as_str()).then_some(index)
        })
        .collect();
    require(indices.len() == ids.len(), "Unknown media")?;
    Ok(indices)
}
impl Organization {
    pub fn parse(bytes: &[u8], project_id: &str) -> Result<Self> {
        let head: Self = decode(
            bytes,
            MAX_ORGANIZATION_BYTES,
            "audio-annotator-organization",
        )?;
        head.validate()?;
        require(
            head.project_id == project_id,
            "Organization project mismatch",
        )?;
        Ok(head)
    }
    pub fn validate(&self) -> Result<()> {
        require(
            self.kind == "audio-annotator-organization" && self.format_version == 1,
            "Invalid organization format",
        )?;
        uuid(&self.project_id)?;
        limit(
            self.revision <= MAX_SAFE_INTEGER
                && self.layout_revision <= self.revision
                && self.folders.len() <= MAX_FOLDERS
                && self.media.len() <= 10_000,
        )?;
        let mut folders = HashMap::new();
        let mut siblings = HashSet::new();
        for f in &self.folders {
            uuid(&f.id)?;
            basename(&f.name, true)?;
            require(
                folders.insert(f.id.as_str(), f).is_none(),
                "Duplicate folder ID",
            )?;
            require(
                siblings.insert((f.parent_id.as_deref(), f.name.to_lowercase())),
                "Duplicate sibling name",
            )?;
        }
        for f in &self.folders {
            let mut current = Some(f.id.as_str());
            let mut seen = HashSet::new();
            while let Some(id) = current {
                require(seen.insert(id), "Organization folder cycle")?;
                limit(seen.len() <= 16)?;
                current = folders
                    .get(id)
                    .ok_or_else(|| AppError::invalid("Missing folder parent"))?
                    .parent_id
                    .as_deref();
            }
        }
        let mut media = HashSet::new();
        for m in &self.media {
            uuid(&m.media_id)?;
            basename(&m.original_filename, false)?;
            require(media.insert(&m.media_id), "Duplicate media membership")?;
            if let Some(id) = &m.folder_id {
                uuid(id)?;
                require(folders.contains_key(id.as_str()), "Missing media folder")?;
            }
        }
        Ok(())
    }
    pub fn apply(&self, operation: OrganizationOperation) -> Result<Self> {
        self.apply_with_recycled(operation, || Ok(HashSet::new()))
    }
    // Both callers supply a validated organization head.
    pub(crate) fn remove_folders(
        mut self,
        ids: &[String],
        recycled: impl FnOnce() -> Result<HashSet<String>>,
    ) -> Result<Self> {
        limit(!ids.is_empty() && ids.len() <= MAX_FOLDERS)?;
        let parents: HashMap<_, _> = self
            .folders
            .iter()
            .map(|folder| (folder.id.as_str(), folder.parent_id.as_deref()))
            .collect();
        let mut selected = HashSet::new();
        for id in ids {
            require(parents.contains_key(id.as_str()), "Unknown folder")?;
            require(selected.insert(id.as_str()), "Duplicate folder ID")?;
        }
        // Each path has at most 16 levels. The highest selected ancestor
        // decides where a recycled file will reappear when restored.
        let mut destinations = HashMap::new();
        for id in parents.keys().copied() {
            let mut current = Some(id);
            while let Some(ancestor) = current {
                current = parents[ancestor];
                if selected.contains(ancestor) {
                    destinations.insert(id.to_owned(), current.map(str::to_owned));
                }
            }
        }
        let mut affected = Vec::new();
        for member in &mut self.media {
            if let Some(parent) = member
                .folder_id
                .as_deref()
                .and_then(|id| destinations.get(id))
            {
                affected.push(member.media_id.as_str());
                member.folder_id.clone_from(parent);
            }
        }
        if !affected.is_empty() {
            let recycled = recycled()?;
            let blocked = affected
                .into_iter()
                .filter(|id| !recycled.contains(*id))
                .count();
            require(
                blocked == 0,
                &format!("目录及子目录仍关联 {blocked} 个未进入共享回收站的音频（包括隐藏或未加载的音频）"),
            )?;
        }
        self.folders
            .retain(|folder| !destinations.contains_key(folder.id.as_str()));
        self.finish_edit()
    }
    fn finish_edit(mut self) -> Result<Self> {
        self.revision += 1;
        self.layout_revision += 1;
        self.validate()?;
        Ok(self)
    }
    /// The repository supplies recycle authority from its under-lock read when publishing.
    pub(super) fn apply_with_recycled(
        &self,
        operation: OrganizationOperation,
        recycled: impl FnOnce() -> Result<HashSet<String>>,
    ) -> Result<Self> {
        self.validate()?;
        let mut next = self.clone();
        match operation {
            OrganizationOperation::CreateFolder {
                id,
                parent_id,
                name,
            } => next.folders.push(Folder {
                id,
                parent_id,
                name,
            }),
            OrganizationOperation::RenameFolder { id, name } => {
                next.folders
                    .iter_mut()
                    .find(|f| f.id == id)
                    .ok_or_else(|| AppError::invalid("Unknown folder"))?
                    .name = name
            }
            OrganizationOperation::MoveFolder { id, parent_id } => {
                next.folders
                    .iter_mut()
                    .find(|f| f.id == id)
                    .ok_or_else(|| AppError::invalid("Unknown folder"))?
                    .parent_id = parent_id
            }
            OrganizationOperation::RemoveFolder { id } => {
                return next.remove_folders(&[id], recycled)
            }
            OrganizationOperation::MoveMedia {
                media_id,
                folder_id,
            } => {
                let indices = membership_indices(&next.media, &HashSet::from([media_id.as_str()]))?;
                next.media[indices[0]].folder_id = folder_id;
            }
            OrganizationOperation::MoveMediaBatch {
                media_ids,
                folder_id,
            } => {
                limit(!media_ids.is_empty() && media_ids.len() <= MAX_MEDIA)?;
                let mut ids = HashSet::with_capacity(media_ids.len());
                for id in &media_ids {
                    uuid(id)?;
                    require(ids.insert(id.as_str()), "Duplicate media ID")?;
                }
                if let Some(id) = &folder_id {
                    uuid(id)?;
                    require(next.folders.iter().any(|f| &f.id == id), "Unknown folder")?;
                }
                let indices = membership_indices(&next.media, &ids)?;
                let recycled = recycled()?;
                require(
                    ids.iter().all(|id| !recycled.contains(*id)),
                    "Recycled media cannot be moved",
                )?;
                let mut changed = false;
                for index in indices {
                    let membership = &mut next.media[index];
                    if membership.folder_id != folder_id {
                        membership.folder_id.clone_from(&folder_id);
                        changed = true;
                    }
                }
                if !changed {
                    return Ok(next);
                }
            }
        }
        next.finish_edit()
    }
    pub(crate) fn add_media(&self, id: &str, plan: &NativePlacementPlan) -> Result<Self> {
        require(
            self.project_id == plan.project_id,
            "Placement project mismatch",
        )?;
        if self.layout_revision != plan.layout_revision {
            return Err(crate::error::AppError::new(
                crate::error::ErrorCode::RevisionConflict,
                "Organization layout changed",
            ));
        }
        let mut next = self.clone();
        let mut parent = plan.target_folder_id.clone();
        if let Some(id) = &parent {
            require(
                next.folders.iter().any(|f| &f.id == id),
                "Placement target missing",
            )?;
        }
        for name in &plan.relative_folder_segments {
            if let Some(existing) = next
                .folders
                .iter()
                .find(|f| f.parent_id == parent && f.name.to_lowercase() == name.to_lowercase())
            {
                parent = Some(existing.id.clone());
            } else {
                let id = uuid::Uuid::new_v4().to_string();
                next.folders.push(Folder {
                    id: id.clone(),
                    parent_id: parent,
                    name: name.clone(),
                });
                parent = Some(id);
            }
        }
        next.media.push(MediaMembership {
            media_id: id.into(),
            folder_id: parent,
            original_filename: plan.original_filename.clone(),
        });
        next.revision += 1;
        next.validate()?;
        Ok(next)
    }
}
