import { it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MediaList } from './MediaList';
import { OrganizationController } from './organization';
import { RecycleController } from './recycle';
import { parseRecycleOperation, parseRecycleSnapshot, type RecycleSnapshot, type Recycle } from '../../bridge/recycle';
import fixture from '../../../tests/fixtures/document-v3.json';
const nonce='11111111-1111-4111-8111-111111111111';
const media=[0,1,2].map(i=>({...fixture.media[0],id:`00000000-0000-4000-8000-00000000000${i+1}`,displayName:`audio-${i}.wav`}));
function setup() {
  const head:Recycle={kind:'audio-annotator-recycle' as const,formatVersion:1 as const,projectId:fixture.projectId,revision:0,trashed:[],recentOperations:[]};
  const response:RecycleSnapshot={runtimeNonce:nonce,projectId:fixture.projectId,recycle:head};
  const api={get:vi.fn(async()=>response),apply:vi.fn(async()=>({...response,recycle:{...head,revision:1}}))};
  const recycle=new RecycleController(fixture.projectId,nonce,true,api);recycle.snapshot=head;
  const props={recycle,media,annotations:[],statuses:[],selectedId:media[0].id,disabled:false,onSelect:vi.fn(),onImport:vi.fn(),onRelink:vi.fn(),onHideBatch:vi.fn(async()=>{})};
  const view=render(<MediaList {...props}/>);return {props,api,recycle,view};
}
function folderFixture() {
  const s = setup();
  const organization = new OrganizationController(fixture.projectId, nonce, true, {get:vi.fn(),apply:vi.fn()});
  const branch = crypto.randomUUID(), leaf = crypto.randomUUID(), empty = crypto.randomUUID();
  const head = {
    kind: 'audio-annotator-organization' as const, formatVersion: 1 as const, projectId: fixture.projectId,
    revision: 3, layoutRevision: 2,
    folders: [{ id: branch, parentId: null, name: 'A' }, { id: leaf, parentId: branch, name: 'B' }, { id: empty, parentId: null, name: 'Empty' }],
    media: media.map((item, i) => ({ mediaId: item.id, originalFilename: item.displayName, folderId: i < 2 ? leaf : null })),
  };
  organization.snapshot = head;
  s.view.rerender(<MediaList {...s.props} organization={organization}/>);
  fireEvent.click(screen.getByLabelText('多选音频'));
  return { ...s, organization, head, branch, leaf, empty };
}

it('deletes an explicitly selected empty folder using Delete without recycling any audio', async () => {
  const s = folderFixture();
  const checkbox = screen.getByLabelText('选择文件夹 · Empty');
  fireEvent.click(checkbox);
  expect(checkbox).toBeChecked();
  fireEvent.keyDown(checkbox, { key: 'Delete' });
  expect(screen.getByRole('dialog', { name: '删除文件夹' })).toBeVisible();
  expect(s.api.apply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(checkbox).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: '删除文件夹' }));
  const response: RecycleSnapshot = {
    ...await s.api.get(),
    organization: { ...s.head, revision: 4, layoutRevision: 3, folders: s.head.folders.slice(0, 2) },
  };
  s.api.apply.mockResolvedValueOnce(response);
  fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
  await waitFor(() => expect(screen.queryByTitle('Empty')).toBeNull());
  expect(s.api.apply).toHaveBeenCalledExactlyOnceWith(fixture.projectId, 0, {
    operationId: expect.any(String), trash: true, mediaIds: [], folders: { expectedRevision: 3, folderIds: [s.empty] },
  });
  expect(screen.getByTitle('A')).toBeVisible();
});

