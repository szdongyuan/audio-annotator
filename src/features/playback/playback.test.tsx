import { expect,it,vi } from 'vitest';
import { act,fireEvent,render,renderHook,screen,waitFor } from '@testing-library/react';
import { audioSignature,actualSource,playbackShortcut } from './usePlayback';
import { ChannelMixer } from './ChannelMixer';
import { PlaybackModeControl } from './PlaybackMode';
import { usePlayback } from './usePlayback';
import {emptyPlayback,type PlaybackRequest,type PlaybackStatus,type MonitorGainRequest} from '../../bridge/playback';
import fixture from '../../../tests/fixtures/document-v3.json';
import { parseProjectDocument,type Change,type Region } from '../../bridge/types';
import { ProjectStore } from '../../app/store';
import { CommandQueue } from '../../app/commands';
import { ProjectLifecycle } from '../project/lifecycle';
import { useMasks } from './useMasks';
import { PreferenceDraft } from '../collaboration/controller';
import type { ActiveProject } from '../project/useProjectLifecycle';
it('publishes native progress without rerendering the owning workspace hook',async()=>{
 const s=activeProject(),id=fixture.media[0].id;let emit!:(status:PlaybackStatus)=>void,renders=0,generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async(cb:typeof emit)=>{emit=cb;return()=>{};},control:async()=>({...emptyPlayback,generation:++generation}),configure:async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const,endSeconds:10})};
 const hook=renderHook(()=>{renders++;return usePlayback(s.active,id,undefined,api);});
 act(()=>hook.result.current.playFile());await waitFor(()=>expect(hook.result.current.status.state).toBe('playing'));
 const before=renders;
 for(let frame=1;frame<=3;frame++)act(()=>emit({...hook.result.current.status,positionSeconds:frame*.03,consumedFrames:frame*1440}));
 expect(hook.result.current.status.positionSeconds).toBe(.09);
 expect(renders).toBe(before);
 act(()=>emit({...hook.result.current.status,state:'ended',positionSeconds:10}));
 expect(hook.result.current.playing).toBe(false);expect(renders).toBeGreaterThan(before);
 hook.unmount();s.active.lifecycle.dispose();
});
it('restores private options only when adopting a runtime and clears ephemeral cues',()=>{
 const a:ActiveProject=activeProject().active,b:ActiveProject=activeProject().active;
 Object.assign(a,{collaboration:{runtimeNonce:'a',actor:null,preferences:{monitorGainDb:6,mediaMonitorGainDb:{[fixture.media[0].id]:3},volume:.2,deviceId:'speaker-a',loopEnabled:true,source:'original'}}});
 Object.assign(b,{collaboration:{runtimeNonce:'b',actor:null,preferences:{monitorGainDb:0,mediaMonitorGainDb:{},volume:.75,deviceId:null,loopEnabled:false,source:'processed'}}});
 const api={available:()=>false,devices:async()=>[],listen:async()=>()=>{},control:async()=>emptyPlayback,configure:async()=>emptyPlayback};
 const hook=renderHook(({owner})=>usePlayback(owner,fixture.media[0].id,undefined,api),{initialProps:{owner:a}});
 expect(hook.result.current.options).toMatchObject({volume:.2,deviceId:'speaker-a',looping:true});expect(hook.result.current.workspaceSource).toBe('original');expect(hook.result.current.effectiveMonitorGainDb).toBe(3);
 act(()=>{hook.result.current.update({volume:.4});hook.result.current.setCue(a,fixture.media[0].id,1);});hook.rerender({owner:a});expect(hook.result.current.options.volume).toBe(.4);
 hook.rerender({owner:b});expect(hook.result.current.options).toMatchObject({volume:.75,deviceId:null,looping:false});expect(hook.result.current.cues).toEqual({});expect(hook.result.current.workspaceSource).toBe('processed');hook.unmount();a.lifecycle.dispose();b.lifecycle.dispose();
});
it('retired playback callbacks cannot issue commands or clear the new owner intent',async()=>{
 const a=activeProject().active,b=activeProject().active;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const}))};
 const hook=renderHook(({owner})=>usePlayback(owner,fixture.media[0].id,undefined,api),{initialProps:{owner:a}}),old=hook.result.current;
 hook.rerender({owner:b});act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.playing).toBe(true));await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(1));const controls=api.control.mock.calls.length;
 act(()=>{old.stop();old.seek(.01);});await act(async()=>{});expect(api.control).toHaveBeenCalledTimes(controls);expect(api.configure).toHaveBeenCalledTimes(1);expect(hook.result.current.playing).toBe(true);hook.unmount();a.lifecycle.dispose();b.lifecycle.dispose();
});
it('audio signature ignores notes, categories, analysis, saves and revisions, but includes edits and persistent mix',()=>{
 const doc=parseProjectDocument(structuredClone(fixture)),id=doc.media[0].id, original=audioSignature(doc,id);
 doc.revision++;doc.media[0].note='new';doc.categories[0].name='other';doc.analysis[id].fftSize=4096;
 expect(audioSignature(doc,id)).toBe(original);
 doc.playbackMix[id]={soloChannels:[0],mutedChannels:[]};expect(audioSignature(doc,id)).not.toBe(original);
 const mixed=audioSignature(doc,id);doc.edits[0].enabled=!doc.edits[0].enabled;expect(audioSignature(doc,id)).not.toBe(mixed);
});
it('selection source and bypass describe the actual output explicitly',()=>{
 expect(actualSource('selection','original',false)).toBe('原始选区');
 expect(actualSource('selection','processed',false)).toBe('处理后选区');
 expect(actualSource('selection','processed',true)).toBe('原始选区');
 expect(actualSource('processed','processed',true)).toBe('原音');
});
it('Space does not hijack text fields, selects or editable content',()=>{
 for(const tag of ['input','textarea','select']){expect(playbackShortcut({key:' ',target:document.createElement(tag)})).toBe(false);}
 const editable=document.createElement('div');editable.contentEditable='true';editable.setAttribute('contenteditable','true');expect(playbackShortcut({key:' ',target:editable})).toBe(false);
 expect(playbackShortcut({key:' ',target:document.body})).toBe(true);
});
it('Space after clicking an audio row plays audio while ordinary buttons keep native activation',()=>{
 const row=document.createElement('button');row.className='media-select';row.dataset.mediaId='audio';
 const child=document.createElement('strong');row.append(child);
 expect(playbackShortcut({key:' ',target:row})).toBe(true);
 expect(playbackShortcut({key:' ',target:child})).toBe(true);
 expect(playbackShortcut({key:' ',target:document.createElement('button')})).toBe(false);
});
it('channel controls preserve source channel identity and report silent mixing',()=>{
 const change=vi.fn(),media=parseProjectDocument(structuredClone(fixture)).media[0];
 render(<ChannelMixer media={media} mix={{soloChannels:[],mutedChannels:[]}} disabled={false} onChange={change}/>);
 fireEvent.click(screen.getByLabelText('独听通道 2'));expect(change).toHaveBeenCalledWith({soloChannels:[1],mutedChannels:[]});
 fireEvent.click(screen.getByLabelText('静音通道 1'));expect(change).toHaveBeenCalledWith({soloChannels:[],mutedChannels:[0]});
});
it('workspace source control is separate from automatic range and has no bypass',()=>{
 const change=vi.fn();render(<PlaybackModeControl source="processed" disabled={false} onChange={change}/>);
 fireEvent.change(screen.getByLabelText('声音版本'),{target:{value:'original'}});expect(change).toHaveBeenCalledWith('original');
 expect(screen.queryByLabelText('试听模式')).not.toBeInTheDocument();expect(screen.queryByLabelText('旁路全部屏蔽')).not.toBeInTheDocument();
});
it('plays a captured temporary region on another source without waiting for React selection state', async () => {
 const s=activeProject(),first=s.active.store.snapshot.document.media[0],other={...first,id:'other'};s.active.store.snapshot.document.media.push(other);
 let generation=0;const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const}))};
 const hook=renderHook(()=>usePlayback(s.active,first.id,undefined,api));
 const region={...s.active.store.snapshot.document.annotations[0].region,mediaId:other.id};
 act(()=>hook.result.current.playSelection(region,'processed'));
 await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 expect(api.configure.mock.calls[0][0]).toMatchObject({mediaId:other.id,mode:{mode:'selection',region,selectionSource:'processed'},play:true});
 expect(hook.result.current.sourceId).toBe(other.id);expect(hook.result.current.status.state).toBe('playing');hook.unmount();s.active.lifecycle.dispose();
});
it('play during a paused seek prebuffer requests playback rather than pausing it',async()=>{
 const {active}=activeProject(),doc=active.store.snapshot.document;
 let generation=0;const api={available:()=>true,devices:vi.fn(async()=>[]),listen:vi.fn(async()=>()=>{}),control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'buffering' as const}))};
 const hook=renderHook(()=>usePlayback(active as never,doc.media[0].id,undefined,api));
 act(()=>hook.result.current.seek(.5));await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 expect(api.configure.mock.calls[0][0].play).toBe(false);
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(api.configure.mock.calls[1][0].play).toBe(true);hook.unmount();active.lifecycle.dispose();
});
function activeProject(){
 const store=new ProjectStore({document:parseProjectDocument(structuredClone(fixture)),canUndo:true,canRedo:false});
 const applyChange=vi.fn(async(_id:string,revision:number,change:Change)=>{const doc=structuredClone(store.snapshot.document);doc.revision=revision+1;if(change.type==='updatePlaybackMix')doc.playbackMix[change.mediaId]=change.mix;if(change.type==='addEdit')doc.edits.push(change.edit);if(change.type==='updateEdit')doc.edits=doc.edits.map(e=>e.id===change.edit.id?change.edit:e);return{...store.snapshot,document:doc};});
 const queue=new CommandQueue(store,{applyChange,getSnapshot:async()=>store.snapshot,undo:async()=>store.snapshot,redo:async()=>store.snapshot});
 const save=vi.fn(async(_id:string,r:number)=>r),lifecycle=new ProjectLifecycle(store,queue,{save,close:async()=>{}});return{active:{store,queue,lifecycle,path:''},applyChange,save};
}
it('retiring a selection on A preserves explicit B playback while retiring B invalidates its intent',async()=>{
 const s=activeProject(),a=fixture.media[0].id,b='22222222-2222-4222-8222-222222222222',before=s.active.store.snapshot,d=before.document;
 s.active.store.accept({...before,document:{...d,media:[...d.media,{...structuredClone(d.media[0]),id:b}],analysis:{...d.analysis,[b]:d.analysis[a]},playbackMix:{...d.playbackMix,[b]:d.playbackMix[a]}}});let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const}))};
 const hook=renderHook(({selection}:{selection:Region|undefined})=>usePlayback(s.active,b,selection,api),{initialProps:{selection:d.annotations[0].region as Region|undefined}});act(()=>hook.result.current.playFile());await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());expect(api.configure.mock.calls[0][0].mediaId).toBe(b);const controls=api.control.mock.calls.length;
 act(()=>{const doc=s.active.store.snapshot.document;s.active.store.retire([a],{...s.active.store.snapshot,document:{...doc,revision:1,media:doc.media.filter(m=>m.id!==a),annotations:[],edits:[],analysis:{[b]:doc.analysis[b]},playbackMix:{[b]:doc.playbackMix[b]},viewState:{...doc.viewState,activeMediaId:b,compareMediaId:null}}});});hook.rerender({selection:undefined});await act(async()=>{});
 expect(hook.result.current.playing).toBe(true);expect(api.control).toHaveBeenCalledTimes(controls);expect(api.configure).toHaveBeenCalledOnce();
 act(()=>{const doc=s.active.store.snapshot.document;s.active.store.retire([a,b],{...s.active.store.snapshot,document:{...doc,revision:2,media:[],annotations:[],edits:[],analysis:{},playbackMix:{},viewState:{...doc.viewState,activeMediaId:null,compareMediaId:null}}});});hook.rerender({selection:undefined});await waitFor(()=>expect(hook.result.current.playing).toBe(false));hook.unmount();s.active.lifecycle.dispose();
});
it('rapid persistent channel toggles merge against latest authority and save waits for both',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;s.active.store.snapshot.document.playbackMix[id]={soloChannels:[],mutedChannels:[]};
 const api={available:()=>false,devices:async()=>[],listen:async()=>()=>{},control:async()=>emptyPlayback,configure:async()=>emptyPlayback};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));
 act(()=>{hook.result.current.updateMix({soloChannels:[0],mutedChannels:[]});hook.result.current.updateMix({soloChannels:[],mutedChannels:[1]});});
 await s.active.lifecycle.save();expect(s.active.store.snapshot.document.playbackMix[id]).toEqual({soloChannels:[0],mutedChannels:[1]});expect(s.applyChange).toHaveBeenCalledTimes(2);hook.unmount();s.active.lifecycle.dispose();
});
it('mask edits admitted before close survive and latest enable state is preserved',async()=>{
 const s=activeProject(),hook=renderHook(()=>useMasks(s.active)),edit=s.active.store.snapshot.document.edits[0];
 let release!:()=>void;const original=s.active.lifecycle.submitDrafts.bind(s.active.lifecycle);vi.spyOn(s.active.lifecycle,'submitDrafts').mockImplementationOnce(async()=>{await new Promise<void>(r=>{release=r;});await original();});
 act(()=>hook.result.current.mutate(edit.id,{...edit.region,lowHz:edit.region.lowHz+1}));await waitFor(()=>expect(release).toBeDefined());
 s.active.store.snapshot.document.edits[0].enabled=false;const close=s.active.lifecycle.close();release();await close;
 expect(s.active.store.snapshot.document.edits[0]).toMatchObject({enabled:false,region:{lowHz:edit.region.lowHz+1}});expect(s.applyChange).toHaveBeenCalledOnce();hook.unmount();
});
it('late errors from superseded generations cannot pause the current stream or show stale errors',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let listener!:(s:PlaybackStatus)=>void;
 const api={available:()=>true,devices:async()=>[],listen:async(fn:typeof listener)=>{listener=fn;return()=>{};},control:async()=>emptyPlayback,configure:async(r:PlaybackRequest)=>({...emptyPlayback,generation:10,mediaId:id,projectId:r.projectId,state:'playing' as const})};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.status.state).toBe('playing'));
 act(()=>listener({...hook.result.current.status,generation:9,state:'error',error:{code:'DeviceFailed',message:'old error',retryable:true}}));
 expect(hook.result.current.playing).toBe(true);expect(hook.result.current.error).toBeNull();hook.unmount();s.active.lifecycle.dispose();
});
it('a project transition clears playback intent even if Save As later fails and retains the same runtime owner',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,mediaId:id,projectId:r.projectId,state:'playing' as const})};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.status.state).toBe('playing'));
 let release!:()=>void;act(()=>{release=s.active.store.beginTransition();hook.rerender();});
 expect(hook.result.current.playing).toBe(false);await waitFor(()=>expect(hook.result.current.status.state).toBe('stopped'));act(()=>{release();hook.rerender();});expect(hook.result.current.playing).toBe(false);hook.unmount();s.active.lifecycle.dispose();
});
it.each(['ended','error'] as const)('a %s from the previous generation cannot override a pending configure intent',async terminal=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let listener!:(s:PlaybackStatus)=>void,resolve!:(s:PlaybackStatus)=>void;
 const make=(generation:number,state:PlaybackStatus['state']):PlaybackStatus=>({...emptyPlayback,generation,projectId:s.active.store.snapshot.document.projectId,mediaId:id,state});
 const api={available:()=>true,devices:async()=>[],listen:async(fn:typeof listener)=>{listener=fn;return()=>{};},control:async()=>emptyPlayback,configure:vi.fn(async(_r:PlaybackRequest)=>make(2,'playing'))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.status.state).toBe('playing'));
 api.configure.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));act(()=>hook.result.current.update({volume:.5}));await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(api.configure.mock.calls[1][0].play).toBe(true);
 act(()=>listener({...make(2,terminal),error:terminal==='error'?{code:'DeviceFailed',message:'obsolete error',retryable:true}:null}));
 expect(hook.result.current.playing).toBe(true);expect(hook.result.current.error).toBeNull();
 await act(async()=>resolve(make(3,'buffering')));act(()=>listener(make(3,'playing')));expect(hook.result.current.playing).toBe(true);
 act(()=>hook.result.current.seek(.5));await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(3));expect(api.configure.mock.calls[2][0].play).toBe(true);hook.unmount();s.active.lifecycle.dispose();
});
it.each(['ended','error'] as const)('a pending configure failure after old %s reports its own error and releases the intent barrier',async terminal=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let listener!:(s:PlaybackStatus)=>void,reject!:(e:unknown)=>void;
 const make=(generation:number,state:PlaybackStatus['state']):PlaybackStatus=>({...emptyPlayback,generation,projectId:s.active.store.snapshot.document.projectId,mediaId:id,state});
 const api={available:()=>true,devices:async()=>[],listen:async(fn:typeof listener)=>{listener=fn;return()=>{};},control:async()=>emptyPlayback,configure:vi.fn(async(_r:PlaybackRequest)=>make(2,'playing'))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.status.state).toBe('playing'));
 api.configure.mockImplementationOnce(()=>new Promise((_,r)=>{reject=r;}));act(()=>hook.result.current.update({volume:.5}));await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));
 act(()=>listener({...make(2,terminal),error:terminal==='error'?{code:'DeviceFailed',message:'obsolete error',retryable:true}:null}));expect(hook.result.current.playing).toBe(true);expect(hook.result.current.error).toBeNull();
 await act(async()=>reject({code:'DeviceFailed',message:'configure rejected',retryable:true}));expect(hook.result.current.playing).toBe(false);expect(hook.result.current.error?.message).toBe('configure rejected');expect(s.active.lifecycle.allowsBackgroundTransition).toBe(true);
 api.configure.mockResolvedValueOnce(make(3,'playing'));act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(3));expect(api.configure.mock.calls[2][0].play).toBe(true);
 act(()=>listener(make(3,'ended')));expect(hook.result.current.playing).toBe(false);hook.unmount();s.active.lifecycle.dispose();
});
it('retains the native terminal generation after configure rejection so stale progress cannot revive a stream',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let listener!:(s:PlaybackStatus)=>void,reject!:(e:unknown)=>void;
 const make=(generation:number,state:PlaybackStatus['state']):PlaybackStatus=>({...emptyPlayback,generation,projectId:s.active.store.snapshot.document.projectId,mediaId:id,state});
 const api={available:()=>true,devices:async()=>[],listen:async(fn:typeof listener)=>{listener=fn;return()=>{};},control:async()=>emptyPlayback,configure:vi.fn(()=>new Promise<PlaybackStatus>((_,r)=>{reject=r;}))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 act(()=>listener(make(3,'ended')));await act(async()=>reject({code:'DeviceFailed',message:'configure rejected',retryable:true}));
 expect(s.active.lifecycle.allowsBackgroundTransition).toBe(true);
 act(()=>listener(make(2,'playing')));expect(hook.result.current.status.state).toBe('error');expect(s.active.lifecycle.allowsBackgroundTransition).toBe(true);
 hook.unmount();s.active.lifecycle.dispose();
});
it('a new generation terminal arriving before its configure acknowledgement is retained',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let listener!:(s:PlaybackStatus)=>void,resolve!:(s:PlaybackStatus)=>void;
 const make=(generation:number,state:PlaybackStatus['state']):PlaybackStatus=>({...emptyPlayback,generation,projectId:s.active.store.snapshot.document.projectId,mediaId:id,state});
 const api={available:()=>true,devices:async()=>[],listen:async(fn:typeof listener)=>{listener=fn;return()=>{};},control:async()=>emptyPlayback,configure:vi.fn(async(_r:PlaybackRequest)=>make(2,'playing'))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.status.state).toBe('playing'));
 api.configure.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));act(()=>hook.result.current.update({volume:.5}));await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));
 act(()=>listener(make(3,'ended')));await act(async()=>resolve(make(3,'buffering')));expect(hook.result.current.playing).toBe(false);expect(hook.result.current.status.state).toBe('ended');hook.unmount();s.active.lifecycle.dispose();
});
it('user pause supersedes a deferred configure without being undone by playback events',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let listener!:(s:PlaybackStatus)=>void,resolve!:(s:PlaybackStatus)=>void;
 const make=(generation:number,state:PlaybackStatus['state']):PlaybackStatus=>({...emptyPlayback,generation,projectId:s.active.store.snapshot.document.projectId,mediaId:id,state});
 const api={available:()=>true,devices:async()=>[],listen:async(fn:typeof listener)=>{listener=fn;return()=>{};},control:vi.fn(async(action:string)=>action==='pause'?make(3,'paused'):emptyPlayback),configure:vi.fn(async(_r:PlaybackRequest)=>make(2,'playing'))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.status.state).toBe('playing'));
 api.configure.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));act(()=>hook.result.current.update({volume:.5}));await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));
 act(()=>hook.result.current.toggle());expect(hook.result.current.playing).toBe(false);act(()=>listener(make(3,'playing')));await act(async()=>resolve(make(3,'buffering')));await waitFor(()=>expect(hook.result.current.status.state).toBe('paused'));expect(hook.result.current.playing).toBe(false);
 act(()=>hook.result.current.seek(.5));await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(3));expect(api.configure.mock.calls[2][0].play).toBe(false);hook.unmount();s.active.lifecycle.dispose();
});
it('defaults to processed active selection, preserves explicit overrides through pause, and restores automatic on stop',async()=>{
 const s=activeProject(),region=s.active.store.snapshot.document.annotations[0].region;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async(action:string)=>({...emptyPlayback,generation:++generation,state:action==='pause'?'paused' as const:'stopped' as const})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const}))};
 const hook=renderHook(()=>usePlayback(s.active,region.mediaId,region,api));
 fireEvent.keyDown(window,{key:' '});await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(1));
 expect(api.configure.mock.calls[0][0]).toMatchObject({mode:{mode:'selection',region,selectionSource:'processed'},seekSeconds:region.startSeconds});
 expect(hook.result.current.workspaceSource).toBe('processed');
 act(()=>hook.result.current.playSelection(region,'original'));await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));
 expect(hook.result.current.workspaceSource).toBe('processed');expect(api.configure.mock.calls[1][0].mode).toMatchObject({selectionSource:'original'});
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.status.state).toBe('paused'));
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(3));expect(api.configure.mock.calls[2][0]).toMatchObject({seekSeconds:null,mode:{selectionSource:'original'}});
 act(()=>hook.result.current.stop());await waitFor(()=>expect(hook.result.current.status.state).toBe('stopped'));
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(4));expect(api.configure.mock.calls[3][0]).toMatchObject({mode:{selectionSource:'processed'},seekSeconds:region.startSeconds});
 hook.unmount();s.active.lifecycle.dispose();
});
it('new explicit file and cue intents bypass selection; selection changes stop without autoplay',async()=>{
 const s=activeProject(),region=s.active.store.snapshot.document.annotations[0].region;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const}))};
 const hook=renderHook(({selection})=>usePlayback(s.active,region.mediaId,selection,api),{initialProps:{selection:region}});
 act(()=>hook.result.current.playFile());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(1));expect(api.configure.mock.calls[0][0]).toMatchObject({mode:{mode:'processed'},seekSeconds:0});
 act(()=>hook.result.current.playFrom(s.active,region.mediaId,.5));await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(api.configure.mock.calls[1][0]).toMatchObject({mode:{mode:'processed'},seekSeconds:.5});
 act(()=>hook.rerender({selection:{...region,startSeconds:region.startSeconds+.01}}));await waitFor(()=>expect(hook.result.current.playing).toBe(false));expect(api.configure).toHaveBeenCalledTimes(2);
 hook.unmount();s.active.lifecycle.dispose();
});
it('cue capture does not control output and refuses stale owners, blank tails and nonfinite seconds',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const}))};
 const hook=renderHook(({owner})=>usePlayback(owner,id,undefined,api),{initialProps:{owner:s.active}});
 await waitFor(()=>expect(api.control).toHaveBeenCalledOnce());
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 act(()=>hook.result.current.setCue(s.active,id,.7));expect(api.control).toHaveBeenCalledOnce();expect(api.configure).toHaveBeenCalledOnce();expect(hook.result.current.playing).toBe(true);
 for(const seconds of [-1,2,99,NaN,Infinity])act(()=>hook.result.current.playFrom(s.active,id,seconds));expect(api.configure).toHaveBeenCalledOnce();
 act(()=>hook.result.current.stop());await waitFor(()=>expect(api.control).toHaveBeenCalledTimes(2));
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(api.configure.mock.calls[1][0].seekSeconds).toBe(.7);
 const oldPlay=hook.result.current.playFrom;
 act(()=>hook.rerender({owner:{...s.active}}));act(()=>oldPlay(s.active,id,.5));await waitFor(()=>expect(api.control).toHaveBeenCalledTimes(3));expect(api.configure).toHaveBeenCalledTimes(2);expect(hook.result.current.cues).toEqual({});
 hook.unmount();s.active.lifecycle.dispose();
});
it('ended clears explicit source and range, workspace source changes stop, and an inactive selection is excluded',async()=>{
 const s=activeProject(),r=s.active.store.snapshot.document.annotations[0].region;let generation=0,listener!:(s:PlaybackStatus)=>void;
 const api={available:()=>true,devices:async()=>[],listen:async(fn:typeof listener)=>{listener=fn;return()=>{};},control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const}))};
 const hook=renderHook(({selection})=>usePlayback(s.active,r.mediaId,selection,api),{initialProps:{selection:r as typeof r|undefined}});
 act(()=>hook.result.current.playSelection(r,'original'));await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 act(()=>listener({...hook.result.current.status,state:'ended'}));act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(api.configure.mock.calls[1][0].mode).toMatchObject({selectionSource:'processed'});
 act(()=>hook.result.current.updateWorkspaceSource('original'));await waitFor(()=>expect(hook.result.current.status.state).toBe('stopped'));expect(api.configure).toHaveBeenCalledTimes(2);
 act(()=>hook.rerender({selection:undefined}));act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(3));expect(api.configure.mock.calls[2][0]).toMatchObject({mode:{mode:'original'},seekSeconds:0});
 hook.unmount();s.active.lifecycle.dispose();
});
it('a blank-tail cue remains a marker but cannot become an ordinary playback seek',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:async()=>({...emptyPlayback,generation:++generation}),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const}))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.setCue(s.active,id,99));expect(hook.result.current.cues[id]).toBe(99);
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());expect(api.configure.mock.calls[0][0].seekSeconds).toBe(0);
 hook.unmount();s.active.lifecycle.dispose();
});
it('rapid source/runtime replacement drops an old configure and starts only the latest owner intent',async()=>{
 const s=activeProject(),doc=s.active.store.snapshot.document,id=doc.media[0].id,other={...doc.media[0],id:'other'};doc.media.push(other);let release!:(s:PlaybackStatus)=>void,generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:vi.fn(async(r:PlaybackRequest):Promise<PlaybackStatus>=>({...emptyPlayback,generation:++generation,mediaId:r.mediaId,projectId:r.projectId,state:'playing' as const}))};
 api.configure.mockImplementationOnce(()=>new Promise(r=>{release=r;}));
 const hook=renderHook(({owner})=>usePlayback(owner,id,undefined,api),{initialProps:{owner:s.active}});
 act(()=>hook.result.current.playFile());await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 act(()=>hook.result.current.selectSource(other.id));const replacement={...s.active};act(()=>hook.rerender({owner:replacement}));
 act(()=>hook.result.current.playFrom(replacement,other.id,.4));
 await act(async()=>release({...emptyPlayback,generation:++generation,mediaId:id,projectId:doc.projectId,state:'error',error:{code:'DeviceFailed',message:'obsolete',retryable:true}}));
 await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(api.configure.mock.calls[1][0]).toMatchObject({mediaId:other.id,seekSeconds:.4,mode:{mode:'processed'}});expect(hook.result.current.error).toBeNull();expect(hook.result.current.playing).toBe(true);expect(hook.result.current.status.mediaId).toBe(other.id);
 hook.unmount();s.active.lifecycle.dispose();
});
it('ordinary stopped playback without a cue retains its current file position',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async(action:string)=>({...emptyPlayback,generation:++generation,mediaId:action==='stop'?id:null,positionSeconds:action==='stop'?.5:0})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const}))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.seek(.5));await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 act(()=>hook.result.current.stop());await waitFor(()=>expect(hook.result.current.status.positionSeconds).toBe(.5));act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(api.configure.mock.calls[1][0].seekSeconds).toBe(.5);
 hook.unmount();s.active.lifecycle.dispose();
});

