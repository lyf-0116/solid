import { afterEach, describe, expect, it } from "vitest";
import { createRoot, createSignal, flush } from "../../src/index.js";
import {
  createDocChannels,
  environment,
  type DocChannels,
  type RemoteCursor,
  type SavedEvent,
  type ViewportSize
} from "./channels.harness.js";
import {
  panels,
  type PanelApi,
  type PanelName,
  type PanelOptions,
  snapshot
} from "./panels.harness.js";

async function settle(): Promise<void> {
  flush();
  await Promise.resolve();
  flush();
}

interface Harness {
  channels: DocChannels;
  setDocId: (docId: string) => void;
  open: (name: PanelName) => PanelApi;
  close: (name: PanelName) => void;
}

function createHarness(): Harness {
  const channels = createDocChannels();
  const [docId, setDocId] = createSignal("doc-a");
  const disposers = new Map<PanelName, () => void>();
  const options: PanelOptions = { channels, docId };
  return {
    channels,
    setDocId,
    open(name) {
      let api!: PanelApi;
      createRoot(dispose => {
        disposers.set(name, dispose);
        api = panels[name](options);
      });
      return api;
    },
    close(name) {
      disposers.get(name)?.();
      disposers.delete(name);
    }
  };
}

const allPanels: PanelName[] = ["Toolbar", "PropertiesPanel", "SaveOverlay", "StatusBar"];

afterEach(() => {
  environment.isServer = false;
});

describe("doc workbench panels — open/close subscription lifecycle", () => {
  for (const name of allPanels) {
    describe(name, () => {
      it("opens exactly four subscriptions and closes all of them once", async () => {
        const harness = createHarness();
        const api = harness.open(name);
        await settle();

        expect(harness.channels.viewport.listenerCount()).toBe(1);
        expect(harness.channels.theme.listenerCount()).toBe(1);
        expect(harness.channels.autosave.listenerCount("doc-a")).toBe(1);
        expect(harness.channels.cursors.listenerCount("doc-a")).toBe(1);

        harness.close(name);

        expect(harness.channels.viewport.listenerCount()).toBe(0);
        expect(harness.channels.theme.listenerCount()).toBe(0);
        expect(harness.channels.autosave.listenerCount("doc-a")).toBe(0);
        expect(harness.channels.cursors.listenerCount("doc-a")).toBe(0);
        expect(harness.channels.unsubscribeLog()).toHaveLength(4);
        // No double registration: one raw teardown invocation per stream,
        // even if a panel both registers and returns a cleanup.
        expect(harness.channels.teardownCallCount()).toBe(4);
        expect(api).toBeTruthy();
      });

      it("leaves no subscription behind after three open/close cycles", async () => {
        const harness = createHarness();

        for (let cycle = 0; cycle < 3; cycle++) {
          harness.open(name);
          await settle();
          expect(harness.channels.viewport.listenerCount()).toBe(1);
          harness.close(name);
          expect(harness.channels.viewport.listenerCount()).toBe(0);
          expect(harness.channels.theme.listenerCount()).toBe(0);
          expect(harness.channels.autosave.listenerCount("doc-a")).toBe(0);
          expect(harness.channels.cursors.listenerCount("doc-a")).toBe(0);
        }

        // One teardown per stream per open: 4 streams x 3 cycles.
        expect(harness.channels.unsubscribeLog()).toHaveLength(12);
        expect(harness.channels.teardownCallCount()).toBe(12);
      });

      it("delivers one viewport update per resize while open", async () => {
        const harness = createHarness();
        const api = harness.open(name);
        await settle();

        const first: ViewportSize = { width: 800, height: 600 };
        const second: ViewportSize = { width: 1024, height: 768 };
        harness.channels.viewport.emit(first);
        harness.channels.viewport.emit(second);
        flush();

        expect(snapshot(api.viewport)).toEqual(second);
        harness.channels.reset();
        harness.close(name);
        expect(harness.channels.unsubscribeLog()).toHaveLength(4);
      });
    });
  }

  it("keeps independent subscription counts when panels are open together", async () => {
    const harness = createHarness();
    const openApis = allPanels.map(name => harness.open(name));
    await settle();

    expect(harness.channels.viewport.listenerCount()).toBe(4);
    expect(harness.channels.theme.listenerCount()).toBe(4);
    expect(harness.channels.autosave.listenerCount("doc-a")).toBe(4);
    expect(harness.channels.cursors.listenerCount("doc-a")).toBe(4);

    harness.close("PropertiesPanel");
    expect(harness.channels.viewport.listenerCount()).toBe(3);
    expect(harness.channels.autosave.listenerCount("doc-a")).toBe(3);

    for (const name of ["Toolbar", "SaveOverlay", "StatusBar"] as PanelName[]) harness.close(name);
    expect(harness.channels.viewport.listenerCount()).toBe(0);
    expect(openApis).toHaveLength(4);
  });
});