it('confirms nested folders and individual audio together, retaining the same operation after a failed write', async () => {
  const s = folderFixture();
  fireEvent.click(screen.getByLabelText('选择文件夹 · A'));
  fireEvent.click(screen.getByLabelText('选择文件夹 · Empty'));
  fireEvent.click(screen.getByLabelText('选择音频 · audio-2.wav'));
  fireEvent.contextMenu(screen.getByTitle('A'));
  fireEvent.click(screen.getByRole('menuitem', { name: '删除选中项…' }));
  expect(screen.getByText(/将删除 3 个文件夹/)).toBeVisible();
  expect(screen.getByText('A/B')).toBeVisible();
  const response: RecycleSnapshot = {
    ...await s.api.get(),
    recycle: { ...s.recycle.snapshot!, revision: 1, trashed: media.map(item => ({mediaId:item.id,deletedBy:nonce})) },
    organization: { ...s.head, revision: 4, layoutRevision: 3, folders: [], media:s.head.media.map(m=>({...m,folderId:null})) },
  };
  s.api.apply.mockRejectedValueOnce({code:'SaveFailed',message:'写入失败',retryable:true}).mockResolvedValueOnce(response);
  fireEvent.click(screen.getAllByRole('button', { name: '移入回收站' }).at(-1)!);
  await screen.findByText(/写入失败/);
  fireEvent.click(screen.getByRole('button', { name: '核对并重试' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(s.api.apply.mock.calls[0]).toEqual(s.api.apply.mock.calls[1]);
  expect(s.api.apply).toHaveBeenCalledWith(fixture.projectId, 0, {
    operationId: expect.any(String), trash:true, mediaIds:media.map(m=>m.id),
    folders:{expectedRevision:3,folderIds:[s.branch,s.leaf,s.empty]},
  });
  expect(s.organization.snapshot?.folders).toEqual([]);
  expect(s.recycle.snapshot?.trashed).toHaveLength(3);
});

it.each(['partial', 'filter', 'hidden', 'files'])('keeps the directory for %s selection', async kind => {
  const s = folderFixture();
  if (kind === 'hidden') s.view.rerender(<MediaList {...s.props} organization={s.organization} hiddenMediaIds={[media[1].id]}/>);
  if (kind === 'filter') fireEvent.change(screen.getByLabelText('搜索音频'), {target:{value:'audio-0'}});
  if (kind !== 'filter') {
    fireEvent.click(screen.getByLabelText('展开文件夹 · A'));
    fireEvent.click(screen.getByLabelText('展开文件夹 · B'));
  }
  if (kind === 'files') {
    for (const m of media.slice(0, 2)) fireEvent.click(screen.getByLabelText('选择音频 · ' + m.displayName));
  } else {
    fireEvent.click(screen.getByLabelText('选择文件夹 · A'));
    if (kind === 'partial') fireEvent.click(screen.getByLabelText('选择音频 · audio-1.wav'));
  }
  fireEvent.click(screen.getByRole('button', {name:'移入回收站'}));
  expect(screen.queryByText(/将删除 .* 个文件夹/)).toBeNull();
  fireEvent.click(screen.getAllByRole('button', {name:'移入回收站'}).at(-1)!);
  await waitFor(() => expect(s.api.apply).toHaveBeenCalledExactlyOnceWith(fixture.projectId,0,{
    operationId:expect.any(String),trash:true,mediaIds:media.slice(0,kind==='files'?2:1).map(m=>m.id),
  }));
});

it('can select a matching empty folder by name, and drops the selection on a remote change', () => {
  const s = folderFixture();
  fireEvent.change(screen.getByLabelText('搜索音频'), {target:{value:'empty'}});
  const box = screen.getByLabelText('选择文件夹 · Empty');
  fireEvent.click(box);
  expect(box).toBeChecked();
  s.recycle.snapshot = {...s.recycle.snapshot!, revision: 1};
  s.view.rerender(<MediaList {...s.props} organization={s.organization}/>);
  expect(screen.getByLabelText('选择文件夹 · Empty')).not.toBeChecked();
  expect(screen.getByRole('button',{name:'移入回收站'})).toBeDisabled();
});

it('only selects contents of the current folder on Ctrl+A', () => {
  folderFixture();
  fireEvent.click(screen.getByTitle('A'));
  const box = screen.getByLabelText('选择文件夹 · A');
  fireEvent.keyDown(box, {ctrlKey:true,key:'a'});
  expect(box).toBePartiallyChecked();
  expect(screen.getByLabelText('选择文件夹 · B')).toBeChecked();
  fireEvent.click(screen.getByRole('button',{name:'移入回收站'}));
  expect(screen.getByText(/将删除 1 个文件夹/)).toBeVisible();
  expect(screen.getByText('A/B')).toBeVisible();
});

it('accepts folder-only trash but rejects empty, duplicate and restore folder operations', () => {
  const request = { operationId:nonce, mediaIds:[], trash:true, folders:{expectedRevision:0,folderIds:[nonce]} };
  expect(parseRecycleOperation(request)).toEqual(request);
  expect(() => parseRecycleOperation({...request,trash:false})).toThrow();
  expect(() => parseRecycleOperation({...request,folders:{expectedRevision:0,folderIds:[]}})).toThrow();
  expect(() => parseRecycleOperation({...request,folders:{expectedRevision:0,folderIds:[nonce,nonce]}})).toThrow();
});
it('search limits Ctrl+A, scope changes clear selection and hide commits one batch with undo',async()=>{
  const {props}=setup();fireEvent.click(screen.getByLabelText('多选音频'));
  fireEvent.click(screen.getByLabelText('全选筛选结果'));expect(screen.getByText('已选 3')).toBeVisible();
  fireEvent.change(screen.getByLabelText('搜索音频'),{target:{value:'audio-1'}});expect(screen.getByText('已选 0')).toBeVisible();
  fireEvent.change(screen.getByLabelText('搜索音频'),{target:{value:''}});expect(screen.getByText('已选 0')).toBeVisible();
  fireEvent.change(screen.getByLabelText('搜索音频'),{target:{value:'audio-1'}});
  fireEvent.keyDown(screen.getByRole('button',{name:'audio-1.wav'}),{key:'a',ctrlKey:true});expect(screen.getByText('已选 1')).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:'隐藏'}));await waitFor(()=>expect(props.onHideBatch).toHaveBeenCalledWith([media[1].id],true));
  await screen.findByRole('button',{name:'撤销'});fireEvent.click(screen.getByRole('button',{name:'撤销'}));await waitFor(()=>expect(props.onHideBatch).toHaveBeenCalledWith([media[1].id],false));
});
it('filename previews, ctrl/shift selects range, and Delete is scoped to file list',()=>{
  const {props,api}=setup();const row=screen.getByRole('button',{name:'audio-0.wav'});fireEvent.click(row);expect(props.onSelect).toHaveBeenCalledWith(media[0].id);
  fireEvent.click(row,{ctrlKey:true});fireEvent.click(screen.getByRole('button',{name:'audio-2.wav'}),{shiftKey:true});expect(screen.getByText('已选 3')).toBeVisible();
  const other=vi.fn();window.addEventListener('keydown',other);
  fireEvent.keyDown(row,{key:'Delete'});expect(screen.getByRole('dialog',{name:'移入共享回收站'})).toBeVisible();expect(other).not.toHaveBeenCalled();expect(api.apply).not.toHaveBeenCalled();window.removeEventListener('keydown',other);
});
it('context-menu batch entry anchors the next Shift range within the existing scope',()=>{
 const {props}=setup();fireEvent.contextMenu(screen.getByRole('button',{name:'audio-0.wav'}));
 fireEvent.click(screen.getByRole('menuitem',{name:'选择多个音频'}));
 fireEvent.click(screen.getByRole('button',{name:'audio-2.wav'}),{shiftKey:true});
 for(const file of media)expect(screen.getByLabelText(`选择音频 · ${file.displayName}`)).toBeChecked();
 expect(screen.getByText('已选 3')).toBeVisible();expect(props.onSelect).not.toHaveBeenCalled();
});
it('offline delete keeps immutable selection/operation ID for explicit retry',async()=>{
  const {api}=setup();api.apply.mockRejectedValueOnce({code:'SaveFailed',message:'NAS offline',retryable:true});
  fireEvent.click(screen.getByLabelText('多选音频'));fireEvent.click(screen.getByLabelText('全选筛选结果'));fireEvent.click(screen.getByRole('button',{name:'移入回收站'}));
  fireEvent.click(screen.getAllByRole('button',{name:'移入回收站'}).at(-1)!);await screen.findByText(/NAS offline/);expect(screen.getByText('已选 3')).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:'核对并重试'}));await waitFor(()=>expect(api.apply).toHaveBeenCalledTimes(2));expect(api.apply.mock.calls[0]).toEqual(api.apply.mock.calls[1]);
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
});
it('trash view only contains trashed files and restores rather than deleting twice',async()=>{
  const {recycle,api}=setup();recycle.snapshot={...recycle.snapshot!,revision:1,trashed:[{mediaId:media[1].id,deletedBy:nonce}]};
  fireEvent.change(screen.getByLabelText('音频列表视图'),{target:{value:'trash'}});expect(screen.queryByRole('button',{name:'audio-0.wav'})).toBeNull();
  const preview=vi.spyOn(recycle.purge,'begin').mockResolvedValue(false);
  fireEvent.click(screen.getByRole('button',{name:'audio-1.wav'}));fireEvent.keyDown(screen.getByRole('button',{name:'audio-1.wav'}),{key:'Delete'});expect(screen.getByRole('dialog',{name:'永久删除音频'})).toBeVisible();expect(preview).toHaveBeenCalledWith({kind:'selected',mediaIds:[media[1].id]});fireEvent.click(screen.getByRole('button',{name:'取消'}));
  fireEvent.click(screen.getByRole('button',{name:'恢复'}));fireEvent.click(screen.getByRole('button',{name:'恢复音频'}));await waitFor(()=>expect(api.apply).toHaveBeenCalled());expect((api.apply.mock.calls[0] as unknown[])[2]).toMatchObject({trash:false,mediaIds:[media[1].id]});
});
it('controller refreshes conflict but retains operation, refuses late old owner responses',async()=>{
  const {recycle,api}=setup();const draft=recycle.beginEdit({operationId:nonce,mediaIds:[media[0].id],trash:true});api.apply.mockRejectedValueOnce({code:'RevisionConflict',message:'changed',retryable:true});
  api.get.mockResolvedValue({...await api.get(),recycle:{...recycle.snapshot!,revision:3,trashed:[]}});
  await act(async()=>{expect(await recycle.submit(draft)).toBe(false);});expect(draft.expectedRevision).toBe(3);expect(recycle.error?.code).toBe('RevisionConflict');
  const before=recycle.snapshot;recycle.dispose();expect(await recycle.submit(draft)).toBe(false);expect(recycle.snapshot).toBe(before);
});
it('bridge rejects malformed and duplicate tombstones',()=>{
  const {recycle}=setup();const value={runtimeNonce:nonce,projectId:fixture.projectId,recycle:recycle.snapshot};expect(parseRecycleSnapshot(value)).toBe(value);
  expect(()=>parseRecycleSnapshot({...value,recycle:{...recycle.snapshot,trashed:[{mediaId:media[0].id,deletedBy:nonce},{mediaId:media[0].id,deletedBy:nonce}]}})).toThrow();
});

it('Shift range follows tree order rather than catalog insertion order',()=>{
 const {props,view}=setup();const c=new OrganizationController(fixture.projectId,nonce,true,{get:vi.fn(),apply:vi.fn()});
 c.snapshot={kind:'audio-annotator-organization',formatVersion:1,projectId:fixture.projectId,revision:0,layoutRevision:0,folders:[{id:nonce,parentId:null,name:'folder'}],media:media.map((m,i)=>({mediaId:m.id,folderId:i?nonce:null,originalFilename:m.displayName}))};
 view.rerender(<MediaList {...props} organization={c}/>);fireEvent.click(screen.getByLabelText('展开文件夹 · folder'));
 fireEvent.click(screen.getByRole('button',{name:'audio-0.wav'}),{ctrlKey:true});fireEvent.click(screen.getByRole('button',{name:'audio-2.wav'}),{shiftKey:true});
 expect(screen.getByText('已选 2')).toBeVisible();expect(screen.getByLabelText('选择音频 · audio-1.wav')).not.toBeChecked();
});