it('monitor gain uses private absolute overrides and realtime updates without configuring or history',async()=>{
 const s=activeProject(),doc=s.active.store.snapshot.document,id=doc.media[0].id;
 const other={...doc.media[0],id:'00000000-0000-4000-8000-000000000090'};doc.media.push(other);
 const preferences=vi.fn();Object.assign(s.active,{preferences:{update:preferences}});
 let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const})),monitorGain:vi.fn(async(r:MonitorGainRequest)=>({...emptyPlayback,...r,state:'playing' as const}))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));
 act(()=>hook.result.current.setGlobalMonitorGain(6));
 expect(hook.result.current.effectiveMonitorGainDb).toBe(6);expect(api.configure).not.toHaveBeenCalled();
 act(()=>hook.result.current.setMediaMonitorGain(id,3));expect(hook.result.current.effectiveMonitorGainDb).toBe(3);
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 expect(api.configure.mock.calls[0][0]).toMatchObject({monitorGainDb:3,volume:.75});
 act(()=>hook.result.current.setGlobalMonitorGain(-6));await act(async()=>{});
 expect(hook.result.current.effectiveMonitorGainDb).toBe(3);
 act(()=>hook.result.current.setMediaMonitorGain(id,-6));
 await waitFor(()=>expect(api.monitorGain).toHaveBeenCalled());
 expect(hook.result.current.monitor.mediaMonitorGainDb[id]).toBe(-6);
 act(()=>hook.result.current.setMediaMonitorGain(id,null));await act(async()=>{});
 expect(hook.result.current.monitor.mediaMonitorGainDb[id]).toBeNull();expect(hook.result.current.effectiveMonitorGainDb).toBe(-6);
 act(()=>hook.result.current.setGlobalMonitorGain(12));await waitFor(()=>expect(api.monitorGain).toHaveBeenLastCalledWith(expect.objectContaining({monitorGainDb:12,mediaId:id})));
 expect(api.configure).toHaveBeenCalledOnce();expect(s.applyChange).not.toHaveBeenCalled();
 expect(preferences).toHaveBeenLastCalledWith(expect.objectContaining({monitorGainDb:12,mediaMonitorGainDb:{[id]:null},volume:.75}));
 act(()=>hook.result.current.selectSource(other.id));act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(api.configure.mock.calls[1][0].monitorGainDb).toBe(12);
 hook.unmount();s.active.lifecycle.dispose();
});

