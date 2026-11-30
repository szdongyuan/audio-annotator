import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { normalizeError } from './client';
import type { AppError } from './types';

export interface WavExportBinding {
  projectId: string;
  runtimeNonce?: string;
}

export interface WavExportRequest extends WavExportBinding {
  mediaIds: readonly string[];
  baseName: string;
}

interface PreviewIdentity {
  mixed: boolean;
  signature: number[];
}

export interface WavExportRow {
  mediaId: string;
  originalName: string;
  outputName: string | null;
  error: AppError | null;
}

export interface WavExportPreview {
  identity: PreviewIdentity;
  rows: (WavExportRow & { status: 'ready' | 'nonWav' | 'failed' })[];
}

export const wavExport = {
  async preview(request: WavExportRequest) {
    try { return await invoke<WavExportPreview>('wav_export_preview', { request }); }
    catch (error) { throw normalizeError(error); }
  },
  async export(request: WavExportRequest, identity: PreviewIdentity, directory: string) {
    try { return await invoke<WavExportRow[]>('wav_export', { request, identity, directory }); }
    catch (error) { throw normalizeError(error); }
  },
  async chooseDirectory() {
    try { return await open({ title: '选择 WAV 导出目录', directory: true, multiple: false }); }
    catch (error) { throw normalizeError(error); }
  },
};