describe("doc workbench panels — switching the active document", () => {
  for (const name of allPanels) {
    describe(name, () => {
      it("moves autosave and cursor subscriptions to the new document", async () => {
        const harness = createHarness();
        const api = harness.open(name);
        await settle();

        harness.setDocId("doc-b");
        await settle();

        expect(harness.channels.autosave.listenerCount("doc-a")).toBe(0);
        expect(harness.channels.cursors.listenerCount("doc-a")).toBe(0);
        expect(harness.channels.autosave.listenerCount("doc-b")).toBe(1);
        expect(harness.channels.cursors.listenerCount("doc-b")).toBe(1);
        // Global streams stay bound to the panel, not the document.
        expect(harness.channels.viewport.listenerCount()).toBe(1);
        expect(harness.channels.theme.listenerCount()).toBe(1);

        const saveA: SavedEvent = { docId: "doc-a", savedAt: 1 };
        const saveB: SavedEvent = { docId: "doc-b", savedAt: 2 };
        harness.channels.autosave.emit(saveA);
        harness.channels.autosave.emit(saveB);
        flush();
        expect(snapshot(api.lastSaved)).toEqual(saveB);

        const cursorA: RemoteCursor = { docId: "doc-a", peer: "ann", position: 7 };
        const cursorB: RemoteCursor = { docId: "doc-b", peer: "bob", position: 9 };
        harness.channels.cursors.emit(cursorA);
        harness.channels.cursors.emit(cursorB);
        flush();
        expect(snapshot(api.remoteCursor)).toEqual(cursorB);

        harness.close(name);
        expect(harness.channels.autosave.listenerCount("doc-b")).toBe(0);
        expect(harness.channels.cursors.listenerCount("doc-b")).toBe(0);
      });

      it("releases every document stream it has touched on close", async () => {
        const harness = createHarness();
        harness.open(name);
        await settle();

        harness.setDocId("doc-b");
        await settle();
        harness.setDocId("doc-c");
        await settle();
        harness.close(name);

        for (const docId of ["doc-a", "doc-b", "doc-c"]) {
          expect(harness.channels.autosave.listenerCount(docId)).toBe(0);
          expect(harness.channels.cursors.listenerCount(docId)).toBe(0);
        }
      });
    });
  }
});

describe("doc workbench panels — server render pass", () => {
  for (const name of allPanels) {
    it(`${name} never opens subscriptions on the server, so a shared channel survives request disposal`, async () => {
      environment.isServer = true;
      const channels = createDocChannels();
      const [docId] = createSignal("doc-a");

      let dispose!: () => void;
      createRoot(d => {
        dispose = d;
        panels[name]({ channels, docId });
      });
      await settle();

      expect(channels.viewport.listenerCount()).toBe(0);
      expect(channels.theme.listenerCount()).toBe(0);
      expect(channels.autosave.listenerCount("doc-a")).toBe(0);
      expect(channels.cursors.listenerCount("doc-a")).toBe(0);

      // The SSR owner is disposed at the end of the request. Nothing to tear
      // down, and the shared channel stays open for the next request.
      dispose();
      expect(channels.unsubscribeLog()).toHaveLength(0);

      environment.isServer = false;
      const api = createHarnessFor(channels, name);
      await settle();
      expect(channels.viewport.listenerCount()).toBe(1);
      expect(channels.autosave.listenerCount("doc-a")).toBe(1);
      api.close();
      expect(channels.viewport.listenerCount()).toBe(0);
    });
  }
});

function createHarnessFor(
  channels: DocChannels,
  name: PanelName
): {
  close: () => void;
} {
  const [docId] = createSignal("doc-a");
  let closePanel!: () => void;
  createRoot(dispose => {
    closePanel = dispose;
    panels[name]({ channels, docId });
  });
  return { close: closePanel };
}