it('buffering configure and rapid monitor updates apply latest gain to only the new stream',async()=>{
 const s=activeProject(),doc=s.active.store.snapshot.document,id=doc.media[0].id;
 let release!:(s:PlaybackStatus)=>void,generation=0,releaseGain!:()=>void;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:async()=>({...emptyPlayback,generation:++generation}),configure:vi.fn(async(_r:PlaybackRequest):Promise<PlaybackStatus>=>new Promise(r=>{release=r;})),monitorGain:vi.fn(async(r:MonitorGainRequest)=>({...emptyPlayback,...r,state:'playing' as const}))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 act(()=>{hook.result.current.setGlobalMonitorGain(6);hook.result.current.setGlobalMonitorGain(12);});
 await act(async()=>release({...emptyPlayback,generation:++generation,projectId:doc.projectId,mediaId:id,state:'buffering'}));
 await waitFor(()=>expect(api.monitorGain).toHaveBeenCalled());
 expect(api.monitorGain.mock.calls.every(([r])=>r.monitorGainDb===12)).toBe(true);
 api.monitorGain.mockImplementationOnce(async r=>{await new Promise<void>(resolve=>{releaseGain=resolve;});return {...emptyPlayback,...r,state:'playing'};});
 act(()=>hook.result.current.setGlobalMonitorGain(3));await waitFor(()=>expect(releaseGain).toBeTypeOf('function'));
 act(()=>{hook.result.current.setGlobalMonitorGain(-3);hook.result.current.setGlobalMonitorGain(-9);});
 await act(async()=>releaseGain());
 await waitFor(()=>expect(api.monitorGain).toHaveBeenLastCalledWith(expect.objectContaining({monitorGainDb:-9,generation:2})));
 expect(api.configure).toHaveBeenCalledOnce();expect(hook.result.current.effectiveMonitorGainDb).toBe(-9);
 hook.unmount();s.active.lifecycle.dispose();
});
it('monitor failures retry independently while retired owner and source updates cannot reach replacement streams',async()=>{
 const a=activeProject(),b=activeProject(),id=fixture.media[0].id;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:async()=>({...emptyPlayback,generation:++generation}),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const})),monitorGain:vi.fn(async(r:MonitorGainRequest)=>({...emptyPlayback,...r,state:'playing' as const}))};
 const hook=renderHook(({owner})=>usePlayback(owner,id,undefined,api),{initialProps:{owner:a.active}});
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 api.monitorGain.mockRejectedValueOnce({code:'DeviceFailed',message:'retry',retryable:true});
 act(()=>hook.result.current.setGlobalMonitorGain(6));await waitFor(()=>expect(hook.result.current.monitorError?.message).toBe('retry'));
 expect(hook.result.current.effectiveMonitorGainDb).toBe(6);expect(hook.result.current.playing).toBe(true);
 act(()=>hook.result.current.retryMonitor());await waitFor(()=>expect(hook.result.current.monitorError).toBeNull());
 const old=hook.result.current;hook.rerender({owner:b.active});act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));
 const calls=api.monitorGain.mock.calls.length;act(()=>{old.setGlobalMonitorGain(24);old.setMediaMonitorGain(id,24);});await act(async()=>{});
 expect(api.monitorGain).toHaveBeenCalledTimes(calls);expect(hook.result.current.effectiveMonitorGainDb).toBe(0);expect(api.configure.mock.calls[1][0].monitorGainDb).toBe(0);
 hook.unmount();a.active.lifecycle.dispose();b.active.lifecycle.dispose();
});

