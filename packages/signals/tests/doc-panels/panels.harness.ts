import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack
} from "../../src/index.js";
import type { Accessor } from "../../src/index.js";
import {
  environment,
  type DocChannels,
  type RemoteCursor,
  type SavedEvent,
  type Theme,
  type Unsubscribe,
  type ViewportSize
} from "./channels.harness.js";

export interface PanelApi {
  viewport: Accessor<ViewportSize | null>;
  theme: Accessor<Theme | null>;
  lastSaved: Accessor<SavedEvent | null>;
  remoteCursor: Accessor<RemoteCursor | null>;
}

interface PanelState extends PanelApi {
  setViewport: (value: ViewportSize | null) => void;
  setTheme: (value: Theme | null) => void;
  setLastSaved: (value: SavedEvent | null) => void;
  setRemoteCursor: (value: RemoteCursor | null) => void;
}

export interface PanelOptions {
  channels: DocChannels;
  docId: Accessor<string>;
  initialViewport?: ViewportSize;
  initialTheme?: Theme;
}

/** Binds one stream and owns its single teardown; no-op during the SSR pass. */
function subscribeOnce(subscribe: () => Unsubscribe): void {
  if (environment.isServer) return;
  const unsubscribe = subscribe();
  let active = true;
  onCleanup(() => {
    if (!active) return;
    active = false;
    unsubscribe();
  });
}

/** Doc-scoped streams; the effect's returned cleanup rebinds on every id change. */
function bindDocStreams(options: PanelOptions, state: PanelState): void {
  const { channels, docId } = options;
  createEffect(
    () => docId(),
    current => {
      if (environment.isServer) return;
      const unsubscribeSave = channels.autosave.subscribe(current, event =>
        state.setLastSaved(event)
      );
      const unsubscribeCursors = channels.cursors.subscribe(current, cursor =>
        state.setRemoteCursor(cursor)
      );
      return () => {
        unsubscribeSave();
        unsubscribeCursors();
      };
    }
  );
}

function createPanelState(options: PanelOptions): PanelState {
  const [viewport, setViewport] = createSignal<ViewportSize | null>(
    options.initialViewport ?? null
  );
  const [theme, setTheme] = createSignal<Theme | null>(options.initialTheme ?? null);
  const [lastSaved, setLastSaved] = createSignal<SavedEvent | null>(null);
  const [remoteCursor, setRemoteCursor] = createSignal<RemoteCursor | null>(null);
  return {
    viewport,
    theme,
    lastSaved,
    remoteCursor,
    setLastSaved,
    setViewport,
    setTheme,
    setRemoteCursor
  };
}

/** Toolbar: setup-and-teardown in one `onSettled`, which is a server no-op. */
export function Toolbar(options: PanelOptions): PanelApi {
  const api = createPanelState(options);
  const { channels } = options;
  onSettled(() => {
    if (environment.isServer) return;
    const unsubscribeViewport = channels.viewport.subscribe(size => api.setViewport(size));
    const unsubscribeTheme = channels.theme.subscribe(next => api.setTheme(next));
    return () => {
      unsubscribeViewport();
      unsubscribeTheme();
    };
  });
  bindDocStreams(options, api);
  return api;
}

/** Properties panel: body-registered global streams, doc streams via effect. */
export function PropertiesPanel(options: PanelOptions): PanelApi {
  const api = createPanelState(options);
  const { channels } = options;
  subscribeOnce(() => channels.viewport.subscribe(size => api.setViewport(size)));
  subscribeOnce(() => channels.theme.subscribe(next => api.setTheme(next)));
  bindDocStreams(options, api);
  return api;
}

/** Floating overlay: a memo pins the committed doc id before the effect follows it. */
export function SaveOverlay(options: PanelOptions): PanelApi {
  const api = createPanelState(options);
  const { channels } = options;
  const currentDoc = createMemo(() => options.docId());
  subscribeOnce(() => channels.viewport.subscribe(size => api.setViewport(size)));
  subscribeOnce(() => channels.theme.subscribe(next => api.setTheme(next)));
  createEffect(
    () => currentDoc(),
    doc => {
      if (environment.isServer) return;
      const unsubscribeSave = channels.autosave.subscribe(doc, event => api.setLastSaved(event));
      const unsubscribeCursors = channels.cursors.subscribe(doc, cursor =>
        api.setRemoteCursor(cursor)
      );
      return () => {
        unsubscribeSave();
        unsubscribeCursors();
      };
    }
  );
  return api;
}

/** Status bar: each stream has exactly one teardown via `subscribeOnce`. */
export function StatusBar(options: PanelOptions): PanelApi {
  const api = createPanelState(options);
  const { channels } = options;
  subscribeOnce(() => channels.viewport.subscribe(size => api.setViewport(size)));
  subscribeOnce(() => channels.theme.subscribe(next => api.setTheme(next)));
  bindDocStreams(options, api);
  return api;
}

export const panels = {
  Toolbar,
  PropertiesPanel,
  SaveOverlay,
  StatusBar
};

export type PanelName = keyof typeof panels;

/** Untracked read of an accessor's current value. */
export function snapshot<T>(accessor: Accessor<T>): T {
  return untrack(accessor);
}
