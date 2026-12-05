import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useNativeSnapshot } from "../src/native-snapshot";
import type { Device, RelayEvent, Snapshot } from "../src/relay-types";

const { read, subscribe, listeners } = vi.hoisted(() => ({
  read: vi.fn<(name: string) => Promise<Snapshot>>(),
  subscribe: vi.fn<() => void>(),
  listeners: new Set<(event: RelayEvent) => void>(),
}));
vi.mock("../src/api", () => ({
  native: true,
  command: (name: string) => {
    expect(name).toBe("snapshot");
    return read(name);
  },
  subscribeEvent: async (name: string, listener: (event: RelayEvent) => void) => {
    expect(name).toBe("relay:event");
    subscribe();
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
  devices: [device], addresses: [], diagnostics: [], diagnosticsRevision: 0, listenerError: null,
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

beforeEach(() => { read.mockReset(); read.mockResolvedValue(initial); subscribe.mockReset(); });
afterEach(cleanup);

it("retries a failed startup read without replacing the live event subscription", async () => {
  read.mockRejectedValueOnce(new Error("读取失败"));
  const onCodexEvent = vi.fn();
  const { result } = renderHook(() => useNativeSnapshot(onCodexEvent, vi.fn()));
  await act(async () => {});
  expect(result.current.startupError).toBe("读取失败");
  expect(result.current.booting).toBe(false);
  const resolve = pendingRead();
  await act(async () => { result.current.retryStartup(); result.current.retryStartup(); });

  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(2);
  expect(result.current.booting).toBe(true);
  const event: RelayEvent = { type: "codex", device: device.id, message: { method: "turn/completed" } };
  act(() => publish(event));
  expect(onCodexEvent).toHaveBeenCalledExactlyOnceWith(event);

  await act(async () => { resolve(initial); });
  expect(result.current).toMatchObject({ snapshot: initial, booting: false, startupError: "" });
});

it("retries the event subscription when startup failed before reading the snapshot", async () => {
  subscribe.mockImplementationOnce(() => { throw new Error("订阅失败"); });
  const { result } = renderHook(() => useNativeSnapshot(vi.fn(), vi.fn()));
  await act(async () => {});
  expect(result.current.startupError).toBe("订阅失败");
  expect(read).not.toHaveBeenCalled();

  await act(async () => { result.current.retryStartup(); });
  expect(subscribe).toHaveBeenCalledTimes(2);
  expect(listeners.size).toBe(1);
  expect(result.current).toMatchObject({ snapshot: initial, booting: false, startupError: "" });
});

it("keeps the newer settings and device list when responses complete out of order", async () => {
  const { result } = renderHook(() => useNativeSnapshot(vi.fn(), vi.fn()));
  await act(async () => {});
  const resolveOlder = pendingRead();
  const resolveNewer = pendingRead();
  const older = result.current.refresh();
  const newer = result.current.refresh();
  const updated: Snapshot = { ...initial, devices: [], settings: { ...initial.settings, theme: "dark" } };
  await act(async () => { resolveNewer(updated); await newer; });
  const diagnostic = { diagnostics: ["连接已恢复"], diagnosticsRevision: 1 };
  act(() => publish({ type: "diagnostic", message: "连接已恢复", ...diagnostic }));
  await act(async () => { resolveOlder(initial); await older; });
  const current = { ...updated, ...diagnostic };
  expect(result.current.snapshot).toEqual(current);
  expect(await older).toEqual(current);
});

it("preserves diagnostics received before the startup snapshot", async () => {
  const resolve = pendingRead();
  const onError = vi.fn();
  const { result } = renderHook(() => useNativeSnapshot(vi.fn(), onError));
  await act(async () => {});
  const diagnostic = { diagnostics: ["连接中断"], diagnosticsRevision: 1 };
  act(() => publish({ type: "diagnostic", message: "连接中断", device: device.id, ...diagnostic }));
  await act(async () => { resolve(initial); });

  expect(result.current.snapshot).toMatchObject(diagnostic);
  expect(onError).toHaveBeenCalledExactlyOnceWith({ device: device.id, message: "连接中断" });
});

it("projects each native diagnostic revision once while preserving repeated messages", async () => {
  const { result } = renderHook(() => useNativeSnapshot(vi.fn(), vi.fn()));
  await act(async () => {});
  const resolve = pendingRead(), reading = result.current.refresh();
  const first = { diagnostics: ["连接中断"], diagnosticsRevision: 1 };
  const latest = { diagnostics: ["连接中断", "连接中断"], diagnosticsRevision: 2 };
  act(() => publish({ type: "diagnostic", message: "连接中断", ...latest }));
  await act(async () => { resolve({ ...initial, ...first }); await reading; });
  expect(result.current.snapshot).toMatchObject(latest);
  act(() => publish({ type: "diagnostic", message: "连接中断", ...first }));
  expect(result.current.snapshot).toMatchObject(latest);
});

it("accepts newer diagnostics from a response with older settings", async () => {
  const { result } = renderHook(() => useNativeSnapshot(vi.fn(), vi.fn()));
  await act(async () => {});
  const resolveOlder = pendingRead(), resolveNewer = pendingRead();
  const older = result.current.refresh(), newer = result.current.refresh();
  const settings = { ...initial.settings, theme: "dark" as const };
  await act(async () => { resolveNewer({ ...initial, settings }); await newer; });
  const diagnostics = { diagnostics: ["后台连接中断"], diagnosticsRevision: 1 };
  await act(async () => { resolveOlder({ ...initial, ...diagnostics }); await older; });

  expect(result.current.snapshot).toEqual({ ...initial, settings, ...diagnostics });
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
