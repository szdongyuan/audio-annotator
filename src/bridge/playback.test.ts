import {expect,it,vi} from 'vitest';
const { invoked, listened }=vi.hoisted(()=>({invoked:vi.fn(),listened:vi.fn()}));
vi.mock('@tauri-apps/api/core',()=>({invoke:invoked,isTauri:()=>true}));
vi.mock('@tauri-apps/api/event',()=>({listen:listened}));
import {createPlaybackClient,emptyPlayback} from './playback';
const id='11111111-1111-4111-8111-111111111111';
const monitorRequest={projectId:id,mediaId:id,generation:9,monitorGainDb:6};
const configureRequest={
 projectId:id,mediaId:id,mode:{mode:'original'} as const,bypass:false,looping:false,
 volume:1,monitorGainDb:0,deviceId:null,seekSeconds:null,play:false,
};
const legacyStatus=Object.fromEntries(Object.entries({
 ...emptyPlayback,projectId:id,mediaId:id,generation:9,
}).filter(([key])=>key!=='rate'));
const statusSamples=[
 {payload:legacyStatus,expected:'normal'},
 {payload:{...legacyStatus,rate:'normal'},expected:'normal'},
 {payload:{...legacyStatus,rate:'half'},expected:'half'},
] as const;
const invalidStatuses=[
 ...['fast',null,0.5,undefined].map(rate=>({...legacyStatus,rate})),
 {...legacyStatus,rate:'half',positionSeconds:NaN},
 {...legacyStatus,rate:'half',unknown:1},
];

it.each(['configure','monitorGain','control'] as const)('validates and normalizes the %s status rate',async command=>{
 const api=createPlaybackClient('owner');
 const getStatus={
  configure:()=>api.configure(configureRequest),
  monitorGain:()=>api.monitorGain(monitorRequest),
  control:()=>api.control('pause'),
 }[command];
 for(const {payload,expected} of statusSamples) {
  invoked.mockResolvedValue(payload);
  await expect(getStatus()).resolves.toMatchObject({rate:expected});
 }
 for(const payload of invalidStatuses) {
  invoked.mockResolvedValue(payload);
  await expect(getStatus()).rejects.toThrow('Invalid playback boundary');
 }
});

it('forwards an explicit half-speed request and lets native default an omitted rate',async()=>{
 const api=createPlaybackClient('owner');
 invoked.mockResolvedValue(legacyStatus);
 await api.configure(configureRequest);
 expect(invoked).toHaveBeenLastCalledWith('playback_configure',{runtimeNonce:'owner',request:configureRequest},undefined);
 const halfRequest={...configureRequest,rate:'half'} as const;
 invoked.mockResolvedValue({...legacyStatus,rate:'half'});
 await api.configure(halfRequest);
 expect(invoked).toHaveBeenLastCalledWith('playback_configure',{runtimeNonce:'owner',request:halfRequest},undefined);
 for(const rate of ['fast',null,0.5,undefined]) {
  invoked.mockClear();
  await expect(api.configure({...configureRequest,rate} as typeof halfRequest)).rejects.toThrow('Invalid playback boundary');
  expect(invoked).not.toHaveBeenCalled();
 }
});

it('forwards a boolean preserveEnd request and rejects invalid boundary values',async()=>{
 const api=createPlaybackClient();
 const request={...configureRequest,preserveEnd:true,rate:'half'} as const;
 invoked.mockResolvedValue({...legacyStatus,rate:'half'});
 await api.configure(request);
 expect(invoked).toHaveBeenLastCalledWith('playback_configure',{request});
 invoked.mockClear();
 await expect(api.configure({...request,preserveEnd:'true'} as unknown as typeof request)).rejects.toThrow('Invalid playback boundary');
 expect(invoked).not.toHaveBeenCalled();
});

it('validates and normalizes full progress events and stops delivery on unlisten',async()=>{
 const api=createPlaybackClient();
 const callback=vi.fn();
 const unlisten=vi.fn();
 listened.mockResolvedValue(unlisten);
 const stop=await api.listen(callback);
 expect(listened).toHaveBeenCalledWith('playback-progress',expect.any(Function));
 const progress=listened.mock.lastCall![1];
 for(const {payload,expected} of statusSamples) {
  progress({payload});
  expect(callback).toHaveBeenLastCalledWith({...payload,rate:expected});
 }
 for(const payload of invalidStatuses) progress({payload});
 expect(callback).toHaveBeenCalledTimes(statusSamples.length);
 stop();
 progress({payload:legacyStatus});
 expect(unlisten).toHaveBeenCalledOnce();
 expect(callback).toHaveBeenCalledTimes(statusSamples.length);
});

it('shares one in-flight progress sample and discards it after a newer terminal event or unlisten',async()=>{
 const api=createPlaybackClient(), left=vi.fn(), right=vi.fn();
 const unlisten=vi.fn();
 listened.mockResolvedValue(unlisten);
 const stopLeft=await api.listen(left), leftEvent=listened.mock.lastCall![1];
 const stopRight=await api.listen(right), rightEvent=listened.mock.lastCall![1];
 const signal={payload:null};
 const playing={...legacyStatus,state:'playing',positionSeconds:0.2};
 invoked.mockClear();
 let resolve!: (value:unknown)=>void;
 invoked.mockReturnValueOnce(new Promise(value=>{resolve=value;}));
 leftEvent(signal);rightEvent(signal);leftEvent(signal);rightEvent(signal);
 expect(invoked).toHaveBeenCalledExactlyOnceWith('playback_progress_sample');
 resolve(playing);
 await vi.waitFor(()=>{
  expect(left).toHaveBeenCalledExactlyOnceWith({...playing,rate:'normal'});
  expect(right).toHaveBeenCalledExactlyOnceWith({...playing,rate:'normal'});
 });
 invoked.mockReturnValueOnce(new Promise(value=>{resolve=value;}));
 leftEvent(signal);rightEvent(signal);
 stopRight();
 const ended={...playing,state:'ended',positionSeconds:0.4};
 leftEvent({payload:ended});
 resolve(playing);
 await new Promise(value=>setTimeout(value,0));
 expect(left.mock.calls).toEqual([[{...playing,rate:'normal'}],[{...ended,rate:'normal'}]]);
 expect(right).toHaveBeenCalledOnce();
 stopLeft();
});

it('binds strict realtime monitor request and response to captured runtime',async()=>{
 const api=createPlaybackClient('owner');
 const request=monitorRequest;
 invoked.mockResolvedValue({...emptyPlayback,projectId:id,mediaId:id,generation:9});
 await api.monitorGain(request);
 expect(invoked).toHaveBeenCalledWith('playback_monitor_gain',{runtimeNonce:'owner',request},undefined);
 for(const patch of [{monitorGainDb:NaN},{monitorGainDb:24.1},{monitorGainDb:-60.1},{generation:-1},{generation:Infinity},{projectId:'invalid'},{extra:1}]) {
  invoked.mockClear();await expect(api.monitorGain({...request,...patch})).rejects.toThrow();expect(invoked).not.toHaveBeenCalled();
 }
 for(const bad of [{...emptyPlayback,unknown:1},{...emptyPlayback,positionSeconds:NaN},{...emptyPlayback,generation:-1},{...emptyPlayback,presentation:{...emptyPlayback.presentation,drained:'yes'}}]) {
  invoked.mockResolvedValue(bad);await expect(api.monitorGain(request)).rejects.toThrow();
 }
 invoked.mockResolvedValue({...emptyPlayback,projectId:id,mediaId:id,generation:10});
 await expect(api.monitorGain(request)).rejects.toThrow();
});