it('monitor remains effective after preference save failure and retry preserves both private and output state',async()=>{
 const s=activeProject(),id=fixture.media[0].id;Object.assign(s.active,{collaboration:{runtimeNonce:'11111111-1111-4111-8111-111111111111'}});
 const saving=vi.fn().mockRejectedValueOnce({code:'SaveFailed',message:'prefs disk',retryable:true}).mockResolvedValue({});
 const draft=new PreferenceDraft(s.active,{preferences:saving} as never);Object.assign(s.active,{preferences:draft});let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:async()=>({...emptyPlayback,generation:++generation}),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const})),monitorGain:vi.fn(async(r:MonitorGainRequest)=>({...emptyPlayback,...r,state:'playing' as const}))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());
 act(()=>hook.result.current.setGlobalMonitorGain(6));await waitFor(()=>expect(api.monitorGain).toHaveBeenCalledOnce());
 await expect(s.active.lifecycle.submitDrafts()).rejects.toMatchObject({code:'SaveFailed'});
 expect(hook.result.current.effectiveMonitorGainDb).toBe(6);expect(hook.result.current.monitorError).toBeNull();expect(s.active.store.drafts.size).toBe(1);
 await s.active.lifecycle.submitDrafts();expect(saving).toHaveBeenLastCalledWith(expect.anything(),expect.objectContaining({monitorGainDb:6}));expect(s.active.store.drafts.size).toBe(0);expect(api.configure).toHaveBeenCalledOnce();
 hook.unmount();draft.dispose();s.active.lifecycle.dispose();
});
it('file and selection configure both sound sources with current scalar product and prune only removed media overrides',async()=>{
 const s=activeProject(),id=fixture.media[0].id,region=fixture.annotations[0].region;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:async()=>({...emptyPlayback,generation:++generation}),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const})),monitorGain:vi.fn(async(r:MonitorGainRequest)=>({...emptyPlayback,...r,state:'playing' as const}))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));
 act(()=>{hook.result.current.setGlobalMonitorGain(6);hook.result.current.update({volume:.5});});
 for(const source of ['original','processed'] as const){
  act(()=>hook.result.current.updateWorkspaceSource(source));act(()=>hook.result.current.playFile());await waitFor(()=>expect(api.configure.mock.calls.at(-1)?.[0].mode).toEqual({mode:source}));
  expect(api.configure.mock.calls.at(-1)?.[0]).toMatchObject({monitorGainDb:6,volume:.5});
  act(()=>hook.result.current.playSelection(region,source));await waitFor(()=>expect(api.configure.mock.calls.at(-1)?.[0].mode).toMatchObject({mode:'selection',selectionSource:source}));expect(api.configure.mock.calls.at(-1)?.[0]).toMatchObject({monitorGainDb:6,volume:.5});
 }
 act(()=>hook.result.current.setMediaMonitorGain(id,6));expect(hook.result.current.monitor.mediaMonitorGainDb[id]).toBe(6);
 const other='00000000-0000-4000-8000-000000000090';s.active.store.snapshot.document.media.push({...fixture.media[0],id:other});
 act(()=>hook.result.current.setMediaMonitorGain(other,-3));
 s.active.store.snapshot.document.media=s.active.store.snapshot.document.media.filter(m=>m.id!==id);hook.rerender();
 expect(hook.result.current.monitor.mediaMonitorGainDb).toEqual({[other]:-3});
 hook.unmount();s.active.lifecycle.dispose();
});
it('a new cue replaces a paused resumable intent and a playing cue waits for the next start',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async()=>({...emptyPlayback,generation:++generation,state:'paused' as const})),configure:vi.fn(async(r:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:'playing' as const}))};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));
 act(()=>hook.result.current.playFrom(s.active,id,.2));await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(1));
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.playing).toBe(false));
 act(()=>hook.result.current.setCue(s.active,id,1.2));act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(api.configure.mock.calls[1][0].seekSeconds).toBe(1.2);
 act(()=>hook.result.current.setCue(s.active,id,1.7));await act(async()=>{});expect(api.configure).toHaveBeenCalledTimes(2);expect(hook.result.current.playing).toBe(true);
 act(()=>hook.result.current.stop());await act(async()=>{});act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(3));expect(api.configure.mock.calls[2][0].seekSeconds).toBe(1.7);hook.unmount();s.active.lifecycle.dispose();
});
it('retires a paused stream only on fresh cue Play so the new session start and Stop return use that cue',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let stream={...emptyPlayback},generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async(action:string)=>{stream={...stream,generation:++generation,state:action==='pause'?'paused':'stopped',positionSeconds:action==='stop'?stream.startSeconds:stream.positionSeconds};return stream;}),configure:vi.fn(async(q:PlaybackRequest)=>{const position=q.seekSeconds??stream.positionSeconds;stream={...stream,projectId:q.projectId,mediaId:q.mediaId,generation:++generation,state:'playing',positionSeconds:position,startSeconds:stream.state==='paused'?stream.startSeconds:position};return stream;})};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.setCue(s.active,id,.2));act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.status.state).toBe('playing'));act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.status.state).toBe('paused'));
 const controls=api.control.mock.calls.length;act(()=>hook.result.current.setCue(s.active,id,1.2));await act(async()=>{});expect(api.control).toHaveBeenCalledTimes(controls);expect(api.configure).toHaveBeenCalledOnce();
 act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(hook.result.current.status.startSeconds).toBe(1.2);act(()=>hook.result.current.stop());await waitFor(()=>expect(hook.result.current.status.state).toBe('stopped'));expect(hook.result.current.status.positionSeconds).toBe(1.2);hook.unmount();s.active.lifecycle.dispose();
});
it('queues fresh cue retirement when Play follows Pause before its acknowledgement',async()=>{
 const s=activeProject(),id=s.active.store.snapshot.document.media[0].id;let stream={...emptyPlayback},generation=0,releasePause!:()=>void;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async(action:string)=>{if(action==='pause')await new Promise<void>(resolve=>releasePause=resolve);stream={...stream,generation:++generation,state:action==='pause'?'paused':'stopped',positionSeconds:action==='stop'?stream.startSeconds:stream.positionSeconds};return stream;}),configure:vi.fn(async(q:PlaybackRequest)=>{const position=q.seekSeconds??stream.positionSeconds;stream={...stream,projectId:q.projectId,mediaId:q.mediaId,generation:++generation,state:'playing',positionSeconds:position,startSeconds:stream.state==='paused'?stream.startSeconds:position};return stream;})};
 const hook=renderHook(()=>usePlayback(s.active,id,undefined,api));act(()=>hook.result.current.setCue(s.active,id,.2));act(()=>hook.result.current.toggle());await waitFor(()=>expect(hook.result.current.status.state).toBe('playing'));
 const controls=api.control.mock.calls.length;act(()=>hook.result.current.setCue(s.active,id,1.2));expect(api.control).toHaveBeenCalledTimes(controls);act(()=>{hook.result.current.toggle();hook.result.current.toggle();});await waitFor(()=>expect(releasePause).toBeTypeOf('function'));await act(async()=>releasePause());await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(2));expect(hook.result.current.status.startSeconds).toBe(1.2);act(()=>hook.result.current.stop());await waitFor(()=>expect(hook.result.current.status.state).toBe('stopped'));expect(hook.result.current.status.positionSeconds).toBe(1.2);hook.unmount();s.active.lifecycle.dispose();
});
it('blank cue plus selection deactivation during playback does not interrupt the current stream',async()=>{
 const s=activeProject(),r=s.active.store.snapshot.document.annotations[0].region;let generation=0;
 const api={available:()=>true,devices:async()=>[],listen:async()=>()=>{},control:vi.fn(async()=>({...emptyPlayback,generation:++generation})),configure:vi.fn(async(q:PlaybackRequest)=>({...emptyPlayback,generation:++generation,projectId:q.projectId,mediaId:q.mediaId,state:'playing' as const}))};
 const hook=renderHook(({selection})=>usePlayback(s.active,r.mediaId,selection,api),{initialProps:{selection:r as typeof r|undefined}});act(()=>hook.result.current.toggle());await waitFor(()=>expect(api.configure).toHaveBeenCalledOnce());const controls=api.control.mock.calls.length;
 act(()=>{hook.result.current.setCue(s.active,r.mediaId,1.7);hook.rerender({selection:undefined});});await act(async()=>{});expect(hook.result.current.playing).toBe(true);expect(api.control).toHaveBeenCalledTimes(controls);expect(api.configure).toHaveBeenCalledOnce();
 hook.unmount();s.active.lifecycle.dispose();
});
it('a retained reset-mask command cannot cross a runtime replacement',async()=>{
 const first=activeProject(),second=activeProject(),hook=renderHook(({owner})=>useMasks(owner),{initialProps:{owner:first.active}}),command=hook.result.current.command;hook.rerender({owner:second.active});act(()=>command({type:'resetMediaMasks',mediaId:first.active.store.snapshot.document.media[0].id}));await act(async()=>{});expect(first.applyChange).not.toHaveBeenCalled();expect(second.applyChange).not.toHaveBeenCalled();hook.unmount();first.active.lifecycle.dispose();second.active.lifecycle.dispose();
});

