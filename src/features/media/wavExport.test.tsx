import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import fixture from '../../../tests/fixtures/document-v3.json';
import { MediaList } from './MediaList';
import { RecycleController } from './recycle';

const { invoke, open } = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/api/core', async importOriginal => ({ ...await importOriginal<object>(), invoke }));
vi.mock('@tauri-apps/plugin-dialog', async importOriginal => ({ ...await importOriginal<object>(), open }));

const nonce = '11111111-1111-4111-8111-111111111111';
const media = [0, 1, 2].map(i => ({
  ...fixture.media[0],
  id: `00000000-0000-4000-8000-00000000000${i + 1}`,
  displayName: `audio-${i}.wav`,
}));
const identity = { mixed: false, signature: Array<number>(32).fill(1) };
const target = 'D:/WAV exports';
const missing = { code: 'MissingMedia', message: '源磁盘不可读取', retryable: true };
const unsupported = { code: 'UnsupportedFormat', message: '源文件不是 WAV，请调整选择', retryable: false };
type Request = { projectId: string; runtimeNonce?: string; mediaIds: string[]; baseName: string };
type Rows = ReturnType<typeof names>;

function names(request: Request) {
  const base = request.baseName.trim().replace(/\.wav$/i, '');
  return request.mediaIds.map(id => {
    const originalName = media.find(item => item.id === id)!.displayName;
    return { mediaId: id, originalName, outputName: request.mediaIds.length === 1 ? `${base}.wav` : `${base}_根目录_${originalName}`, status: 'ready', error: null };
  });
}

function args(indices: number[], baseName = '复核.WaV'): Request {
  return { projectId: fixture.projectId, runtimeNonce: nonce, mediaIds: indices.map(i => media[i].id), baseName };
}

beforeEach(() => {
  invoke.mockReset();
  open.mockReset().mockResolvedValue(target);
  invoke.mockImplementation(async (command, { request }: { request: Request }) => {
    const rows: Rows = names(request);
    return command === 'wav_export_preview' ? { identity, rows } : rows;
  });
});

function setup({ disabled = false, navigationDisabled = false, readOnlyProject = false } = {}) {
  const recycle = new RecycleController(fixture.projectId, nonce, !readOnlyProject, { get: vi.fn(), apply: vi.fn() });
  recycle.snapshot = { kind: 'audio-annotator-recycle', formatVersion: 1, projectId: fixture.projectId, revision: 1, trashed: [{ mediaId: media[2].id, deletedBy: nonce }], recentOperations: [] };
  const props = {
    projectId: fixture.projectId, runtimeNonce: nonce, projectOwner: {}, recycle, media,
    annotations: [], statuses: [], selectedId: media[0].id, disabled, navigationDisabled, readOnlyProject,
    onSelect: vi.fn(), onImport: vi.fn(), onRelink: vi.fn(),
  };
  return { props, view: render(<MediaList {...props} />) };
}

function openRow(i: number) {
  fireEvent.contextMenu(screen.getByRole('button', { name: media[i].displayName }));
  fireEvent.click(screen.getByRole('menuitem', { name: '导出 WAV…' }));
  return screen.getByRole('dialog', { name: '导出 WAV' });
}

function startBatch(...indices: number[]) {
  fireEvent.click(screen.getByLabelText('多选音频'));
  expect(screen.getByRole('button', { name: '导出 WAV…' })).toBeDisabled();
  for (const i of indices) fireEvent.click(screen.getByRole('checkbox', { name: `选择音频 · ${media[i].displayName}` }));
}

function openBatch() {
  fireEvent.click(screen.getByRole('button', { name: '导出 WAV…' }));
  return screen.getByRole('dialog', { name: '导出 WAV' });
}

function enterName(dialog: HTMLElement, name = '复核.WaV') {
  fireEvent.change(within(dialog).getByRole('textbox', { name: '导出名称' }), { target: { value: name } });
}

function chooseDirectory(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole('button', { name: '选择目标目录…' }));
}

