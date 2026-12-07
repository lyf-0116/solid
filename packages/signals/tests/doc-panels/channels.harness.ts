/**
 * Test doubles for the doc workbench's four external sources.
 *
 * Each source owns a listener registry and exposes its live subscription
 * counts so the panel tests can assert what is still subscribed after
 * repeated open/close cycles and document switches.
 */

export type Unsubscribe = () => void;

export interface ViewportSize {
  width: number;
  height: number;
}

export interface RemoteCursor {
  docId: string;
  peer: string;
  position: number;
}

export interface SavedEvent {
  docId: string;
  savedAt: number;
}

export type Theme = "light" | "dark";

export interface DocChannels {
  /** Window size push: one global stream every open panel subscribes to. */
  viewport: {
    listenerCount(): number;
    isClosed(): boolean;
    close(): void;
    emit(size: ViewportSize): void;
    subscribe(listener: (size: ViewportSize) => void): Unsubscribe;
  };
  /** Theme push: one global stream. */
  theme: {
    listenerCount(): number;
    isClosed(): boolean;
    close(): void;
    emit(theme: Theme): void;
    subscribe(listener: (theme: Theme) => void): Unsubscribe;
  };
  /**
   * Autosave channel, one stream per document id. A panel tracking document
   * `a` must never receive saves for document `b`.
   */
  autosave: {
    listenerCount(docId: string): number;
    emit(event: SavedEvent): void;
    subscribe(docId: string, listener: (event: SavedEvent) => void): Unsubscribe;
  };
  /** Remote peer cursors, one stream per document id. */
  cursors: {
    listenerCount(docId: string): number;
    emit(cursor: RemoteCursor): void;
    subscribe(docId: string, listener: (cursor: RemoteCursor) => void): Unsubscribe;
  };
  /** Every unsubscribe that has ever run, in order. */
  unsubscribeLog(): string[];
  /** Raw unsubscribe invocations, including repeated calls on one subscription. */
  teardownCallCount(): number;
  /** Drop recorded unsubscribes between tests. */
  reset(): void;
}

interface NamedListener<T> {
  id: number;
  listener: (payload: T) => void;
}

function createStream<T>(
  name: string,
  log: string[],
  teardownCalls: { count: number }
): {
  listenerCount(): number;
  isClosed(): boolean;
  close(): void;
  emit(payload: T): void;
  subscribe(listener: (payload: T) => void): Unsubscribe;
} {
  let listeners: NamedListener<T>[] = [];
  let nextId = 1;
  let closed = false;
  return {
    listenerCount: () => listeners.length,
    isClosed: () => closed,
    close: () => {
      closed = true;
      listeners = [];
    },
    emit(payload) {
      if (closed) return;
      for (const entry of [...listeners]) entry.listener(payload);
    },
    subscribe(listener) {
      if (closed) {
        // A dead shared channel: new requests register into a void.
        return () => {};
      }
      const id = nextId++;
      listeners.push({ id, listener });
      let active = true;
      return () => {
        teardownCalls.count++;
        if (!active) return;
        active = false;
        log.push(`${name}#${id}`);
        listeners = listeners.filter(entry => entry.id !== id);
      };
    }
  };
}

function createDocStream<T extends { docId: string }>(
  name: string,
  log: string[],
  teardownCalls: { count: number }
): {
  listenerCount(docId: string): number;
  emit(payload: T): void;
  subscribe(docId: string, listener: (payload: T) => void): Unsubscribe;
} {
  const perDoc = new Map<string, ReturnType<typeof createStream<T>>>();
  const streamFor = (docId: string) => {
    let stream = perDoc.get(docId);
    if (!stream) {
      stream = createStream<T>(`${name}:${docId}`, log, teardownCalls);
      perDoc.set(docId, stream);
    }
    return stream;
  };
  return {
    listenerCount: docId => streamFor(docId).listenerCount(),
    emit(payload) {
      streamFor(payload.docId).emit(payload);
    },
    subscribe(docId, listener) {
      const unsubscribe = streamFor(docId).subscribe(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        unsubscribe();
      };
    }
  };
}

export function createDocChannels(): DocChannels {
  const log: string[] = [];
  const teardownCalls = { count: 0 };
  return {
    viewport: createStream<ViewportSize>("viewport", log, teardownCalls),
    theme: createStream<Theme>("theme", log, teardownCalls),
    autosave: createDocStream<SavedEvent>("autosave", log, teardownCalls),
    cursors: createDocStream<RemoteCursor>("cursors", log, teardownCalls),
    unsubscribeLog: () => [...log],
    teardownCallCount: () => teardownCalls.count,
    reset() {
      log.length = 0;
      teardownCalls.count = 0;
    }
  };
}

/**
 * SSR stand-in. The real render flips this via build-time constants; tests
 * flip it directly to reproduce the server pass creating and disposing a
 * component before any client state exists.
 */
export const environment = {
  isServer: false
};
