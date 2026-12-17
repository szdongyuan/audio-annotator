import { createContext, useCallback, useContext, useLayoutEffect, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import type { MediaView } from '../../bridge/types';
import { dbDisplay, type DbDisplay, type DbRange } from './dbRange';

type Preview = { owner: symbol; range: DbRange } | null;
const PreviewContext = createContext<{ display: DbDisplay | null; update: Dispatch<SetStateAction<Preview>> } | null>(null);

// An outer scope previews global settings across both panes. Each file and
// inspection window has its own inner scope shared by all its channels.
export function RangePreviewScope({ children, isolated = false }: { children: ReactNode; isolated?: boolean }) {
  const outer = useContext(PreviewContext);
  const [preview, update] = useState<Preview>(null);
  const inherited = isolated ? null : outer?.display;
  const display = inherited ?? (preview ? dbDisplay(preview.range) : null);
  return <PreviewContext.Provider value={{ display, update }}>{children}</PreviewContext.Provider>;
}

// Only the painted view sees a preview. No project draft, analysis or playback
// preference can pick the unconfirmed range up during an unrelated save.
export function usePreviewView(view: MediaView): MediaView {
  const display = useContext(PreviewContext)?.display;
  return display ? { ...view, ...display } : view;
}

export function useRangeDraft() {
  const update = useContext(PreviewContext)?.update;
  const [owner] = useState(() => Symbol());
  const [draft, setDraft] = useState<DbRange | null>(null);
  const discard = useCallback(() => update?.(current => current?.owner === owner ? null : current), [owner, update]);
  useLayoutEffect(() => discard, [discard]);
  function preview(range: DbRange | null) {
    setDraft(range);
    if (range) update?.({ owner, range });
    else discard();
  }
  return { draft, preview };
}