function arrowSeekRig(selection?:Region){
 const s=activeProject(),doc=s.active.store.snapshot.document,id=doc.media[0].id;
 doc.media[0].frameCount=doc.media[0].sampleRate*10;
 let generation=0,stream={...emptyPlayback},emit!:(status:PlaybackStatus)=>void,renders=0;
 const configured=(r:PlaybackRequest):PlaybackStatus=>{
  stream={...emptyPlayback,generation:++generation,projectId:r.projectId,mediaId:r.mediaId,state:r.play?'playing':'paused',rate:r.rate??'normal',positionSeconds:r.seekSeconds??stream.positionSeconds,firstSeconds:r.mode.mode==='selection'?r.mode.region.startSeconds:0,endSeconds:r.mode.mode==='selection'?r.mode.region.endSeconds:10};
  return stream;
 };
 const api={available:()=>true,devices:async()=>[],listen:async(cb:typeof emit)=>{emit=cb;return()=>{};},control:vi.fn(async(action:string)=>{stream={...stream,generation:++generation,state:action==='pause'?'paused':'stopped',...(action==='reset'?{projectId:null,mediaId:null,positionSeconds:0}:{})};return stream;}),configure:vi.fn(async(r:PlaybackRequest)=>configured(r))};
 const hook=renderHook(({owner,selection}:{owner:ActiveProject;selection:Region|undefined})=>{renders++;return usePlayback(owner,id,selection,api);},{initialProps:{owner:s.active,selection}});
 const arrow=(key='ArrowRight')=>{let accepted=false;act(()=>{accepted=hook.result.current.seekShortcut({key,target:document.body});});return accepted;};
 const waitCalls=async(n:number)=>{await waitFor(()=>expect(api.configure).toHaveBeenCalledTimes(n));await act(async()=>{});};
 const publish=(patch:Partial<PlaybackStatus>)=>act(()=>{stream={...stream,...patch};emit(stream);});
 const advance=(seconds:number)=>{stream={...stream,positionSeconds:seconds};};
 const hold=()=>{let release!:()=>void,reject!:(reason:unknown)=>void;api.configure.mockImplementationOnce(async r=>new Promise<PlaybackStatus>((resolve,fail)=>{release=()=>resolve(configured(r));reject=fail;}));return{release:()=>release(),reject:(reason:unknown)=>reject(reason)};};
 const dispose=()=>{hook.unmount();s.active.lifecycle.dispose();};
 return{s,doc,id,api,hook,arrow,waitCalls,publish,advance,hold,dispose,renders:()=>renders,last:()=>api.configure.mock.calls.at(-1)![0]};
}
it('arrow seek reads latest native progress without workspace renders and preserves playing intent',async()=>{
 const r=arrowSeekRig();act(()=>r.hook.result.current.playFile());await r.waitCalls(1);
 const before=r.renders();r.publish({positionSeconds:4.25,consumedFrames:204000});expect(r.renders()).toBe(before);
 expect(r.arrow()).toBe(true);await r.waitCalls(2);expect(r.last()).toMatchObject({seekSeconds:6.25,play:true,mode:{mode:'processed'}});
 r.arrow('ArrowLeft');await r.waitCalls(3);expect(r.last()).toMatchObject({seekSeconds:4.25,play:true});r.dispose();
});
it('arrow seek preserves paused, stopped and both buffering playback intentions',async()=>{
 const r=arrowSeekRig();r.arrow();await r.waitCalls(1);expect(r.last().play).toBe(false);
 r.publish({state:'buffering',positionSeconds:3});r.arrow();await r.waitCalls(2);expect(r.last()).toMatchObject({play:false,seekSeconds:5});
 act(()=>r.hook.result.current.toggle());await r.waitCalls(3);r.publish({state:'buffering',positionSeconds:4});r.arrow();await r.waitCalls(4);expect(r.last()).toMatchObject({play:true,seekSeconds:6});
 act(()=>r.hook.result.current.toggle());await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
 r.arrow('ArrowLeft');await r.waitCalls(5);expect(r.last()).toMatchObject({play:false,seekSeconds:4});
 act(()=>r.hook.result.current.stop());await waitFor(()=>expect(r.hook.result.current.status.state).toBe('stopped'));
 r.arrow();await r.waitCalls(6);expect(r.last()).toMatchObject({play:false,seekSeconds:6});r.dispose();
});
it('arrow seek uses valid cues without a stream and ignores invalid or out of file cues',async()=>{
 for(const [cue,target] of [[3,5],[10,2],[12,2],[NaN,2],[-1,2]]){
  const r=arrowSeekRig();act(()=>r.hook.result.current.setCue(r.s.active,r.id,cue));r.arrow();await r.waitCalls(1);expect(r.last()).toMatchObject({seekSeconds:target,play:false});r.dispose();
 }
});
it('arrow seek accumulates repeated and reversed arrows before configure acknowledgement',async()=>{
 for(const [keys,target] of [[['ArrowRight','ArrowRight'],9],[['ArrowRight','ArrowLeft'],5]] as const){
  const r=arrowSeekRig(),held=r.hold();act(()=>r.hook.result.current.setCue(r.s.active,r.id,3));r.arrow();await r.waitCalls(1);
  for(const key of keys)r.arrow(key);
  await act(async()=>held.release());await r.waitCalls(2);expect(r.last()).toMatchObject({seekSeconds:target,play:false});r.dispose();
 }
});
it('arrow seek clamps file, selection and short audio boundaries without wrapping when looping',async()=>{
 const r=arrowSeekRig();act(()=>{r.hook.result.current.update({looping:true});r.hook.result.current.setCue(r.s.active,r.id,9);});r.arrow();await r.waitCalls(1);expect(r.last()).toMatchObject({seekSeconds:10,looping:true,play:false});
 r.arrow('ArrowLeft');await r.waitCalls(2);expect(r.last().seekSeconds).toBe(8);r.publish({positionSeconds:0});r.arrow('ArrowLeft');await r.waitCalls(3);expect(r.last().seekSeconds).toBe(0);r.dispose();
 const region={...fixture.annotations[0].region,startSeconds:3,endSeconds:4};const selection=arrowSeekRig(region);selection.arrow();await selection.waitCalls(1);expect(selection.last()).toMatchObject({seekSeconds:4,mode:{mode:'selection',region}});selection.arrow('ArrowLeft');await selection.waitCalls(2);expect(selection.last().seekSeconds).toBe(3);selection.dispose();
 const short=arrowSeekRig();short.doc.media[0].frameCount=short.doc.media[0].sampleRate*.5;short.hook.rerender({owner:short.s.active,selection:undefined});short.arrow();await short.waitCalls(1);expect(short.last().seekSeconds).toBe(.5);short.dispose();
});
it('arrow seek retains explicit file and selection ranges and sound versions',async()=>{
 const region={...fixture.annotations[0].region,startSeconds:3,endSeconds:4};const r=arrowSeekRig(region);
 act(()=>{r.hook.result.current.updateWorkspaceSource('original');r.hook.result.current.playFile();});await r.waitCalls(1);r.publish({positionSeconds:6});r.arrow();await r.waitCalls(2);expect(r.last()).toMatchObject({seekSeconds:8,play:true,mode:{mode:'original'}});
 act(()=>r.hook.result.current.playSelection(region,'processed'));await r.waitCalls(3);r.arrow();await r.waitCalls(4);expect(r.last()).toMatchObject({seekSeconds:4,mode:{mode:'selection',selectionSource:'processed',region}});
 // Natural looping progress after a clamped request is the next valid starting point.
 r.publish({positionSeconds:3.1});r.arrow('ArrowLeft');await r.waitCalls(5);expect(r.last().seekSeconds).toBe(3);r.dispose();
});
it('arrow seek clears pending targets after success and failure',async()=>{
 const r=arrowSeekRig();r.arrow();await r.waitCalls(1);r.publish({positionSeconds:5});r.arrow();await r.waitCalls(2);expect(r.last().seekSeconds).toBe(7);
 const held=r.hold();r.arrow();await r.waitCalls(3);await act(async()=>held.reject({code:'DeviceFailed',message:'seek failed',retryable:true}));await waitFor(()=>expect(r.hook.result.current.error?.message).toBe('seek failed'));
 r.arrow('ArrowLeft');await r.waitCalls(4);expect(r.last()).toMatchObject({seekSeconds:5,play:false});r.dispose();
});
it('arrow seek ignores stale configure failures without losing the newer accumulated target',async()=>{
 const r=arrowSeekRig(),held=r.hold();act(()=>r.hook.result.current.setCue(r.s.active,r.id,3));r.arrow();await r.waitCalls(1);
 r.arrow();await act(async()=>held.reject({code:'DeviceFailed',message:'obsolete seek',retryable:true}));await r.waitCalls(2);
 expect(r.last()).toMatchObject({seekSeconds:7,play:false});expect(r.hook.result.current.error).toBeNull();
 r.publish({positionSeconds:4});r.arrow();await r.waitCalls(3);expect(r.last().seekSeconds).toBe(6);r.dispose();
});
it('arrow seek replaces pending targets on pause, stop and a new paused cue, ignoring stale acknowledgements',async()=>{
 for(const action of ['pause','stop','cue'] as const){
  const r=arrowSeekRig();act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:3});
  if(action==='cue'){act(()=>r.hook.result.current.toggle());await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));}
  const held=r.hold();r.arrow();await r.waitCalls(2);r.arrow();
  act(()=>{if(action==='pause')r.hook.result.current.toggle();else if(action==='stop')r.hook.result.current.stop();else r.hook.result.current.setCue(r.s.active,r.id,1);});
  r.arrow('ArrowLeft');await act(async()=>held.release());await r.waitCalls(3);
  expect(r.last()).toMatchObject({seekSeconds:action==='cue'?0:1,play:false});r.dispose();
 }
});
it('arrow seek invalidates pending targets on source and project replacement',async()=>{
 const r=arrowSeekRig(),other={...r.doc.media[0],id:'22222222-2222-4222-8222-222222222222'};r.doc.media.push(other);r.hook.rerender({owner:r.s.active,selection:undefined});
 const held=r.hold();act(()=>r.hook.result.current.setCue(r.s.active,r.id,3));r.arrow();await r.waitCalls(1);r.arrow();act(()=>r.hook.result.current.selectSource(other.id));r.arrow();
 await act(async()=>held.release());await r.waitCalls(2);expect(r.last()).toMatchObject({mediaId:other.id,seekSeconds:2,play:false});
 const pending=r.hold();r.arrow();await r.waitCalls(3);r.arrow();const old=r.hook.result.current,replacement=activeProject();replacement.active.store.snapshot.document.media[0].frameCount=replacement.active.store.snapshot.document.media[0].sampleRate*10;
 act(()=>r.hook.rerender({owner:replacement.active,selection:undefined}));expect(old.seekShortcut({key:'ArrowRight',target:document.body})).toBe(false);r.arrow();
 await act(async()=>pending.release());await r.waitCalls(4);expect(r.last()).toMatchObject({projectId:replacement.active.store.snapshot.document.projectId,mediaId:r.id,seekSeconds:2,play:false});r.dispose();replacement.active.lifecycle.dispose();
});
it('arrow seek rejects blocked workspaces, absent media and invalid actual selections',()=>{
 const r=arrowSeekRig();expect(r.arrow('Home')).toBe(false);const endTransition=r.s.active.store.beginTransition();expect(r.arrow()).toBe(false);endTransition();
 r.doc.media=[];expect(r.arrow()).toBe(false);r.dispose();
 const invalid=arrowSeekRig({...fixture.annotations[0].region,startSeconds:3,endSeconds:11});expect(invalid.arrow()).toBe(false);invalid.dispose();
 const unavailableApi={available:()=>false,devices:async()=>[],listen:async()=>()=>{},control:async()=>emptyPlayback,configure:vi.fn(async()=>emptyPlayback)};
 const noProject=renderHook(()=>usePlayback(null,null,undefined,unavailableApi));expect(noProject.result.current.seekShortcut({key:'ArrowRight',target:document.body})).toBe(false);noProject.unmount();
});
it('arrow seek starts from reset position after a source round trip before reset acknowledgements',async()=>{
 for(const action of ['play','arrow'] as const){
  const r=arrowSeekRig(),other={...r.doc.media[0],id:'22222222-2222-4222-8222-222222222222'};r.doc.media.push(other);r.hook.rerender({owner:r.s.active,selection:undefined});
  try{
   act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:4.25});
   let releaseReset!:()=>void;
   r.api.control.mockImplementationOnce(async()=>{await new Promise<void>(resolve=>releaseReset=resolve);return{...emptyPlayback,generation:2};});
   act(()=>r.hook.result.current.selectSource(other.id));await waitFor(()=>expect(releaseReset).toBeTypeOf('function'));
   act(()=>r.hook.result.current.selectSource(r.id));expect(r.hook.result.current.status).toMatchObject({mediaId:null,state:'stopped',positionSeconds:0});
   if(action==='play')act(()=>r.hook.result.current.toggle());else expect(r.arrow()).toBe(true);
   await act(async()=>releaseReset());await r.waitCalls(2);
   expect(r.last()).toMatchObject({mediaId:r.id,seekSeconds:action==='play'?0:2,play:action==='play'});
  }finally{r.dispose();}
 }
});