function submitButton(dialog: HTMLElement) {
  return within(dialog).getByRole('button', { name: '导出' });
}

it('keeps project package export and WAV export as separate batch actions', () => {
  const { props, view } = setup();
  const onExport = vi.fn();
  view.rerender(<MediaList {...props} onExport={onExport} />);
  startBatch(0, 1);

  const packageButton = screen.getByRole('button', { name: '导出…' });
  fireEvent.click(packageButton);
  expect(onExport).toHaveBeenCalledExactlyOnceWith([media[0].id, media[1].id], packageButton);
  expect(screen.queryByRole('dialog', { name: '导出 WAV' })).toBeNull();

  expect(openBatch()).toBeVisible();
  expect(onExport).toHaveBeenCalledTimes(1);
});

it('opens a labelled row dialog and preserves its preview when the picker is canceled', async () => {
  setup();
  const dialog = openRow(0);
  expect(dialog).toHaveFocus();
  open.mockResolvedValueOnce(null);
  enterName(dialog);
  await within(dialog).findByText('复核.wav');
  expect(invoke).toHaveBeenLastCalledWith('wav_export_preview', { request: args([0]) });
  chooseDirectory(dialog);
  await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ directory: true, multiple: false })));
  await waitFor(() => expect(within(dialog).getByRole('button', { name: '选择目标目录…' })).toBeEnabled());
  expect(submitButton(dialog)).toBeDisabled();
  chooseDirectory(dialog);
  await waitFor(() => expect(submitButton(dialog)).toBeEnabled());
  fireEvent.click(submitButton(dialog));
  await within(dialog).findByText('已导出 1 个，失败 0 个。');
  expect(invoke).toHaveBeenLastCalledWith('wav_export', { request: args([0]), identity, directory: target });
});

it('uses the single name for one read-only selection and omits both controls in Trash', async () => {
  setup({ disabled: true, navigationDisabled: false, readOnlyProject: true });
  startBatch(1);
  const dialog = openBatch();
  enterName(dialog);
  await within(dialog).findByText('复核.wav');
  chooseDirectory(dialog);
  await waitFor(() => expect(submitButton(dialog)).toBeEnabled());
  fireEvent.click(submitButton(dialog));
  await within(dialog).findByText('已导出 1 个，失败 0 个。');
  expect(invoke).toHaveBeenLastCalledWith('wav_export', { request: args([1]), identity, directory: target });
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  fireEvent.change(screen.getByLabelText('音频列表视图'), { target: { value: 'trash' } });
  expect(screen.queryByRole('button', { name: '导出 WAV…' })).toBeNull();
  fireEvent.contextMenu(screen.getByRole('button', { name: media[2].displayName }));
  expect(screen.queryByRole('menuitem', { name: '导出 WAV…' })).toBeNull();
});

it('uses the same targets for the batch and a checked row and only the row for an unchecked row', async () => {
  const { props, view } = setup();
  props.recycle.snapshot = { ...props.recycle.snapshot!, trashed: [] };
  view.rerender(<MediaList {...props} />);
  startBatch(0, 1);
  let dialog = openBatch();
  enterName(dialog);
  await within(dialog).findByText('复核_根目录_audio-1.wav');
  expect(invoke).toHaveBeenLastCalledWith('wav_export_preview', { request: args([0, 1]) });
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  dialog = openRow(1);
  enterName(dialog);
  await within(dialog).findByText('复核_根目录_audio-0.wav');
  expect(invoke).toHaveBeenLastCalledWith('wav_export_preview', { request: args([0, 1]) });
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  dialog = openRow(2);
  enterName(dialog);
  await within(dialog).findByText('复核.wav');
  expect(invoke).toHaveBeenLastCalledWith('wav_export_preview', { request: args([2]) });
});

