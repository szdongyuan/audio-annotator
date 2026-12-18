import { runtimeInvoke } from './runtimeInvoke';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {parseAppError, type AppError,type Region } from './types';
export type AuditionMode='original'|'processed'|'selection';
export type SelectionSource='original'|'processed';
export type PlaybackRate='normal'|'half';
export interface PlaybackOptions { mode:AuditionMode;selectionSource:SelectionSource;bypass:boolean;looping:boolean;volume:number;deviceId:string|null }
export interface OutputDevice {id:string;name:string;isDefault:boolean}
export interface PresentationStatus {ringExhausted:boolean;scheduledFrames:number;callbackNanos:number|null;tailNanos:number|null;ringExhaustedNanos:number|null;pendingTailFrames:number;tailNonSilent:boolean;drained:boolean}
export interface PlaybackStatus { generation:number;projectId:string|null;mediaId:string|null;state:'stopped'|'buffering'|'playing'|'paused'|'ended'|'error';rate:PlaybackRate;positionSeconds:number;startSeconds:number;firstSeconds:number;endSeconds:number;consumedFrames:number;presentation:PresentationStatus;underrunFrames:number;deviceName:string|null;deviceRate:number;deviceChannels:number;error:AppError|null }
export interface PlaybackRequest {projectId:string;mediaId:string;mode:{mode:'original'|'processed'}|{mode:'selection';region:Region;selectionSource:SelectionSource};rate?:PlaybackRate;bypass:boolean;looping:boolean;volume:number;monitorGainDb:number;deviceId:string|null;seekSeconds:number|null;play:boolean;preserveEnd?:boolean}
export const emptyPlayback:PlaybackStatus={generation:0,projectId:null,mediaId:null,state:'stopped',rate:'normal',positionSeconds:0,startSeconds:0,firstSeconds:0,endSeconds:0,consumedFrames:0,presentation:{ringExhausted:false,scheduledFrames:0,callbackNanos:null,tailNanos:null,ringExhaustedNanos:null,pendingTailFrames:0,tailNonSilent:false,drained:false},underrunFrames:0,deviceName:null,deviceRate:0,deviceChannels:0,error:null};
export interface MonitorGainRequest {projectId:string;mediaId:string;generation:number;monitorGainDb:number}
const requireValid=(value:unknown)=>{if(!value)throw new Error('Invalid playback boundary');};
const object=(value:unknown,keys:string[],optionalKey?:string)=>{
 requireValid(value!==null&&typeof value==='object'&&!Array.isArray(value));
 const v=value as Record<string,unknown>;
 const keyCount=keys.length+(optionalKey!==undefined&&Object.hasOwn(v,optionalKey)?1:0);
 requireValid(Object.keys(v).length===keyCount&&keys.every(k=>Object.hasOwn(v,k)));
 return v;
};
const requiredStatusKeys=Object.keys(emptyPlayback).filter(key=>key!=='rate');
const validRate=(value:unknown)=>value==='normal'||value==='half';
const nonnegative=(v:unknown)=>requireValid(typeof v==='number'&&Number.isFinite(v)&&v>=0);
const integer=(v:unknown)=>{nonnegative(v);requireValid(Number.isSafeInteger(v));};
const uuid=(v:unknown)=>requireValid(typeof v==='string'&&/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v)&&v!=='00000000-0000-0000-0000-000000000000');
export function validMonitorGain(db:number){return Number.isFinite(db)&&db>=-60&&db<=24;}
export function parseMonitorGainRequest(value:unknown):MonitorGainRequest {
 const v=object(value,['projectId','mediaId','generation','monitorGainDb']);uuid(v.projectId);uuid(v.mediaId);integer(v.generation);requireValid(validMonitorGain(v.monitorGainDb as number));return value as MonitorGainRequest;
}
export function parsePlaybackStatus(value:unknown):PlaybackStatus {
 const v=object(value,requiredStatusKeys,'rate');integer(v.generation);
 const hasRate=Object.hasOwn(v,'rate');
 if(hasRate)requireValid(validRate(v.rate));
 for(const key of ['projectId','mediaId'])if(v[key]!==null)uuid(v[key]);
 requireValid(['stopped','buffering','playing','paused','ended','error'].includes(v.state as string));
 for(const key of ['positionSeconds','startSeconds','firstSeconds','endSeconds'])nonnegative(v[key]);
 for(const key of ['consumedFrames','underrunFrames','deviceRate','deviceChannels'])integer(v[key]);
 requireValid(v.deviceName===null||typeof v.deviceName==='string');if(v.error!==null)parseAppError(v.error);
 const timing=object(v.presentation,Object.keys(emptyPlayback.presentation));
 for(const key of ['ringExhausted','tailNonSilent','drained'])requireValid(typeof timing[key]==='boolean');
 for(const key of ['scheduledFrames','pendingTailFrames'])integer(timing[key]);
 for(const key of ['callbackNanos','tailNanos','ringExhaustedNanos'])if(timing[key]!==null)integer(timing[key]);
 const status=value as PlaybackStatus;
 return hasRate?status:{...status,rate:'normal'};
}

let progressSample: Promise<PlaybackStatus | null> | undefined;
function readProgressSample() {
  progressSample ??= runtimeInvoke()<unknown>('playback_progress_sample')
    .then(value => value === null ? null : parsePlaybackStatus(value))
    .catch(() => null)
    .finally(() => { progressSample = undefined; });
  return progressSample;
}

async function listenProgress(callback: (status: PlaybackStatus) => void) {
  let alive = true, pending = false, terminalVersion = 0;
  const unlisten = await listen<unknown>('playback-progress', ({ payload }) => {
    if (!alive) return;
    if (payload === null) {
      if (pending) return;
      pending = true;
      const version = terminalVersion;
      void readProgressSample().then(status => {
        pending = false;
        if (alive && status && version === terminalVersion) callback(status);
      });
      return;
    }
    let status: PlaybackStatus;
    try { status = parsePlaybackStatus(payload); }
    catch { return; }
    terminalVersion++;
    callback(status);
  });
  return () => { alive = false; unlisten(); };
}

export function createPlaybackClient(runtimeNonce?: string) {
 const invoke = runtimeInvoke(runtimeNonce);
return {
 available:isTauri,
 devices:()=>invoke<OutputDevice[]>('playback_devices'),
 configure:async(request:PlaybackRequest)=>{
  requireValid(validMonitorGain(request.monitorGainDb));
  if(Object.hasOwn(request,'rate'))requireValid(validRate(request.rate));
  if(Object.hasOwn(request,'preserveEnd'))requireValid(typeof request.preserveEnd==='boolean');
  return parsePlaybackStatus(await invoke<unknown>('playback_configure',{request}));
 },
 monitorGain:async(request:MonitorGainRequest)=>{parseMonitorGainRequest(request);const status=parsePlaybackStatus(await invoke<unknown>('playback_monitor_gain',{request}));requireValid(status.projectId===request.projectId&&status.mediaId===request.mediaId&&status.generation===request.generation);return status;},
 control:async(action:'pause'|'stop'|'reset')=>parsePlaybackStatus(await invoke<unknown>('playback_control',{action})),
 listen:listenProgress,
};

}
export const playbackClient = createPlaybackClient();
