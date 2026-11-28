import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useNativeSnapshot } from "../src/native-snapshot";
import type { Device, RelayEvent, Snapshot } from "../src/relay-types";

const { read, listeners } = vi.hoisted(() => ({ read: vi.fn<(name: string) => Promise<Snapshot>>(), listeners: new Set<(event: RelayEvent) => void>() }));
vi.mock("../src/api", () => ({
  native: true,
  command: (name: string) => {
    expect(name).toBe("snapshot");
    return read(name);
  },
  subscribeEvent: async (name: string, listener: (event: RelayEvent) => void) => {
    expect(name).toBe("relay:event");
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
}));

const device: Device = {
  id: "peer", peer: null, mode: "lan", endpoint: "ws://127.0.0.1:47321", state: "waiting",
  approved: false, peerApproved: false, peerSharing: false, error: null,
};
const initial: Snapshot = {
  settings: { identity: { id: "local", name: "本机", platform: "windows" }, codexPath: "", relayUrl: "", listenPort: 47321, sharing: false, theme: "system", devices: [] },
  devices: [device], addresses: [], diagnostics: [], listenerError: null,
  capabilities: { localExecution: true, hostSharing: true, backgroundConnection: false },
};

function publish(event: RelayEvent) {
  for (const listener of listeners) listener(event);
}
function pendingRead() {
  let resolve!: (value: Snapshot) => void;
  read.mockReturnValueOnce(new Promise<Snapshot>(done => { resolve = done; }));
  return resolve;
}

beforeEach(() => { read.mockReset(); read.mockResolvedValue(initial); });
afterEach(cleanup);

it("keeps the newer settings and device list when responses complete out of order", async () => {
  const { result } = renderHook(() => useNativeSnapshot(vi.fn(), vi.fn()));
  await act(async () => {});
  const resolveOlder = pendingRead();
  const resolveNewer = pendingRead();
  const older = result.current.refresh();
  const newer = result.current.refresh();
  const updated: Snapshot = { ...initial, devices: [], settings: { ...initial.settings, theme: "dark" } };
  await act(async () => { resolveNewer(updated); await newer; });
  act(() => publish({ type: "diagnostic", message: "连接已恢复" }));
  await act(async () => { resolveOlder(initial); await older; });
  const current = { ...updated, diagnostics: ["连接已恢复"] };
  expect(result.current.snapshot).toEqual(current);
  expect(await older).toEqual(current);
});

it("keeps a removed device out when a preceding snapshot arrives late", async () => {
  const { result } = renderHook(() => useNativeSnapshot(vi.fn(), vi.fn()));
  await act(async () => {});
  const resolve = pendingRead();
  const reading = result.current.refresh();
  act(() => publish({ type: "deviceRemoved", id: device.id }));
  expect(result.current.snapshot?.devices).toEqual([]);
  await act(async () => { resolve(initial); await reading; });
  expect(result.current.snapshot?.devices).toEqual([]);
  act(() => publish({ type: "device", device }));
  expect(result.current.snapshot?.devices).toEqual([device]);
});

it("merges device changes during a read and keeps forwarding Codex events", async () => {
  const onCodexEvent = vi.fn();
  const { result, unmount } = renderHook(() => useNativeSnapshot(onCodexEvent, vi.fn()));
  await act(async () => {});
  const resolve = pendingRead();
  const reading = result.current.refresh();
  const connected = { ...device, state: "connected", peerSharing: true };
  const codex: RelayEvent = { type: "codex", device: device.id, message: { method: "turn/completed" } };
  await act(async () => {
    publish({ type: "device", device: connected });
    publish(codex);
    resolve(initial);
    await reading;
  });
  expect(result.current.snapshot?.devices).toEqual([connected]);
  expect(onCodexEvent).toHaveBeenCalledExactlyOnceWith(codex);
  unmount();
  expect(listeners.size).toBe(0);
});
