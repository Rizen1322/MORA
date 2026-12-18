import {afterEach,expect,it,vi} from 'vitest';
vi.mock('../src/audio/controller.ts',()=>({PlayerController:class{
  state={queue:[{trackId:'a'},{trackId:'b'}],index:0};
  subscribe(){return ()=>{};}
  onAnalysisDone=vi.fn();
}}));
vi.mock('../src/lib/api.ts',()=>({api:{library:vi.fn(async()=>({tracks:[]})), libraryChanges:vi.fn(), discordBotStatus:vi.fn(async()=>({status:null}))}}));
import {connectEvents,controller,useApp} from '../src/store/app.ts';
import {api} from '../src/lib/api.ts';
import type { Track } from '../src/lib/api.ts';

class Stream {
  static all:Stream[]=[];
  onopen:(()=>void)|null=null;
  onmessage:((e:{data:string})=>void)|null=null;
  onerror:(()=>void)|null=null;
  close=vi.fn();
  constructor(){Stream.all.push(this);}
}
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.clearAllMocks();Stream.all=[];});
it('refreshes ready words without sending a word-completion notification into the audio planner',()=>{
  vi.stubGlobal('EventSource',Stream);useApp.setState({serverOnline:true,lyricsReady:null});
  const close=connectEvents();
  try{
    Stream.all[0].onmessage!({data:JSON.stringify({type:'lyrics',trackId:'a',hash:'abc'})});
    expect(useApp.getState().lyricsReady).toEqual({trackId:'a',hash:'abc'});
    expect(controller.onAnalysisDone).not.toHaveBeenCalled();
    expect(api.library).not.toHaveBeenCalled();
  }finally{close();}
});
it('resynchronizes current/next readiness after a dropped SSE connection',async()=>{
  vi.useFakeTimers();vi.stubGlobal('EventSource',Stream);useApp.setState({serverOnline:true});
  const close=connectEvents();
  try{
    Stream.all[0].onerror!();expect(useApp.getState().serverOnline).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);Stream.all[1].onopen!();
    await Promise.resolve();await Promise.resolve();
    expect(api.library).toHaveBeenCalledOnce();
    expect(controller.onAnalysisDone).toHaveBeenCalledWith('a');expect(controller.onAnalysisDone).toHaveBeenCalledWith('b');
    expect(useApp.getState().lyricsReady?.trackId).toBe('a');
  }finally{close();}
});
it('cancels a pending library reload when the event subscription closes',async()=>{
  vi.useFakeTimers();vi.stubGlobal('EventSource',Stream);
  const close=connectEvents();
  Stream.all[0].onmessage!({data:JSON.stringify({type:'library',reason:'test'})});
  close();await vi.advanceTimersByTimeAsync(1000);
  expect(api.library).not.toHaveBeenCalled();
});

it('batches library and download changes by track and keeps unmodified tracks', async () => {
  vi.useFakeTimers(); vi.stubGlobal('EventSource', Stream);
  const keep = { id: 'keep', title: 'Untouched', addedAt: 1 } as Track;
  const old = { id: 'old', title: 'Removed', addedAt: 2 } as Track;
  const fresh = { id: 'new', title: 'New', addedAt: 3 } as Track;
  useApp.setState({ loaded: true, serverOnline: true, loadError: null, tracks: new Map([[keep.id, keep], [old.id, old]]), order: [old.id, keep.id] });
  vi.mocked(api.libraryChanges).mockResolvedValue({ tracks: [fresh], removed: ['old'] });
  const close = connectEvents();
  try {
    const send = (payload: object) => Stream.all[0].onmessage!({ data: JSON.stringify(payload) });
    send({ type: 'library', reason: 'deleted', trackId: 'old' });
    send({ type: 'library', reason: 'added', trackId: 'new' });
    send({ type: 'download', job: { id: 'job', state: 'done', trackId: 'new' } });
    await vi.advanceTimersByTimeAsync(150);
    expect(api.libraryChanges).toHaveBeenCalledExactlyOnceWith(['old', 'new']);
    expect(api.library).not.toHaveBeenCalled();
    expect(useApp.getState().tracks.get(keep.id)).toBe(keep);
    expect(useApp.getState().tracks.has(old.id)).toBe(false);
    expect(useApp.getState().order).toEqual(['new', 'keep']);
  } finally { close(); }
});