it('samples the live native position when changing rate and ignores obsolete progress',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);
  r.publish({positionSeconds:4.25,consumedFrames:204000});
  const previous=r.hook.result.current.status,held=r.hold();
  act(()=>r.hook.result.current.setRate('half'));await r.waitCalls(2);
  expect(r.last()).toMatchObject({rate:'half',play:true,seekSeconds:null,preserveEnd:true});
  r.publish({positionSeconds:5});expect(r.hook.result.current.status.positionSeconds).toBe(4.25);
  await act(async()=>held.release());
  expect(r.hook.result.current.status).toMatchObject({rate:'half',positionSeconds:5});
  const current=r.hook.result.current.status;
  r.publish({...previous,positionSeconds:7});expect(r.hook.result.current.status).toBe(current);
  expect(r.arrow()).toBe(true);await r.waitCalls(3);expect(r.last()).toMatchObject({rate:'half',seekSeconds:7});
  expect(r.arrow('ArrowLeft')).toBe(true);await r.waitCalls(4);expect(r.last()).toMatchObject({rate:'half',seekSeconds:5});
 }finally{r.dispose();}
});

it('retains the rate and range without starting when stopped or switching rate while paused',async()=>{
 const region={...fixture.annotations[0].region,startSeconds:3,endSeconds:7},r=arrowSeekRig(region);
 try{
  act(()=>r.hook.result.current.setRate('half'));await act(async()=>{});
  expect(r.api.configure).not.toHaveBeenCalled();expect(r.hook.result.current.status.state).toBe('stopped');
  act(()=>r.hook.result.current.playSelection(region,'original'));await r.waitCalls(1);
  expect(r.last()).toMatchObject({rate:'half',mode:{mode:'selection',selectionSource:'original',region},seekSeconds:3,play:true});
  r.publish({positionSeconds:4.25});act(()=>r.hook.result.current.toggle());
  await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
  const held=r.hold();act(()=>r.hook.result.current.setRate('normal'));await r.waitCalls(2);
  expect(r.last()).toMatchObject({rate:'normal',mode:{mode:'selection',selectionSource:'original',region},seekSeconds:null,play:false});
  await act(async()=>held.release());
  expect(r.hook.result.current.status).toMatchObject({state:'paused',positionSeconds:4.25});
  act(()=>r.hook.result.current.stop());await waitFor(()=>expect(r.hook.result.current.status.state).toBe('stopped'));
  const stopped=r.hook.result.current.status;
  act(()=>r.hook.result.current.setRate('half'));await act(async()=>{});
  expect(r.api.configure).toHaveBeenCalledTimes(2);expect(r.hook.result.current.status).toBe(stopped);
 }finally{r.dispose();}
});