it('blocks invalid and mixed previews and displays an individual export error', async () => {
  setup();
  startBatch(0, 1);
  const dialog = openBatch();
  invoke.mockRejectedValueOnce({ code: 'InvalidInput', message: '请修改名称', retryable: false });
  enterName(dialog, '../');
  await within(dialog).findByText('请修改名称');
  chooseDirectory(dialog);
  expect(submitButton(dialog)).toBeDisabled();

  const rows = names(args([0, 1]));
  invoke.mockResolvedValueOnce({ identity: { ...identity, mixed: true }, rows: [rows[0], { ...rows[1], status: 'nonWav', error: unsupported }] });
  enterName(dialog);
  await within(dialog).findByText('源文件不是 WAV，请调整选择');
  expect(submitButton(dialog)).toBeDisabled();

  const failureRow = { ...rows[1], status: 'failed', error: missing };
  invoke.mockResolvedValueOnce({ identity, rows: [rows[0], failureRow] });
  enterName(dialog, '复核');
  await within(dialog).findByText('源磁盘不可读取');
  await waitFor(() => expect(submitButton(dialog)).toBeEnabled());
  invoke.mockResolvedValueOnce([rows[0], failureRow]);
  fireEvent.click(submitButton(dialog));
  await within(dialog).findByText('已导出 1 个，失败 1 个。');
  expect(within(dialog).getByText('源磁盘不可读取')).toBeVisible();
  expect(invoke).toHaveBeenLastCalledWith('wav_export', { request: args([0, 1], '复核'), identity, directory: target });
});

it('ignores late previews and closes the draft when the active project changes', async () => {
  const { props, view } = setup();
  const dialog = openRow(0);
  let finish!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  enterName(dialog, '旧名称');
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('wav_export_preview', { request: args([0], '旧名称') }));
  enterName(dialog, '新名称');
  await within(dialog).findByText('新名称.wav');
  await act(async () => finish({ identity, rows: names(args([0], '旧名称')) }));
  expect(within(dialog).queryByText('旧名称.wav')).toBeNull();
  view.rerender(<MediaList {...props} projectOwner={{}} />);
  expect(screen.queryByRole('dialog', { name: '导出 WAV' })).toBeNull();
});

it('explains that an empty or whitespace-only export name is required', async () => {
  setup();
  const dialog = openRow(0);
  const name = within(dialog).getByRole('textbox', { name: '导出名称' });
  for (const value of ['', '   ']) {
    enterName(dialog, value);
    expect(within(dialog).getByText('请输入导出名称')).toBeVisible();
    expect(name).toHaveAccessibleDescription('请输入导出名称');
    expect(submitButton(dialog)).toBeDisabled();
  }
  expect(invoke).not.toHaveBeenCalled();
  enterName(dialog);
  expect(within(dialog).queryByText('请输入导出名称')).toBeNull();
  await within(dialog).findByText('复核.wav');
});

it('keeps batch selection locked on a writable project while mutation controls are busy', () => {
  setup({ disabled: true, navigationDisabled: false });
  fireEvent.click(screen.getByLabelText('多选音频'));
  expect(screen.getByRole('checkbox', { name: `选择音频 · ${media[0].displayName}` })).toBeDisabled();
  expect(screen.getByRole('button', { name: '导出 WAV…' })).toBeDisabled();
});

it('closes the active export draft and removes both entry points when navigation is disabled', async () => {
  const { props, view } = setup({ readOnlyProject: true });
  startBatch(0);
  const dialog = openBatch();
  enterName(dialog);
  await within(dialog).findByText('复核.wav');
  view.rerender(<MediaList {...props} disabled navigationDisabled />);
  expect(screen.queryByRole('dialog', { name: '导出 WAV' })).toBeNull();
  expect(screen.queryByRole('button', { name: '导出 WAV…' })).toBeNull();
  fireEvent.contextMenu(screen.getByRole('button', { name: media[0].displayName }));
  expect(screen.queryByRole('menuitem', { name: '导出 WAV…' })).toBeNull();
  view.rerender(<MediaList {...props} />);
  expect(screen.queryByRole('dialog', { name: '导出 WAV' })).toBeNull();
});
