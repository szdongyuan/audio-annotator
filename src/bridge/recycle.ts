import { invoke } from '@tauri-apps/api/core';
import { normalizeError } from './client';
import { organizationCheck as check, organizationShape as shape, organizationUuid as uuid, parseOrganization, type Organization } from './organization';
export interface FolderRemoval { expectedRevision: number; folderIds: string[] }
export interface RecycleOperation { operationId: string; mediaIds: string[]; trash: boolean; folders?: FolderRemoval }
export interface Recycle { kind:'audio-annotator-recycle'; formatVersion:1; projectId:string; revision:number; trashed:{mediaId:string;deletedBy:string}[]; recentOperations:{operationId:string;payloadHash:string;actorId:string}[] }
export interface RecycleSnapshot { runtimeNonce:string; projectId:string; recycle:Recycle; organization?: Organization }
const integer=(v:unknown)=>check(Number.isSafeInteger(v)&&(v as number)>=0);
export function parseRecycleOperation(v:unknown):RecycleOperation {
  const removing = !!v && typeof v === 'object' && Object.hasOwn(v, 'folders');
  const ids = (allowEmpty: boolean) => (value: unknown) => {
    check(Array.isArray(value) && (allowEmpty || value.length > 0) && value.length <= 10000 && new Set(value).size === value.length);
    value.forEach(uuid);
  };
  shape(v, {
    operationId: uuid, mediaIds: ids(removing), trash: value => check(removing ? value === true : typeof value === 'boolean'),
    ...(removing ? { folders: (value: unknown) => shape(value, { expectedRevision: integer, folderIds: ids(false) }) } : {}),
  });
  return v as RecycleOperation;
}
export function parseRecycleSnapshot(v:unknown, withFolders = false):RecycleSnapshot {
  shape(v,{runtimeNonce:uuid,projectId:uuid,...(withFolders ? {organization:parseOrganization} : {}),recycle:v=>{
    shape(v,{kind:v=>check(v==='audio-annotator-recycle'),formatVersion:v=>check(v===1),projectId:uuid,revision:integer,
      trashed:v=>{check(Array.isArray(v)&&v.length<=10000);v.forEach(m=>shape(m,{mediaId:uuid,deletedBy:uuid}));check(new Set(v.map(m=>m.mediaId)).size===v.length);},
      recentOperations:v=>{check(Array.isArray(v)&&v.length<=64);v.forEach(r=>shape(r,{operationId:uuid,payloadHash:v=>check(typeof v==='string'&&/^[0-9a-f]{64}$/.test(v)),actorId:uuid}));check(new Set(v.map(r=>r.operationId)).size===v.length);}});
  }});
  const result=v as RecycleSnapshot;check(result.projectId===result.recycle.projectId);
  if (withFolders) check(result.organization?.projectId === result.projectId);
  return result;
}
export function createRecycleClient(runtimeNonce:string) {
  uuid(runtimeNonce);
  const call=async(name:string,projectId:string,args:Record<string,unknown>={})=>{
    uuid(projectId);
    try{const value=parseRecycleSnapshot(await invoke(name,{binding:{runtimeNonce,projectId},...args}), !!args.folders);check(value.runtimeNonce===runtimeNonce&&value.projectId===projectId);return value;}catch(e){throw normalizeError(e);}
  };
  return {
    get: (id: string) => call('recycle_get', id),
    apply: (id: string, expectedRevision: number, request: RecycleOperation) => {
      integer(expectedRevision);
      const { folders, ...operation } = parseRecycleOperation(request);
      return call('recycle_apply', id, { expectedRevision, operation, ...(folders ? { folders } : {}) });
    },
  };
}
export type RecycleCommands=ReturnType<typeof createRecycleClient>;