it.each(['seek','play-from'] as const)('prefers the latest explicit source target during an unsettled %s and rapid rate changes',async action=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  const held=r.hold();
  act(()=>action==='seek'?r.hook.result.current.seek(6):r.hook.result.current.playFrom(r.s.active,r.id,6));await r.waitCalls(2);
  act(()=>{
   if(action==='seek')r.hook.result.current.seek(7);
   r.hook.result.current.setRate('half');
   r.hook.result.current.setRate('normal');r.hook.result.current.setRate('half');
  });
  await act(async()=>held.release());await r.waitCalls(3);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:action==='seek'?7:6,play:true});
 }finally{r.dispose();}
});

it('applies the latest rate with the latest pause intent when a rate configure is unsettled',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:4.25});
  const held=r.hold();act(()=>r.hook.result.current.setRate('half'));await r.waitCalls(2);
  act(()=>{r.hook.result.current.setRate('normal');r.hook.result.current.toggle();});
  expect(r.hook.result.current.playing).toBe(false);
  await act(async()=>held.release());await r.waitCalls(3);
  expect(r.last()).toMatchObject({rate:'normal',seekSeconds:null,play:false});
  expect(r.hook.result.current.status).toMatchObject({rate:'normal',state:'paused',positionSeconds:4.25});
 }finally{r.dispose();}
});

it.each(['in flight','still queued'] as const)('keeps a seek %s when Pause and a rate change supersede it',async timing=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  const held=timing==='in flight'?r.hold():null;
  if(held){act(()=>r.hook.result.current.seek(6));await r.waitCalls(2);}
  act(()=>{
   if(!held)r.hook.result.current.seek(6);
   r.hook.result.current.toggle();
   r.hook.result.current.setRate('half');
  });
  if(held)await act(async()=>held.release());
  await r.waitCalls(held?3:2);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:6,play:false});
  expect(r.last()).not.toHaveProperty('preserveEnd');
  expect(r.hook.result.current.status).toMatchObject({state:'paused',positionSeconds:6});
 }finally{r.dispose();}
});

it('applies a queued seek when Pause acknowledges before the rate changes',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  const held=r.hold();act(()=>r.hook.result.current.update({volume:.5}));await r.waitCalls(2);
  act(()=>{r.hook.result.current.seek(6);r.hook.result.current.toggle();});
  await act(async()=>held.release());
  await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
  expect(r.hook.result.current.status.positionSeconds).toBe(6);
  expect(r.last()).toMatchObject({rate:'normal',seekSeconds:6,play:false});
  act(()=>r.hook.result.current.setRate('half'));await r.waitCalls(4);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:null,play:false});
  expect(r.hook.result.current.status).toMatchObject({state:'paused',positionSeconds:6});
 }finally{r.dispose();}
});

it('uses the native acknowledged Pause position when no explicit seek is pending',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  const nativeControl=r.api.control.getMockImplementation()!;
  let releasePause!:()=>void;
  r.api.control.mockImplementationOnce(action=>new Promise(resolve=>{releasePause=()=>resolve(nativeControl(action));}));
  act(()=>r.hook.result.current.toggle());
  await waitFor(()=>expect(releasePause).toBeTypeOf('function'));
  r.advance(3);
  act(()=>r.hook.result.current.setRate('half'));
  expect(r.hook.result.current.status.positionSeconds).toBe(2);
  await act(async()=>releasePause());await r.waitCalls(2);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:null,play:false});
  expect(r.hook.result.current.status).toMatchObject({rate:'half',state:'paused',positionSeconds:3});
 }finally{r.dispose();}
});

it('pauses native playback when setting a cue supersedes the paused seek',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  const held=r.hold();act(()=>r.hook.result.current.update({volume:.5}));await r.waitCalls(2);
  act(()=>{
   r.hook.result.current.seek(6);
   r.hook.result.current.toggle();
   r.hook.result.current.setCue(r.s.active,r.id,8);
  });
  await act(async()=>held.release());
  expect(r.api.control).toHaveBeenLastCalledWith('pause');
  expect(r.api.configure).toHaveBeenCalledTimes(2);
  expect(r.hook.result.current.status).toMatchObject({state:'paused',positionSeconds:2});
 }finally{r.dispose();}
});

it('retries a paused rate change after a new cue and uses the cue on the next Play',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  act(()=>r.hook.result.current.toggle());
  await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
  const held=r.hold();act(()=>r.hook.result.current.setRate('half'));await r.waitCalls(2);
  act(()=>r.hook.result.current.setCue(r.s.active,r.id,8));
  await act(async()=>held.reject({code:'DeviceFailed',message:'rate change rejected',retryable:true}));
  expect(r.hook.result.current.error?.message).toBe('rate change rejected');
  act(()=>r.hook.result.current.retry());await r.waitCalls(3);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:null,play:false});
  act(()=>r.hook.result.current.toggle());await r.waitCalls(4);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:8,play:true});
 }finally{r.dispose();}
});

