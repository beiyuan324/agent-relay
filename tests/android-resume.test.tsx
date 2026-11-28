import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../src/App";
import { EMPTY_PROJECT_CATALOG } from "../src/projects";
import type { Json, Snapshot } from "../src/relay-types";

const { ipc, mobileAction, subscribe } = vi.hoisted(() => ({ ipc: vi.fn(), mobileAction: vi.fn(), subscribe: vi.fn() }));
vi.mock("../src/api", () => ({
  android: true, desktop: false, native: true, command: ipc, mobileAction, subscribeEvent: subscribe, copyText: vi.fn(),
  call: async (_device: string, method: string, params: Json) => {
    if (method === "thread/resume") return { thread: { id: params.threadId, name: params.threadId === "first" ? "甲通知会话" : "乙通知会话" } };
    if (method === "relay/projects") return EMPTY_PROJECT_CATALOG;
    if (method === "relay/pending") return { requests: approvals };
    return { data: [], requests: [] };
  },
}));

const snapshot: Snapshot = {
  settings: { identity: { id: "phone", name: "手机", platform: "android" }, codexPath: "", relayUrl: "", listenPort: 47321, sharing: false, theme: "system", devices: [] },
  devices: [{ id: "peer", peer: { id: "pc", name: "电脑", platform: "windows" }, mode: "lan", endpoint: "", state: "connected", approved: true, peerApproved: true, peerSharing: true, error: null }],
  addresses: [], diagnostics: [], diagnosticsRevision: 0, listenerError: null,
  capabilities: { localExecution: false, hostSharing: false, backgroundConnection: true },
};
const first = { device: "peer", threadId: "first" };
const second = { device: "peer", threadId: "second" };
let signalResume: () => void;
let approvals: Json[];
const snapshotReads = () => ipc.mock.calls.filter(([method]) => method === "snapshot").length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  approvals = [];
  subscribe.mockReset().mockImplementation(async (name: string, callback: () => void) => {
    if (name === "relay:resume") signalResume = callback;
    return () => {};
  });
  ipc.mockReset().mockImplementation(async (method: string) => {
    if (method === "snapshot") return snapshot;
    if (method === "update_status") return { revision: 0, phase: "development", currentVersion: "test" };
    return { revision: 0, queues: {}, drafts: {}, created: {}, draftThreads: {} };
  });
  mobileAction.mockReset().mockResolvedValue({});
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("handles a cold launch target once when a foreground signal arrives during the first read", async () => {
  let finish!: (target: Json) => void;
  const reply = new Promise<Json>(resolve => { finish = resolve; });
  mobileAction.mockImplementation((action: string) => action === "launchTarget" && mobileAction.mock.calls.filter(([name]) => name === action).length === 1 ? reply : Promise.resolve({}));
  render(<App />);
  await act(async () => {});
  expect(snapshotReads()).toBe(1);
  await act(async () => { signalResume(); });
  await act(async () => { finish(first); });

  expect(snapshotReads()).toBe(2);
  expect(screen.getByText("甲通知会话")).toBeTruthy();
});

it("opens the newest notification when an earlier one is still refreshing the snapshot", async () => {
  render(<App />);
  await act(async () => {});
  let finish!: (result: Snapshot) => void;
  const delayed = new Promise<Snapshot>(resolve => { finish = resolve; });
  const original = ipc.getMockImplementation()!;
  ipc.mockImplementation((...args) => args[0] === "snapshot" && snapshotReads() === 2 ? delayed : original(...args));
  let launchTarget: Json = first;
  mobileAction.mockImplementation(async (action: string) => {
    if (action !== "launchTarget") return {};
    const target = launchTarget;
    launchTarget = {};
    return target;
  });
  await act(async () => { signalResume(); });
  expect(snapshotReads()).toBe(2);
  launchTarget = second;
  await act(async () => { signalResume(); });
  await act(async () => { finish(snapshot); });

  expect(screen.getByText("乙通知会话")).toBeTruthy();
  expect(screen.queryByText("甲通知会话")).toBeNull();
});

it.each([false, true])("scopes the approval dialog to the notification's thread (open new approval: %s)", async openNewApproval => {
  approvals = [first, second].map(target => ({
    id: target.threadId,
    method: "item/commandExecution/requestApproval",
    params: { threadId: target.threadId, command: target.threadId },
  }));
  mobileAction.mockImplementation(async (action: string) => action === "launchTarget" ? { ...first, requestId: "first" } : {});
  render(<App />);
  await act(async () => {});
  const dialog = () => screen.queryByRole("dialog", { name: "待处理审批" });
  expect(dialog()).not.toBeNull();
  expect(within(dialog()!).getByText("first", { exact: true })).toBeTruthy();

  mobileAction.mockImplementation(async (action: string) => action === "launchTarget" ? { ...second, ...(openNewApproval ? { requestId: "second" } : {}) } : {});
  await act(async () => { signalResume(); });
  expect(screen.getByText("乙通知会话")).toBeTruthy();
  if (openNewApproval) expect(within(dialog()!).getByText("second", { exact: true })).toBeTruthy();
  else expect(dialog()).toBeNull();
});

it("loads a newer invitation into the open pairing dialog", async () => {
  const cold = { uri: "relay://connect?qa=cold" };
  const foreground = { uri: "relay://connect?qa=foreground" };
  mobileAction.mockImplementation(async (action: string) => action === "launchTarget" ? cold : {});
  render(<App />);
  await act(async () => {});
  const invitation = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "另一台电脑的配对链接" });
  expect(invitation().value).toBe(cold.uri);

  mobileAction.mockImplementation(async (action: string) => action === "launchTarget" ? foreground : {});
  await act(async () => { signalResume(); });
  expect(invitation().value).toBe(foreground.uri);

  fireEvent.click(within(screen.getByRole("dialog", { name: "添加设备" })).getByRole("button", { name: "关闭" }));
  fireEvent.click(within(screen.getByRole("complementary", { name: "设备与设置" })).getByRole("button", { name: "添加设备" }));
  expect(invitation().value).toBe("");
  expect(ipc.mock.calls.some(([method]) => method === "join_invitation")).toBe(false);
});

it("refreshes on foreground return even without a launch target", async () => {
  render(<App />);
  await act(async () => {});
  expect(snapshotReads()).toBe(1);
  await act(async () => { signalResume(); });
  expect(snapshotReads()).toBe(2);
});
