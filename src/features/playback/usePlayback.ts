import { createContext,useContext,useEffect,useRef,useState } from 'react';
import { emptyPlayback,playbackClient,validMonitorGain,type PlaybackOptions,type PlaybackRate,type PlaybackStatus,type OutputDevice } from '../../bridge/playback';
import type { ProjectDocument,Region,PlaybackMix,AppError } from '../../bridge/types';
import { normalizeError } from '../../bridge/client';
import type { ActiveProject } from '../project/useProjectLifecycle';
import { menuIsOpen } from '../../components/menu/menuModel';
import { resolveIntent, type PlaybackIntent, type WorkspaceSoundVersion } from './playbackIntent';
import { validRegion } from '../selection/state';
import { useLocalSettings } from '../settings/localSettings';
import { validSessionCues } from '../project/session';
import {PlaybackStatusStore,samePlaybackControl} from './statusStore';
import {seekKeyDelta,type SeekKeyEvent} from './keyboardSeek';
export function audioSignature(doc:ProjectDocument|undefined,id:string|null){const m=doc?.media.find(m=>m.id===id);return JSON.stringify(m&&[m.id,m.sha256,m.sourceRef,m.sampleRate,m.frameCount,m.channelCount,doc?.edits.filter(e=>e.region.mediaId===id),doc?.playbackMix[m.id]]);}
export function actualSource(mode:PlaybackOptions['mode'],source:PlaybackOptions['selectionSource'],bypass:boolean){return mode==='selection'?(source==='original'||bypass?'原始选区':'处理后选区'):mode==='original'||bypass?'原音':'处理后';}
export function playbackShortcut(e:{key:string;target:EventTarget|null;ctrlKey?:boolean;metaKey?:boolean;altKey?:boolean}){return !menuIsOpen()&&e.key===' '&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!(e.target instanceof Element&&(e.target.closest('input,textarea,select,[role="dialog"],[role="alertdialog"],[contenteditable]:not([contenteditable="false"])') || e.target.closest('button') && !e.target.closest('button.media-select[data-media-id]')));}
type MonitorState={monitorGainDb:number;mediaMonitorGainDb:Record<string,number|null>};
type PlaybackApi=Omit<typeof playbackClient,'monitorGain'> & Partial<Pick<typeof playbackClient,'monitorGain'>>;
type PlaybackScope=ReturnType<typeof resolveIntent>;
type RateConfiguration={intent:PlaybackIntent;scope:PlaybackScope;seconds:number|null;play:boolean;explicitPlay:boolean;cueSetsNextStart:boolean;failed:boolean};
const liveStream=(status:PlaybackStatus)=>['buffering','playing','paused'].includes(status.state);
export function usePlayback(active:ActiveProject|null,selectedMediaId:string|null,selection:Region|undefined,injectedApi:PlaybackApi=playbackClient){
 const local=useLocalSettings(),localRef=useRef(local);localRef.current=local;
 const api=active?.commands?.playback??injectedApi;
 const [sourceId,setSourceId]=useState(selectedMediaId),[options,setOptions]=useState<PlaybackOptions>({mode:'processed',selectionSource:'processed',bypass:false,looping:false,volume:.75,deviceId:null});
 const [sessionRate,setSessionRate]=useState<{owner:ActiveProject|null;rate:PlaybackRate}>({owner:active,rate:'normal'});
 const rate=sessionRate.owner===active?sessionRate.rate:'normal';
 const [status,setControlStatus]=useState<PlaybackStatus>(emptyPlayback),[devices,setDevices]=useState<OutputDevice[]>([]),[error,setError]=useState<AppError|null>(null);
 const [statusStore]=useState(()=>new PlaybackStatusStore());
 const setStatus=(next:PlaybackStatus|((before:PlaybackStatus)=>PlaybackStatus))=>{const before=statusStore.getSnapshot(),value=typeof next==='function'?next(before):next;statusStore.publish(value);if(!samePlaybackControl(before,value))setControlStatus(value);};
 const [playing,setPlaying]=useState(false);
 const [monitor,setMonitor]=useState<MonitorState>({monitorGainDb:0,mediaMonitorGainDb:{}});
 const [monitorError,setMonitorError]=useState<AppError|null>(null);
 const monitorRef=useRef(monitor),statusRef=useRef(status);
 const effectiveMonitor=(id:string|null)=>{const settings=localRef.current,global=settings?.value.playback.monitorGainDb,projectId=active?.store.snapshot.document.projectId;if(global!==undefined)return id&&projectId?settings!.override(projectId,id).monitorGainDb??global:global;return id?(monitorRef.current.mediaMonitorGainDb[id]??monitorRef.current.monitorGainDb):monitorRef.current.monitorGainDb;};
 const [workspaceSource,setWorkspaceSource]=useState<WorkspaceSoundVersion>('processed');
 const [cues,setCues]=useState<Record<string,number>>({});
 const intent=useRef<PlaybackIntent>({kind:'automatic'}),resumable=useRef(false);
 const cueDeactivation=useRef(false);
 const acceptedGeneration=useRef(0);
 const pendingIntent=useRef<{serial:number;event:PlaybackStatus|null;explicitPlay?:{owner:ActiveProject;mediaId:string}}|null>(null);
 const pendingSeek=useRef<{serial:number;owner:ActiveProject;mediaId:string;seconds:number;fromPause:boolean}|null>(null);
 const configuredPlayback=useRef<{owner:ActiveProject;intent:PlaybackIntent;scope:PlaybackScope}|null>(null);
 const rateConfiguration=useRef<RateConfiguration|null>(null);
 const configuredKey=useRef('');
 const desired=useRef(false),activated=useRef(false),sequence=useRef(0),tail=useRef<Promise<unknown>>(Promise.resolve()),current=useRef({active,sourceId,selection,options,workspaceSource,rate});current.current={active,sourceId,selection,options,workspaceSource,rate};
 useEffect(()=>active?.lifecycle.registerBackgroundGuard(()=>!desired.current&&!activated.current&&!resumable.current&&!pendingIntent.current&&!liveStream(statusRef.current)),[active]);
 const resolved=()=>{const n=current.current;return resolveIntent(intent.current,n.sourceId,n.selection,n.workspaceSource);};
 const configurationKey=(scope=resolved())=>{const n=current.current;return JSON.stringify([audioSignature(n.active?.store.snapshot.document,scope.mediaId),n.options,n.rate,scope]);};
 const clearIntent=()=>{intent.current={kind:'automatic'};resumable.current=false;activated.current=false;configuredKey.current='';configuredPlayback.current=null;pendingSeek.current=null;rateConfiguration.current=null;};
 const setDesired=(value:boolean)=>{desired.current=value;setPlaying(value);};
 const pendingPosition=(owner:ActiveProject,mediaId:string|null,includePausedSeek=false)=>{
   const seek=pendingSeek.current;
   if(seek?.serial!==sequence.current||seek.owner!==owner||seek.mediaId!==mediaId)return undefined;
   // A new arrow seek after Pause keeps its existing presented-position origin.
   return !seek.fromPause||includePausedSeek?seek.seconds:undefined;
 };
 const presentedPosition=(owner:ActiveProject,mediaId:string|null)=>{
   const stream=statusRef.current;
   return stream.projectId===owner.store.snapshot.document.projectId&&stream.mediaId===mediaId?stream.positionSeconds:undefined;
 };
 const rateChangePending=()=>!!rateConfiguration.current&&!rateConfiguration.current.failed&&(!!pendingIntent.current||statusRef.current.state==='buffering');
 const matchesSource=(s:PlaybackStatus)=>s.generation>=acceptedGeneration.current&&(!s.projectId||s.projectId===current.current.active?.store.snapshot.document.projectId)&&(!s.mediaId||s.mediaId===current.current.sourceId);
 const accept=(s:PlaybackStatus)=>{
   if(!matchesSource(s))return;
   acceptedGeneration.current=s.generation;statusRef.current=s;setStatus(s);
   if(s.state==='ended'||s.state==='error'){
     const previous=rateConfiguration.current;
     setDesired(false);clearIntent();
     if(s.state==='error'&&previous)rateConfiguration.current={...previous,seconds:s.positionSeconds,failed:true};
   }
   if(s.error)setError(s.error);
 };
 // Until a command acknowledges its generation, events cannot identify which
 // control intent they belong to. Keep only the latest event, without changing intent.
 const progress=(s:PlaybackStatus)=>{
   if(!matchesSource(s))return;
   const pending=pendingIntent.current;
   if(pending){if(!pending.event||s.generation>=pending.event.generation)pending.event=s;return;}
   const failed=rateConfiguration.current;
   if(failed?.failed&&s.generation===acceptedGeneration.current){
     // The previous stream can end after rejection. Release its lifecycle
     // guard while keeping the failed request visible and retryable.
     if(!liveStream(s)){statusRef.current=s;clearIntent();rateConfiguration.current=failed;}
     return;
   }
   accept(s);
 };
 const acknowledge=(serial:number,s:PlaybackStatus,replayProgress:boolean)=>{
   if(serial!==sequence.current)return;
   if(pendingSeek.current?.serial===serial)pendingSeek.current=null;
   const event=pendingIntent.current?.serial===serial?pendingIntent.current.event:null;pendingIntent.current=null;
   accept(s);
   // A configure returns its initial buffering snapshot. Its worker may already
   // have emitted playing/end/error; replay only events for that new generation.
   // A pause/stop response instead acknowledges the user's latest control state.
   if(replayProgress&&event&&event.generation>=s.generation)accept(event);
 };
 const rejectIntent=(serial:number,cause:unknown)=>{
   if(serial!==sequence.current)return;
   if(pendingSeek.current?.serial===serial)pendingSeek.current=null;
   const event=pendingIntent.current?.event;
   pendingIntent.current=null;setDesired(false);
   // A rejection does not prove that a previously acknowledged stream stopped.
   // A retained native terminal event does; failed first configure is idle too.
   if(event&&matchesSource(event)){acceptedGeneration.current=event.generation;statusRef.current=event;}
   const previous=rateConfiguration.current;
   if(!liveStream(statusRef.current))clearIntent();
   if(previous)rateConfiguration.current={...previous,failed:true};
   const failure=normalizeError(cause);setError(failure);setStatus(s=>({...s,state:'error',error:failure}));
 };
 const refreshDevices=()=>{if(api.available())void api.devices().then(setDevices).catch(e=>setError(normalizeError(e)));};
 const configure=(seekSeconds:number|null=null,{rateChange=false,pausing=false,explicitPlay=false,userSeek=false,retryScope}: {rateChange?:boolean;pausing?:boolean;explicitPlay?:boolean;userSeek?:boolean;retryScope?:PlaybackScope}={})=>{
   const now=current.current;if(now.active!==active||!now.active||now.active.store.editingDisabled)return;
   const changingRate=rateChange||rateChangePending();
   const cueSetsNextStart=changingRate&&!desired.current&&!userSeek&&(
     rateConfiguration.current?.cueSetsNextStart===true||(activated.current&&!resumable.current)
   );
   // A cue changes what the next Play starts. Rate-only requests still use the parked stream's scope.
   const configured=configuredPlayback.current;
   const parked=cueSetsNextStart&&configured?.owner===now.active&&configured.scope.mediaId===now.sourceId?configured:null;
   const requestIntent=retryScope?intent.current:parked?.intent??intent.current;
   const r=retryScope??parked?.scope??resolved();if(!r.mediaId)return;
   const doc=now.active.store.snapshot.document,media=doc.media.find(m=>m.id===r.mediaId);
   if(!media||r.region&&!validRegion(doc,r.region))return;
   const pendingPlay=pendingIntent.current?.explicitPlay;
   const isExplicitPlay=desired.current&&(explicitPlay||(pendingPlay?.owner===now.active&&pendingPlay.mediaId===r.mediaId));
   const pending=pendingPosition(now.active,r.mediaId,true);
   const carriesPausedSeek=seekSeconds===null&&pending!==undefined&&pendingSeek.current?.fromPause===true;
   if(changingRate||carriesPausedSeek)seekSeconds=seekSeconds??pending??null;
   if(changingRate){
     rateConfiguration.current={intent:requestIntent,scope:r,seconds:seekSeconds,play:desired.current,explicitPlay:isExplicitPlay,cueSetsNextStart,failed:false};
   }else rateConfiguration.current=null;
   if(now.sourceId!==r.mediaId){current.current={...now,sourceId:r.mediaId};setSourceId(r.mediaId);}
   const serial=++sequence.current;
   pendingIntent.current={serial,event:null,explicitPlay:isExplicitPlay?{owner:now.active,mediaId:r.mediaId}:undefined};
   activated.current=true;resumable.current=!cueSetsNextStart;setError(null);
   pendingSeek.current=seekSeconds===null?null:{serial,owner:now.active,mediaId:r.mediaId,seconds:seekSeconds,fromPause:pausing||(carriesPausedSeek&&!desired.current)};
   configuredKey.current=configurationKey(r);
   const preserveEnd=changingRate&&seekSeconds===null&&!isExplicitPlay;
   const request={projectId:doc.projectId,mediaId:r.mediaId,mode:r.region?{mode:'selection' as const,region:r.region,selectionSource:r.source}:{mode:r.source},bypass:false,looping:now.options.looping,volume:now.options.volume,deviceId:now.options.deviceId,rate:now.rate,seekSeconds,play:desired.current,monitorGainDb:effectiveMonitor(r.mediaId),...(preserveEnd?{preserveEnd}: {})};
   const owner=now.active,capturedApi=api;
   tail.current=tail.current.catch(()=>{}).then(async()=>{
     if(serial!==sequence.current||current.current.active!==owner)return;
     const result=await capturedApi.configure({...request,monitorGainDb:effectiveMonitor(request.mediaId)});
     if(serial!==sequence.current||current.current.active!==owner)return;
     if(!result.error&&result.rate!==request.rate){
       if(matchesSource(result)){acceptedGeneration.current=result.generation;statusRef.current=result;}
       rateConfiguration.current??={intent:requestIntent,scope:r,seconds:request.seekSeconds??result.positionSeconds,play:request.play,explicitPlay:isExplicitPlay,cueSetsNextStart,failed:false};
       rejectIntent(serial,{code:'DeviceFailed',message:'原生播放未应用所选倍速',retryable:true} satisfies AppError);
       return;
     }
     if(!result.error&&result.projectId===request.projectId&&result.mediaId===request.mediaId&&matchesSource(result)){
       configuredPlayback.current={owner,intent:requestIntent,scope:r};
     }
     acknowledge(serial,result,true);
   }).catch(e=>{if(current.current.active===owner)rejectIntent(serial,e);});
 };
 const control=(action:'pause'|'stop'|'reset')=>{
   const capturedApi=api,owner=active;
   if(current.current.active!==owner)return;
   setDesired(false);pendingSeek.current=null;rateConfiguration.current=null;
   const serial=++sequence.current;pendingIntent.current={serial,event:null};
   if(action!=='pause')clearIntent();
   tail.current=tail.current.catch(()=>{}).then(async()=>{
     if(current.current.active!==owner)return;
     const result=await capturedApi.control(action);
     if(current.current.active!==owner)return;
     // A new cue can cancel the separate seek while the native Pause still applies.
     if(action==='pause'&&serial!==sequence.current&&!pendingIntent.current&&!desired.current)accept(result);
     else acknowledge(serial,result,false);
   }).catch(e=>{if(current.current.active===owner)rejectIntent(serial,e);});
   return tail.current;
 };
 const setRate=(next:PlaybackRate)=>{
   const now=current.current;
   if(now.active!==active||!active||active.store.editingDisabled||next===now.rate||!active.store.snapshot.document.media.some(m=>m.id===now.sourceId))return;
   now.rate=next;setSessionRate({owner:active,rate:next});
   if(activated.current)configure(null,{rateChange:true});
 };
 const selectSource=(id:string|null)=>{if(current.current.active!==active||id===current.current.sourceId)return;control('reset');current.current={...current.current,sourceId:id};setSourceId(id);statusRef.current=emptyPlayback;setStatus(emptyPlayback);};
 const startIntent=(next:PlaybackIntent)=>{if(current.current.active!==active)return;if(activated.current)control('stop');intent.current=next;setDesired(true);configure(resolved().start,{explicitPlay:true});};
 const playSelection=(region:Region,sourceOverride?:WorkspaceSoundVersion)=>{
   const owner=current.current.active;if(!owner||owner.store.editingDisabled||!validRegion(owner.store.snapshot.document,region))return;
   startIntent({kind:'explicit-selection',region:{...region},sourceOverride});
 };
 const playFile=()=>{const id=current.current.sourceId;if(id)startIntent({kind:'explicit-file',mediaId:id});};
 const validCue=(owner:ActiveProject,id:string,seconds:number)=>{const m=owner.store.snapshot.document.media.find(m=>m.id===id);return owner===current.current.active&&!owner.store.editingDisabled&&!!m&&Number.isFinite(seconds)&&seconds>=0&&seconds*m.sampleRate<m.frameCount;};
 const playFrom=(owner:ActiveProject,id:string,seconds:number)=>{if(validCue(owner,id,seconds))startIntent({kind:'explicit-cue',mediaId:id,seconds});};
 const setCue=(owner:ActiveProject,id:string,seconds:number)=>{
   if(owner!==current.current.active||owner.store.editingDisabled||!owner.store.snapshot.document.media.some(m=>m.id===id)||!Number.isFinite(seconds)||seconds<0)return;
   setCues(c=>({...c,[id]:seconds}));resumable.current=false;
   if(desired.current){
     if(current.current.selection)cueDeactivation.current=true;
     return;
   }
   const rateRequest=rateConfiguration.current;
   if(rateRequest&&!rateRequest.play){
     rateRequest.cueSetsNextStart=true;
     if(rateRequest.failed&&rateRequest.seconds!==null){
       rateRequest.seconds=null;
       const parked=configuredPlayback.current;
       if(parked?.owner===owner&&parked.scope.mediaId===current.current.sourceId&&parked.scope.mediaId===rateRequest.scope.mediaId){
         rateRequest.intent=parked.intent;
         rateRequest.scope=parked.scope;
       }
     }
   }
   if(pendingSeek.current){
     pendingSeek.current=null;
     // Drop the old seek while still applying the selected rate to the paused stream.
     if(rateChangePending())configure(null,{rateChange:true});
     else{++sequence.current;pendingIntent.current=null;}
   }
   intent.current={kind:'automatic'};
 };
 const seekShortcut=(event:SeekKeyEvent):boolean=>{
   const delta=seekKeyDelta(event),now=current.current;
   if(delta===null||now.active!==active||!active||active.store.editingDisabled)return false;
   const r=resolved(),document=active.store.snapshot.document,source=document.media.find(m=>m.id===r.mediaId);
   if(!source||r.region&&!validRegion(document,r.region))return false;
   const first=r.region?.startSeconds??0,end=r.region?.endSeconds??source.frameCount/source.sampleRate;
   const pending=pendingPosition(active,r.mediaId),presented=presentedPosition(active,r.mediaId);
   let position=r.start;
   if(pending!==undefined)position=pending;
   else if((desired.current||resumable.current)&&presented!==undefined)position=presented;
   else if(!r.region){
     if(r.mediaId&&validCue(active,r.mediaId,cues[r.mediaId]))position=cues[r.mediaId];
     else if(presented!==undefined)position=presented;
   }
   configure(Math.max(first,Math.min(end,position+delta)),{userSeek:true});
   return true;
 };
 const restoreCues=(owner:ActiveProject,value:Record<string,number>)=>{if(owner===current.current.active)setCues(validSessionCues(value,owner.store.snapshot.document,owner.collaboration?.hiddenMediaIds));};
 useEffect(()=>{clearIntent();if(sessionRate.owner!==active)setSessionRate({owner:active,rate:'normal'});const prefs=active?.collaboration?.preferences;
 const restoredMonitor={monitorGainDb:prefs?.monitorGainDb??0,mediaMonitorGainDb:{...prefs?.mediaMonitorGainDb}};monitorRef.current=restoredMonitor;setMonitor(restoredMonitor);setMonitorError(null);statusRef.current=emptyPlayback;const source=prefs?.source??'processed';const restored={mode:'processed' as const,selectionSource:'processed' as const,bypass:false,volume:prefs?.volume??.75,deviceId:prefs?.deviceId??null,looping:prefs?.loopEnabled??false};setOptions(restored);current.current.options=restored;setWorkspaceSource(source);current.current.workspaceSource=source;setCues({});setSourceId(selectedMediaId);current.current.sourceId=selectedMediaId;setDesired(false);setStatus(emptyPlayback);setError(null);if(api.available())control('reset');else{++sequence.current;pendingIntent.current=null;}},[active,api]);
 useEffect(()=>{if(selectedMediaId&&(!current.current.sourceId||!active?.store.snapshot.document.media.some(m=>m.id===current.current.sourceId)))selectSource(selectedMediaId);},[selectedMediaId,active?.store.snapshot.document.media]);
 const selectionSignature=JSON.stringify(selection);
 const previousSelection=useRef({owner:active,region:selection});
 useEffect(()=>{
   const previous=previousSelection.current;previousSelection.current={owner:active,region:selection};
   const resolvedMediaId=resolved().mediaId;
   // Trusted retirement clears A's selection without changing an explicit B stream.
   // Ordinary selection changes and retirement of the actual stream still stop it.
   if(previous.owner===active&&previous.region&&!selection&&active?.store.isRetired(previous.region.mediaId)&&resolvedMediaId&&!active.store.isRetired(resolvedMediaId))return;
   if(cueDeactivation.current&&!selection){cueDeactivation.current=false;return;}cueDeactivation.current=false;if(activated.current)control('stop');else clearIntent();
 },[selectionSignature,active]);
 useEffect(()=>{if(!api.available())return;refreshDevices();let disposed=false,unlisten:(()=>void)|undefined;const owner=active;void api.listen(s=>{if(!disposed&&current.current.active===owner)progress(s);}).then(f=>{if(disposed)f();else unlisten=f;});return()=>{disposed=true;unlisten?.();};},[api,active]);
 // A failed Save As retains the owner, so active identity alone cannot reset its UI intent.
 const transitioning=active?.store.editingDisabled??false;
 useEffect(()=>{if(transitioning&&activated.current)control('reset');},[transitioning]);
 const doc=active?.store.snapshot.document,media=doc?.media.find(m=>m.id===sourceId);
 const signature=audioSignature(doc,sourceId);
 useEffect(()=>{if(!media){if(activated.current)control('reset');return;}if(activated.current&&configuredKey.current!==configurationKey())configure();},[signature,JSON.stringify(options),workspaceSource]);
 // A cue invalidates resumption, but the current stream keeps its explicit
 // range/source until the next start. A normal pause retains both unchanged.
 const toggle=()=>{
   if(current.current.active!==active||!active||!media||active.store.editingDisabled)return;
   if(desired.current){
     const pending=pendingPosition(active,resolved().mediaId,true);
     const changingRate=rateChangePending();
     control('pause');
     if(pending!==undefined||changingRate)configure(pending??null,{pausing:true,rateChange:changingRate});
     return;
   }
   const resume=resumable.current;
   if(!resume&&activated.current)control('stop');
   if(!resume)intent.current={kind:'automatic'};
   const r=resolved();
   setDesired(true);
   configure(resume?null:r.region?r.start:(r.mediaId&&validCue(active,r.mediaId,cues[r.mediaId])?cues[r.mediaId]:status.mediaId===r.mediaId&&status.state==='stopped'?status.positionSeconds:r.start),{explicitPlay:true});
 };
 useEffect(()=>{const handler=(e:KeyboardEvent)=>{if(e.defaultPrevented||!active||active.store.editingDisabled||!media)return;if(playbackShortcut(e)){e.preventDefault();toggle();return;}if(seekShortcut(e))e.preventDefault();};window.addEventListener('keydown',handler);return()=>window.removeEventListener('keydown',handler);});
 const persistOptions=()=>{const n=current.current;if(n.active?.store.editingDisabled)return;n.active?.preferences?.update({volume:n.options.volume,deviceId:n.options.deviceId,loopEnabled:n.options.looping,source:n.workspaceSource,...monitorRef.current});};
 // Realtime requests share the command tail. Read the latest desired gain only
 // after any configure acknowledgement, so buffering changes reach its new generation.
 const applyMonitor=()=>{
   const owner=active,id=current.current.sourceId,capturedApi=api;
   tail.current=tail.current.catch(()=>{}).then(async()=>{
     if(!owner||!id||current.current.active!==owner||current.current.sourceId!==id||owner.store.editingDisabled)return;
     const stream=statusRef.current;
     if(stream.mediaId!==id||stream.projectId!==owner.store.snapshot.document.projectId||!['buffering','playing','paused'].includes(stream.state))return;
     if(!capturedApi.monitorGain)throw new Error('Realtime monitor unavailable');
     await capturedApi.monitorGain({projectId:stream.projectId,mediaId:stream.mediaId,generation:stream.generation,monitorGainDb:effectiveMonitor(id)});
     if(current.current.active===owner&&current.current.sourceId===id)setMonitorError(null);
   }).catch(cause=>{if(current.current.active===owner&&current.current.sourceId===id)setMonitorError(normalizeError(cause));});
 };
 const setGlobalMonitorGain=(db:number)=>{
   if(current.current.active!==active||!active||active.store.editingDisabled||!validMonitorGain(db))return;
   if(local&&!local.applyGlobal({playback:{monitorGainDb:db}})){setMonitorError({code:'SaveFailed',message:local.error!,retryable:true});return;}
   const next={...monitorRef.current,monitorGainDb:db};monitorRef.current=next;setMonitor(next);persistOptions();applyMonitor();
 };
 const setMediaMonitorGain=(id:string,db:number|null)=>{
   if(current.current.active!==active||!active||active.store.editingDisabled||db!==null&&!validMonitorGain(db)||!active.store.snapshot.document.media.some(m=>m.id===id))return;
   if(local?.value.playback.monitorGainDb!==undefined){const projectId=active.store.snapshot.document.projectId;const ok=db===null?local.follow(projectId,id,['monitorGainDb']):local.patchMedia(projectId,id,{monitorGainDb:db});if(!ok){setMonitorError({code:'SaveFailed',message:local.error!,retryable:true});return;}}
   const next={...monitorRef.current,mediaMonitorGainDb:{...monitorRef.current.mediaMonitorGainDb,[id]:db}};monitorRef.current=next;setMonitor(next);persistOptions();if(id===current.current.sourceId)applyMonitor();
 };
 const update=(patch:Partial<PlaybackOptions>)=>{if(current.current.active!==active||current.current.active?.store.editingDisabled)return;const global={...('volume'in patch?{volume:patch.volume}:{}),...('looping'in patch?{looping:patch.looping}:{})};if(local&&Object.keys(global).length&&!local.applyGlobal({playback:global}))return;const next={...current.current.options,...patch};current.current.options=next;setOptions(next);persistOptions();};
 const updateWorkspaceSource=(source:WorkspaceSoundVersion)=>{if(current.current.active!==active||current.current.active?.store.editingDisabled||source===current.current.workspaceSource)return;if(local&&!local.applyGlobal({playback:{source}}))return;control('stop');current.current.workspaceSource=source;setWorkspaceSource(source);persistOptions();};
 const globalPlaybackKey=JSON.stringify(local?.value.playback),globalMonitorValue=effectiveMonitor(sourceId);
 useEffect(()=>{
   const global=localRef.current?.value.playback;if(!global||!active||current.current.active!==active||active.store.editingDisabled)return;
   const patch={...(global.volume!==undefined?{volume:global.volume}:{}),...(global.looping!==undefined?{looping:global.looping}:{})};
   if(Object.entries(patch).some(([key,value])=>current.current.options[key as keyof PlaybackOptions]!==value)){const next={...current.current.options,...patch};current.current.options=next;setOptions(next);}
   if(global.source!==undefined&&global.source!==current.current.workspaceSource){control('stop');current.current.workspaceSource=global.source;setWorkspaceSource(global.source);}
   applyMonitor();
 },[active,globalPlaybackKey,globalMonitorValue]);
 useEffect(()=>{const before=monitorRef.current.mediaMonitorGainDb;const next=Object.fromEntries(Object.entries(before).filter(([id])=>doc?.media.some(m=>m.id===id)));if(Object.keys(next).length!==Object.keys(before).length){monitorRef.current={...monitorRef.current,mediaMonitorGainDb:next};setMonitor(monitorRef.current);persistOptions();}},[doc?.media]);
 useEffect(()=>{setCues(previous=>{const next=Object.fromEntries(Object.entries(previous).filter(([id])=>doc?.media.some(m=>m.id===id)));return Object.keys(next).length===Object.keys(previous).length?previous:next;});},[doc?.media]);
 const updateMix=(mix:PlaybackMix)=>{
   if(!active||!media||active.store.editingDisabled)return;
   const owner=active,id=media.id,before=owner.store.snapshot.document.playbackMix[id]??{soloChannels:[],mutedChannels:[]};
   const fields=['soloChannels','mutedChannels'] as const;
   const delta=fields.map(field=>({field,add:mix[field].filter(c=>!before[field].includes(c)),remove:before[field].filter(c=>!mix[field].includes(c))}));
   void owner.lifecycle.enqueueEdit(async()=>{
     await owner.lifecycle.submitDrafts();if(!owner.store.snapshot.document.media.some(m=>m.id===id))return;
     const latest=owner.store.snapshot.document.playbackMix[id]??{soloChannels:[],mutedChannels:[]},next={...latest};
     for(const {field,add,remove} of delta)next[field]=[...new Set([...latest[field].filter(c=>!remove.includes(c)),...add])].sort((a,b)=>a-b);
     await owner.queue.enqueue({type:'updatePlaybackMix',mediaId:id,mix:next},{owner:'playback'});
   }).catch(e=>owner.store.setError(normalizeError(e)));
 };
 const visibleMonitor=local?.value.playback.monitorGainDb!==undefined?{monitorGainDb:local.value.playback.monitorGainDb,mediaMonitorGainDb:Object.fromEntries((doc?.media??[]).map(m=>[m.id,local.override(doc!.projectId,m.id).monitorGainDb??null]))}:monitor;
 const retry=()=>{
   if(current.current.active!==active||!active||active.store.editingDisabled)return;
   const failed=rateConfiguration.current;
   if(failed?.failed){
     intent.current=failed.intent;setDesired(failed.play);
     configure(failed.seconds,{rateChange:true,explicitPlay:failed.explicitPlay,retryScope:failed.scope});
     if(failed.cueSetsNextStart)intent.current={kind:'automatic'};
   }
   else{setDesired(true);configure();}
 };
 return{playing,active,monitor:visibleMonitor,monitorError,effectiveMonitorGainDb:effectiveMonitor(sourceId),setGlobalMonitorGain,setMediaMonitorGain,retryMonitor:applyMonitor,media,sourceId,selectSource,playSelection,playFile,playFrom,setCue,restoreCues,cues,validCue,workspaceSource,updateWorkspaceSource,options,update,rate,setRate,get status(){return statusStore.getSnapshot();},statusStore,devices,error,refreshDevices,toggle,stop:()=>{void control('stop');},stopAndWait:()=>control('stop'),seek:(seconds:number)=>configure(seconds,{userSeek:true}),seekShortcut,retry,mix:media?doc?.playbackMix[media.id]??{soloChannels:[],mutedChannels:[]}: {soloChannels:[],mutedChannels:[]},updateMix,selection:resolved().region};
}
export type PlaybackUI=ReturnType<typeof usePlayback>;
export const PlaybackContext=createContext<PlaybackUI|null>(null);
export const usePlaybackContext=()=>useContext(PlaybackContext);
