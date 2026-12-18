import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import fixture from '../../../tests/fixtures/document-v3.json';
import type { OrganizationFolder } from '../../bridge/organization';
import { FolderPicker } from './FolderPicker';
import { organizationIndex } from './organization';

function indexFor(folders: OrganizationFolder[]) {
  return organizationIndex({
    kind: 'audio-annotator-organization', formatVersion: 1, projectId: fixture.projectId,
    revision: 0, layoutRevision: 0, media: [], folders,
  }, new Set());
}

it('renders only a window of 10,000 folders and finds a distant matching path by keyboard', () => {
  const folders = Array.from({ length: 10000 }, (_, n) => ({
    id: String(n), parentId: null, name: `record-${n}`,
  }));
  const choose = vi.fn();
  render(<FolderPicker index={indexFor(folders)} value={null} onPick={choose}
    label="搜索目标文件夹" rootLabel="项目根目录"/>);
  const search = screen.getByRole('combobox');
  const tree = screen.getByRole('tree');
  expect(within(tree).getAllByRole('treeitem').length).toBeLessThan(30);
  expect(within(tree).queryByRole('treeitem', { name: 'record-9999' })).toBeNull();
  fireEvent.scroll(tree, { target: { scrollTop: 9990 * 42 } });
  expect(within(tree).getAllByRole('treeitem').length).toBeLessThan(30);
  expect(within(tree).getByRole('treeitem', { name: 'record-9999' })).toBeVisible();
  fireEvent.change(search, { target: { value: 'record-9999' } });
  expect(screen.getAllByRole('option')).toHaveLength(1);
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect(search).toHaveAttribute('aria-activedescendant', screen.getByRole('option').id);
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(choose).toHaveBeenCalledExactlyOnceWith('9999');
});

it('searches across collapsed branches and distinguishes identical folder names by path', () => {
  const index = indexFor([
    { id: 'a', parentId: null, name: '1201zs' },
    { id: 'b', parentId: null, name: '1202zs' },
    { id: 'a-record', parentId: 'a', name: 'record-80272' },
    { id: 'b-record', parentId: 'b', name: 'record-80272' },
    { id: 'a-audio', parentId: 'a-record', name: 'audio' },
    { id: 'b-audio', parentId: 'b-record', name: 'audio' },
  ]);
  const choose = vi.fn();
  render(<FolderPicker index={index} value={undefined} onPick={choose}
    label="搜索文件夹" rootLabel="全部音频" recent={['a-audio', 'deleted']}/>);
  const search = screen.getByRole('combobox');
  fireEvent.click(screen.getByRole('button', { name: '展开目录 · 1201zs' }));
  expect(screen.getByRole('treeitem', { name: '1201zs/record-80272' })).toBeVisible();
  fireEvent.change(search, { target: { value: '80272 audio' } });
  expect(screen.getAllByRole('option')).toHaveLength(2);
  fireEvent.change(search, { target: { value: '1202zs 80272 audio' } });
  const result = screen.getByRole('option', { name: '1202zs/record-80272/audio' });
  expect(result).toHaveTextContent('1202zs/record-80272');
  fireEvent.click(within(result).getByRole('button', { name: '1202zs/record-80272/audio' }));
  expect(choose).toHaveBeenCalledWith('b-audio');
  fireEvent.change(search, { target: { value: '' } });
  expect(screen.getByRole('treeitem', { name: '1201zs/record-80272' })).toBeVisible();
  expect(screen.getByText('最近使用')).toBeVisible();
  expect(screen.queryByText('deleted')).toBeNull();
});
