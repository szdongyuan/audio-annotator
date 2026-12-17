import { StrictMode, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { MediaDescriptor } from '../../bridge/types';
import fixture from '../../../tests/fixtures/document-v3.json';
import { GlobalSettings } from '../settings/GlobalSettings';
import { LocalSettingsProvider, LocalSettingsStore, useLocalSettings } from '../settings/localSettings';
import { ColorScale } from './ColorScale';
import { dbDisplay, dbRange, adjustDb } from './dbRange';
import { RangeControl, RangeEditor } from './RangeControl';
import { RangePreviewScope, usePreviewView } from './RangePreview';
import { defaultView } from './workspace';

const view = defaultView(fixture.media[0] as MediaDescriptor);
const range = { low: -120, high: -20 };
afterEach(() => { vi.unstubAllGlobals(); });
it('preserves prior color mappings at the defaults and limits without changing the other edge', () => {
  for (const gainDb of [-60, -20, 0, 20.5, 60]) {
    for (const dynamicRangeDb of [20, 60, 100, 160]) {
      const saved = { gainDb, dynamicRangeDb };
      expect(dbDisplay(dbRange(saved))).toEqual(saved);
    }
  }
  expect(dbRange({ gainDb: 20, dynamicRangeDb: 100 })).toEqual(range);
  expect(adjustDb(range, 'low', 30)).toEqual({ low: -90, high: -20 });
  expect(adjustDb(range, 'high', 10)).toEqual({ low: -120, high: -10 });
  expect(adjustDb(range, 'both', -300)).toEqual({ low: -160, high: -60 });
  expect(adjustDb(range, 'low', 300)).toEqual({ low: -40, high: -20 });
});

it('previews once per completed drag and discards cancelled drags', () => {
  vi.stubGlobal('PointerEvent', MouseEvent);
  const change = vi.fn();
  const ui = render(<RangeControl value={range} onChange={change}/>);
  const track = ui.container.querySelector<HTMLElement>('.db-range-track')!;
  track.setPointerCapture = vi.fn();
  track.getBoundingClientRect = () => ({ left:0, width:294 }) as DOMRect;
  const point = (x: number) => ({ pointerId: 5, button: 0, clientX: x + 7 });
  fireEvent.pointerDown(track, point(100));
  fireEvent.pointerMove(track, point(125));
  expect(screen.getByLabelText('频谱下限（dB）')).toHaveValue(-95);
  expect(change).not.toHaveBeenCalled();
  fireEvent.pointerUp(track, point(130));
  expect(change).toHaveBeenCalledExactlyOnceWith({ low: -90, high: -20 });
  fireEvent.pointerDown(track, point(150));
  fireEvent.pointerMove(track, point(160));
  expect(screen.getByLabelText('频谱上限（dB）')).toHaveValue(-10);
  fireEvent.pointerCancel(track, point(160));
  fireEvent.pointerUp(track, point(160));
  expect(change).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText('频谱上限（dB）')).toHaveValue(-20);
});

it('locks the width for typed values, and Enter previews without submitting the form', () => {
  const submit = vi.fn(), change = vi.fn();
  render(<form onSubmit={submit}><RangeControl value={range} onChange={change}/></form>);
  fireEvent.click(screen.getByLabelText('锁定区间宽度'));
  const low = screen.getByLabelText('频谱下限（dB）');
  low.focus();
  fireEvent.change(low, {target:{value:''}});
  fireEvent.change(low, {target:{value:'-110'}});
  expect(change).not.toHaveBeenCalled();
  fireEvent.keyDown(low, {key:'Enter'});
  expect(change).toHaveBeenCalledExactlyOnceWith({ low: -110, high: -10 });
  expect(submit).not.toHaveBeenCalled();
});

function Pane({ id, edit = false }: { id: string; edit?: boolean }) {
  const store = useLocalSettings()!;
  const current = { ...view, ...store.value.display, ...store.override('project', id).display };
  const rendered = usePreviewView(current);
  return <>
    <output data-testid={id}>{JSON.stringify(dbRange(rendered))}</output>
    <ColorScale view={rendered} onSave={display => store.patchMedia('project',id,{display})} />
    {edit && <RangeEditor view={current} onSave={display => store.patchMedia('project',id,{display})} />}
  </>;
}
function Comparison({store}: {store: LocalSettingsStore}) {
  const [global, setGlobal] = useState(false);
  return <StrictMode><LocalSettingsProvider store={store}>
    <button onClick={() => setGlobal(true)}>全局</button>
    {global && <GlobalSettings store={store} onClose={() => setGlobal(false)}/>}
    <RangePreviewScope><Pane id="first" edit={!global}/></RangePreviewScope>
    <RangePreviewScope><Pane id="second"/></RangePreviewScope>
  </LocalSettingsProvider></StrictMode>;
}
const rendered = (id: string) => JSON.parse(screen.getByTestId(id).textContent!);
function comparison() {
  let raw: string | null = null;
  const storage = { getItem: () => raw, setItem: vi.fn((_key: string, value: string) => { raw = value; }) };
  const store = new LocalSettingsStore(storage);
  store.applyGlobal({ display: dbDisplay(range), playback: { monitorGainDb: 20 } });
  store.patchMedia('project','first',{display:{gainDb:5}});
  storage.setItem.mockClear();
  render(<Comparison store={store}/>);
  return { store, storage };
}
it('previews both panes over individual overrides and restores them on Escape, including after a save', () => {
  const {store,storage} = comparison();
  const before = structuredClone(store.value);
  const original = rendered('first');
  fireEvent.click(screen.getByText('全局'));
  const input = screen.getByLabelText('全局频谱上限');
  fireEvent.change(input,{target:{value:'-35'}});
  expect(rendered('first')).toEqual({low:-120,high:-35});
  expect(rendered('second')).toEqual(rendered('first'));
  expect(store.value).toEqual(before);
  expect(storage.setItem).not.toHaveBeenCalled();
  fireEvent.keyDown(input,{key:'Escape'});
  expect(rendered('first')).toEqual(original);
  expect(rendered('second')).toEqual(range);
  fireEvent.click(screen.getByText('全局'));
  fireEvent.change(screen.getByLabelText('全局频谱上限'),{target:{value:'-10'}});
  fireEvent.click(screen.getByText('应用到全部音频'));
  fireEvent.change(screen.getByLabelText('全局频谱下限'),{target:{value:'-90'}});
  fireEvent.click(screen.getByText('关闭'));
  expect(rendered('second')).toEqual({low:-120,high:-10});
  expect(rendered('first')).toEqual(rendered('second'));
  expect(storage.setItem).toHaveBeenCalledOnce();
  expect(store.value.playback.monitorGainDb).toBe(20);
});
it('keeps a file preview in its own pane and does not write on reset or colorbar cancel', () => {
  const { storage } = comparison();
  const original = rendered('first');
  fireEvent.change(screen.getByLabelText('频谱上限'),{target:{value:'-15'}});
  expect(rendered('first')).toEqual({ low: original.low, high:-15 });
  expect(rendered('second')).toEqual(range);
  fireEvent.click(screen.getByText('还原'));
  expect(rendered('first')).toEqual(original);
  fireEvent.doubleClick(screen.getAllByLabelText('归一化幅度 dB 色阶')[0]);
  expect(rendered('first')).toEqual(range);
  fireEvent.click(screen.getByText('取消'));
  expect(rendered('first')).toEqual(original);
  expect(storage.setItem).not.toHaveBeenCalled();
});
