use crate::model::ProjectDocument;
use std::{
    collections::{BTreeMap, VecDeque},
    mem::size_of,
};

const MAX_CHECKPOINTS: usize = 100;
const MAX_ESTIMATED_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone)]
struct Checkpoint {
    document: ProjectDocument,
    bytes: usize,
}

#[derive(Clone, Default)]
pub(super) struct History {
    undo: VecDeque<Checkpoint>,
    redo: VecDeque<Checkpoint>,
    bytes: usize,
    last_merge: Option<(String, String)>,
}
impl History {
    pub fn record(&mut self, before: &ProjectDocument, merge: Option<(String, String)>) {
        self.bytes -= self.redo.drain(..).map(|entry| entry.bytes).sum::<usize>();
        if merge.is_none() || merge != self.last_merge {
            self.push(before, false);
        }
        self.last_merge = merge;
    }
    pub fn break_merge(&mut self) {
        self.last_merge = None;
    }

    pub fn checkpoint(&self, redo: bool) -> Option<&ProjectDocument> {
        (if redo { &self.redo } else { &self.undo })
            .back()
            .map(|entry| &entry.document)
    }

    pub fn restored(&mut self, before: &ProjectDocument, redo: bool) {
        let stack = if redo { &mut self.redo } else { &mut self.undo };
        if let Some(entry) = stack.pop_back() {
            self.bytes -= entry.bytes;
        }
        self.push(before, !redo);
        self.break_merge();
    }

    pub fn documents_mut(&mut self) -> impl Iterator<Item = &mut ProjectDocument> {
        self.undo
            .iter_mut()
            .chain(&mut self.redo)
            .map(|entry| &mut entry.document)
    }

    pub fn rebudget(&mut self) {
        self.bytes = self
            .undo
            .iter_mut()
            .chain(&mut self.redo)
            .map(|entry| {
                entry.bytes = estimated_bytes(&entry.document);
                entry.bytes
            })
            .sum();
        self.trim();
    }

    fn push(&mut self, before: &ProjectDocument, redo: bool) {
        let document = before.clone();
        let bytes = estimated_bytes(&document);
        let stack = if redo { &mut self.redo } else { &mut self.undo };
        stack.push_back(Checkpoint { document, bytes });
        self.bytes += bytes;
        self.trim();
    }

    fn trim(&mut self) {
        while self.undo.len() + self.redo.len() > MAX_CHECKPOINTS
            || (self.bytes > MAX_ESTIMATED_BYTES && self.undo.len() + self.redo.len() > 1)
        {
            // Keep the checkpoints nearest the current position. Keep one entry
            // even for a document that alone exceeds the budget.
            let stack = if self.undo.len() >= self.redo.len() {
                &mut self.undo
            } else {
                &mut self.redo
            };
            self.bytes -= stack.pop_front().expect("non-empty history").bytes;
        }
    }
}

fn vector_storage<T>(value: &Vec<T>) -> usize {
    value.capacity() * size_of::<T>()
}

fn strings_storage(value: &Vec<String>) -> usize {
    vector_storage(value) + value.iter().map(String::capacity).sum::<usize>()
}

fn map_storage<T>(value: &BTreeMap<String, T>) -> usize {
    // Include room for tree nodes and unused slots as well as the key bytes.
    let slot = 2 * size_of::<(String, T)>() + 16;
    value.keys().map(|key| slot + key.capacity()).sum()
}

fn estimated_bytes(doc: &ProjectDocument) -> usize {
    let mut bytes = size_of::<Checkpoint>()
        + [&doc.project_id, &doc.name, &doc.created_at, &doc.updated_at]
            .iter()
            .map(|s| s.capacity())
            .sum::<usize>()
        + vector_storage(&doc.media)
        + vector_storage(&doc.categories)
        + vector_storage(&doc.annotations)
        + vector_storage(&doc.edits)
        + map_storage(&doc.analysis)
        + map_storage(&doc.playback_mix)
        + map_storage(&doc.view_state.media);
    for media in &doc.media {
        bytes += [
            &media.id,
            &media.display_name,
            &media.source_ref,
            &media.sha256,
            &media.note,
        ]
        .iter()
        .map(|s| s.capacity())
        .sum::<usize>();
        bytes += media.channel_layout.as_ref().map_or(0, strings_storage)
            + strings_storage(&media.channel_notes)
            + strings_storage(&media.category_ids)
            + vector_storage(&media.channel_category_ids)
            + media
                .channel_category_ids
                .iter()
                .map(strings_storage)
                .sum::<usize>();
    }
    for category in &doc.categories {
        bytes += category.id.capacity() + category.name.capacity() + category.color.capacity();
    }
    for annotation in &doc.annotations {
        bytes += [
            &annotation.id,
            &annotation.region.media_id,
            &annotation.note,
            &annotation.created_at,
            &annotation.updated_at,
        ]
        .iter()
        .map(|s| s.capacity())
        .sum::<usize>()
            + strings_storage(&annotation.category_ids);
    }
    for edit in &doc.edits {
        bytes += edit.id.capacity() + edit.region.media_id.capacity();
    }
    for mix in doc.playback_mix.values() {
        bytes += vector_storage(&mix.solo_channels) + vector_storage(&mix.muted_channels);
    }
    for view in doc.view_state.media.values() {
        bytes += view.palette.capacity() + vector_storage(&view.visible_channels);
    }
    bytes
        + doc
            .view_state
            .active_media_id
            .as_ref()
            .map_or(0, String::capacity)
        + doc
            .view_state
            .compare_media_id
            .as_ref()
            .map_or(0, String::capacity)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_latest_undo_and_redo_checkpoints_within_the_count_limit() {
        let mut history = History::default();
        let mut document = ProjectDocument::create("History".into()).unwrap();
        for revision in 0..MAX_CHECKPOINTS + 8 {
            document.revision = revision as u64;
            history.record(&document, None);
        }
        assert_eq!(history.undo.len(), MAX_CHECKPOINTS);
        assert_eq!(history.undo.front().unwrap().document.revision, 8);
        assert_eq!(history.checkpoint(false).unwrap().revision, 107);
        document.revision += 1;
        history.restored(&document, false);
        assert_eq!(history.checkpoint(true).unwrap().revision, 108);
        history.restored(&document, true);
        assert!(history.checkpoint(true).is_none());
        assert_eq!(history.undo.len(), MAX_CHECKPOINTS);
    }

    #[test]
    fn evicts_old_large_checkpoints_and_rebudgets_when_catalog_edits_grow_them() {
        let mut history = History::default();
        let mut document = ProjectDocument::create("x".repeat(4 * 1024 * 1024)).unwrap();
        for revision in 0..18 {
            document.revision = revision;
            history.record(&document, None);
        }
        assert!(history.bytes <= MAX_ESTIMATED_BYTES);
        assert!(history.undo.front().unwrap().document.revision > 0);
        assert_eq!(history.checkpoint(false).unwrap().revision, 17);
        let old_count = history.undo.len();
        for saved in history.documents_mut() {
            saved.name.push_str(&document.name);
        }
        history.rebudget();
        assert!(history.bytes <= MAX_ESTIMATED_BYTES);
        assert!(history.undo.len() < old_count);
        assert_eq!(history.checkpoint(false).unwrap().revision, 17);
    }
}
