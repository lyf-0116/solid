import { describe, expect, it } from "vitest";
import {
  createEffect,
  createRoot,
  createSignal,
  flush,
  onCleanup,
  onSettled
} from "../../src/index.js";
import { createDocChannels, type DocChannels } from "./channels.harness.js";

async function settle(): Promise<void> {
  flush();
  await Promise.resolve();
  flush();
}

/**
 * Regression witnesses for the four historical subscription bugs. Each
 * witness is deliberately written in the broken style that shipped before
 * the fix; the assertions pin the exact symptom so a reintroduction fails
 * here rather than in a flaky panel interaction.
 */

// Bug 1 — properties panel: the effect rebinds on every toggle/rerun but its
// teardown is parked in a shared slot (and on the component owner) instead of
// being returned from the effect. Earlier subscriptions lose their
// unsubscriber, so each reopen leaves another live listener and one resize
// reaches the panel multiple times.
function brokenReopenPanel(channels: DocChannels): { setToggle: (value: number) => void } {
  const [toggle, setToggle] = createSignal(0);
  let unsubscribe: (() => void) | undefined;
  createRoot(() => {
    onCleanup(() => unsubscribe?.());
    createEffect(
      () => toggle(),
      () => {
        unsubscribe = channels.viewport.subscribe(() => {});
      }
    );
  });
  return { setToggle };
}

// Bug 2 — floating overlay: the document id is read once from an untracked
// setup hook. The subscription is bound to whatever document was open at
// mount and never moves when the active document changes.
function brokenStaleDocumentPanel(
  channels: DocChannels,
  docId: () => string
): { received: () => unknown } {
  const [lastSaved, setLastSaved] = createSignal<unknown>(null);
  createRoot(() => {
    onSettled(() => {
      const mountedDoc = docId();
      const unsubscribe = channels.autosave.subscribe(mountedDoc, event => setLastSaved(event));
      return unsubscribe;
    });
  });
  return { received: lastSaved };
}

// Bug 3 — status bar: the same teardown is registered twice, once through
// the component body's onCleanup and again through the setup hook's return.
// Removing either site leaks; keeping both runs the one teardown twice.
function brokenDoubleCleanupPanel(channels: DocChannels): {
  dispose: () => void;
  cleanupCount: () => number;
} {
  let cleanups = 0;
  let disposePanel!: () => void;
  createRoot(dispose => {
    disposePanel = dispose;
    let unsubscribe!: () => void;
    const teardown = () => {
      cleanups++;
      unsubscribe();
    };
    onCleanup(teardown);
    onSettled(() => {
      unsubscribe = channels.viewport.subscribe(() => {});
      return teardown;
    });
  });
  return { dispose: disposePanel, cleanupCount: () => cleanups };
}

// Bug 4 — server pass: the pre-fix panel bound its subscriptions
// unconditionally. On the server the request's owner is disposed when the
// response finishes; the teardown unsubscribes the shared channel and its
// last listener going away closes it, so the next request gets no data.
function brokenServerPanel(channels: DocChannels): () => void {
  let disposePanel!: () => void;
  createRoot(dispose => {
    disposePanel = dispose;
    // The missing guard: the bind runs in every environment.
    const unsubscribe = channels.viewport.subscribe(() => {});
    onCleanup(() => unsubscribe());
  });
  return disposePanel;
}

describe("panel regression witnesses — the old bugs stay fixed", () => {
  it("the reopen bug accumulates one live listener per rerun", async () => {
    const channels = createDocChannels();
    const panel = brokenReopenPanel(channels);
    await settle();
    expect(channels.viewport.listenerCount()).toBe(1);

    panel.setToggle(1);
    await settle();
    panel.setToggle(2);
    await settle();

    // Two reruns rebound without releasing the prior subscriptions.
    expect(channels.viewport.listenerCount()).toBe(3);
  });

  it("the stale-document bug keeps listening to the document open at mount", async () => {
    const channels = createDocChannels();
    const [docId, setDocId] = createSignal("doc-a");
    const panel = brokenStaleDocumentPanel(channels, docId);
    await settle();

    setDocId("doc-b");
    await settle();
    channels.autosave.emit({ docId: "doc-a", savedAt: 1 });
    flush();

    expect(panel.received()).toEqual({ docId: "doc-a", savedAt: 1 });
    expect(channels.autosave.listenerCount("doc-a")).toBe(1);
    expect(channels.autosave.listenerCount("doc-b")).toBe(0);
  });

  it("the double-cleanup bug runs the single teardown twice on close", async () => {
    const channels = createDocChannels();
    const panel = brokenDoubleCleanupPanel(channels);
    await settle();
    expect(channels.viewport.listenerCount()).toBe(1);

    panel.dispose();

    expect(panel.cleanupCount()).toBe(2);
    // The channel unsubscribe is idempotent, so the log records one
    // effective removal, but the raw teardown was invoked twice.
    expect(channels.teardownCallCount()).toBe(2);
    expect(channels.unsubscribeLog()).toEqual(["viewport#1"]);
  });

  it("the server bug unsubscribes the shared channel at the first request's disposal", async () => {
    const channels = createDocChannels();
    const endFirstRequest = brokenServerPanel(channels);
    await settle();
    expect(channels.viewport.listenerCount()).toBe(1);

    // The response finishes and the SSR owner disposes.
    endFirstRequest();
    expect(channels.viewport.listenerCount()).toBe(0);
    expect(channels.unsubscribeLog()).toEqual(["viewport#1"]);
    channels.viewport.close();
    expect(channels.viewport.isClosed()).toBe(true);

    // A second request reusing the shared registry binds into a dead stream:
    // subscribing succeeds but emits never arrive.
    const endSecondRequest = brokenServerPanel(channels);
    await settle();
    expect(channels.viewport.listenerCount()).toBe(0);
    let delivered = false;
    channels.viewport.subscribe(() => {
      delivered = true;
    });
    channels.viewport.emit({ width: 1, height: 1 });
    expect(delivered).toBe(false);
    endSecondRequest();
  });
});