it('keeps an existing cue as the next start when changing rate while paused',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  act(()=>r.hook.result.current.toggle());
  await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
  act(()=>{r.hook.result.current.setCue(r.s.active,r.id,8);r.hook.result.current.setRate('half');});await r.waitCalls(2);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:null,play:false});
  act(()=>r.hook.result.current.toggle());await r.waitCalls(3);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:8,play:true});
 }finally{r.dispose();}
});

it('keeps a paused explicit file outside the active selection when changing rate after a cue',async()=>{
 const region={...fixture.annotations[0].region,startSeconds:3,endSeconds:7},r=arrowSeekRig(region);
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  act(()=>r.hook.result.current.toggle());
  await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
  act(()=>{r.hook.result.current.setCue(r.s.active,r.id,8);r.hook.result.current.setRate('half');});
  await r.waitCalls(2);
  expect(r.last()).toMatchObject({rate:'half',mode:{mode:'processed'},seekSeconds:null,play:false});
  expect(r.hook.result.current.status).toMatchObject({state:'paused',positionSeconds:2});
 }finally{r.dispose();}
});

it('resumes from a new explicit seek after a cue during a paused rate change',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  act(()=>r.hook.result.current.toggle());
  await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
  const held=r.hold();act(()=>r.hook.result.current.setRate('half'));await r.waitCalls(2);
  act(()=>{r.hook.result.current.setCue(r.s.active,r.id,8);r.hook.result.current.seek(6);});
  await act(async()=>held.release());await r.waitCalls(3);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:6,play:false});
  act(()=>r.hook.result.current.toggle());await r.waitCalls(4);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:null,play:true});
  expect(r.hook.result.current.status.positionSeconds).toBe(6);
 }finally{r.dispose();}
});

it('discards a failed rate seek target when a cue is set before retry',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  act(()=>r.hook.result.current.toggle());
  await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
  const held=r.hold();act(()=>r.hook.result.current.update({volume:.5}));await r.waitCalls(2);
  const failed=r.hold();
  act(()=>{r.hook.result.current.seek(6);r.hook.result.current.setRate('half');});
  await act(async()=>held.release());await r.waitCalls(3);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:6,play:false});
  await act(async()=>failed.reject({code:'DeviceFailed',message:'rate seek rejected',retryable:true}));
  act(()=>r.hook.result.current.setCue(r.s.active,r.id,8));
  act(()=>r.hook.result.current.retry());await r.waitCalls(4);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:null,play:false});
  expect(r.hook.result.current.status.positionSeconds).toBe(2);
 }finally{r.dispose();}
});

it('retries in the parked file scope when a cue replaces a failed selection seek',async()=>{
 const region={...fixture.annotations[0].region,startSeconds:3,endSeconds:7},r=arrowSeekRig(region);
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  act(()=>r.hook.result.current.toggle());
  await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
  const held=r.hold();act(()=>r.hook.result.current.update({volume:.5}));await r.waitCalls(2);
  const failed=r.hold();
  act(()=>{
   r.hook.result.current.setCue(r.s.active,r.id,8);
   r.hook.result.current.seek(6);
   r.hook.result.current.setRate('half');
  });
  await act(async()=>held.release());await r.waitCalls(3);
  expect(r.last()).toMatchObject({rate:'half',mode:{mode:'selection',region},seekSeconds:6,play:false});
  await act(async()=>failed.reject({code:'DeviceFailed',message:'rate seek rejected',retryable:true}));
  act(()=>r.hook.result.current.setCue(r.s.active,r.id,9));
  act(()=>r.hook.result.current.retry());await r.waitCalls(4);
  expect(r.last()).toMatchObject({rate:'half',mode:{mode:'processed'},seekSeconds:null,play:false});
  expect(r.hook.result.current.status.positionSeconds).toBe(2);
 }finally{r.dispose();}
});

it('keeps the paused rate request when a cue replaces its queued seek',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  const held=r.hold();act(()=>r.hook.result.current.update({volume:.5}));await r.waitCalls(2);
  act(()=>{
   r.hook.result.current.seek(6);
   r.hook.result.current.toggle();
   r.hook.result.current.setRate('half');
   r.hook.result.current.setCue(r.s.active,r.id,8);
  });
  await act(async()=>held.release());
  expect(r.api.configure).toHaveBeenCalledTimes(3);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:null,play:false});
  expect(r.hook.result.current.status.positionSeconds).toBe(2);
  act(()=>r.hook.result.current.toggle());await r.waitCalls(4);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:8,play:true});
 }finally{r.dispose();}
});

it('preserves explicit Play when a queued rate change supersedes it',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:2});
  act(()=>r.hook.result.current.toggle());
  await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
  act(()=>{r.hook.result.current.toggle();r.hook.result.current.setRate('half');});
  await r.waitCalls(2);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:null,play:true});
  expect(r.last()).not.toHaveProperty('preserveEnd');
 }finally{r.dispose();}
});

it('preserves rate across sources but drops stale positions and resets rate on a new project session',async()=>{
 const r=arrowSeekRig(),replacement=activeProject(),other={...r.doc.media[0],id:'22222222-2222-4222-8222-222222222222'};
 try{
  r.doc.media.push(other);r.hook.rerender({owner:r.s.active,selection:undefined});
  const held=r.hold();act(()=>r.hook.result.current.playFrom(r.s.active,r.id,8));await r.waitCalls(1);
  act(()=>{r.hook.result.current.setRate('half');r.hook.result.current.selectSource(other.id);r.hook.result.current.toggle();});
  await act(async()=>held.release());await r.waitCalls(2);
  expect(r.last()).toMatchObject({mediaId:other.id,rate:'half',seekSeconds:0,play:true});
  const pending=r.hold();act(()=>r.hook.result.current.setRate('normal'));await r.waitCalls(3);
  const retired=r.hook.result.current;act(()=>retired.setRate('half'));
  r.hook.rerender({owner:replacement.active,selection:undefined});
  act(()=>{retired.setRate('half');r.hook.result.current.toggle();});
  await act(async()=>pending.release());await r.waitCalls(4);
  expect(r.hook.result.current.rate).toBe('normal');
  expect(r.last()).toMatchObject({mediaId:r.id,rate:'normal',seekSeconds:0,play:true});
 }finally{r.dispose();replacement.active.lifecycle.dispose();}
});

it.each(['rejection','worker error'] as const)('surfaces a paused rate change %s and retries its rate, range and position',async failure=>{
 const region={...fixture.annotations[0].region,startSeconds:3,endSeconds:7},r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playSelection(region,'original'));await r.waitCalls(1);
  r.publish({positionSeconds:4.25});act(()=>r.hook.result.current.toggle());
  await waitFor(()=>expect(r.hook.result.current.status.state).toBe('paused'));
  const held=r.hold();act(()=>r.hook.result.current.setRate('half'));await r.waitCalls(2);
  const error={code:'DeviceFailed',message:'half-speed render failed',retryable:true} as const;
  if(failure==='rejection'){await act(async()=>held.reject(error));r.advance(5);}
  else{await act(async()=>held.release());r.publish({state:'error',error,positionSeconds:4.75});}
  expect(r.hook.result.current.error).toEqual(error);
  act(()=>r.hook.result.current.retry());await r.waitCalls(3);
  expect(r.last()).toMatchObject({rate:'half',mode:{mode:'selection',selectionSource:'original',region},seekSeconds:failure==='rejection'?null:4.75,play:false});
  expect(r.hook.result.current.status.positionSeconds).toBe(failure==='rejection'?5:4.75);
  expect(r.hook.result.current.error).toBeNull();
 }finally{r.dispose();}
});

it('reports a half-rate request acknowledged at normal speed and retries the selected rate',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.setRate('half'));
  r.api.configure.mockResolvedValueOnce({...emptyPlayback,generation:2,mediaId:r.id,projectId:r.doc.projectId,state:'buffering'});
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);
  expect(r.hook.result.current.error?.message).toBe('原生播放未应用所选倍速');
  r.publish({generation:2,projectId:r.doc.projectId,mediaId:r.id,state:'playing',positionSeconds:3});
  expect(r.hook.result.current.status).toMatchObject({state:'error',positionSeconds:0});
  act(()=>r.hook.result.current.retry());await r.waitCalls(2);
  expect(r.last()).toMatchObject({rate:'half',play:true});
  expect(r.hook.result.current.status.rate).toBe('half');
 }finally{r.dispose();}
});

it('releases the background guard if the prior stream ends after a rejected rate change',async()=>{
 const r=arrowSeekRig();
 try{
  act(()=>r.hook.result.current.playFile());await r.waitCalls(1);r.publish({positionSeconds:4.25});
  const held=r.hold();act(()=>r.hook.result.current.setRate('half'));await r.waitCalls(2);
  await act(async()=>held.reject({code:'DeviceFailed',message:'half-speed configure rejected',retryable:true}));
  expect(r.s.active.lifecycle.allowsBackgroundTransition).toBe(false);
  r.publish({state:'ended',positionSeconds:10});
  expect(r.s.active.lifecycle.allowsBackgroundTransition).toBe(true);
  expect(r.hook.result.current.status).toMatchObject({state:'error',positionSeconds:4.25});
  act(()=>r.hook.result.current.retry());await r.waitCalls(3);
  expect(r.last()).toMatchObject({rate:'half',seekSeconds:null,play:true});
 }finally{r.dispose();}
});
