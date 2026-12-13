import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../src/App";
import { EMPTY_PROJECT_CATALOG } from "../src/projects";
import type { Json, Snapshot } from "../src/relay-types";

const { ipc, mobileAction, subscribe, copyText } = vi.hoisted(() => ({ ipc: vi.fn(), mobileAction: vi.fn(), subscribe: vi.fn(), copyText: vi.fn() }));
vi.mock("../src/api", () => ({
  android: true, desktop: false, native: true, command: ipc, mobileAction, subscribeEvent: subscribe, copyText,
  call: async (device: string, method: string, params: Json) => {
    if (method.startsWith("thread/")) return readHistory(method, params);
    if (method === "relay/projects") return EMPTY_PROJECT_CATALOG;
    if (method === "relay/pending") return readApprovals(device);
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
let readApprovals: (device: string) => Promise<{ requests: Json[] }>;
let relayEvent: (event: Json) => void;
let readHistory: (method: string, params: Json) => Promise<Json>;
const resumed = (params: Json) => ({ thread: { id: params.threadId, name: params.threadId === "first" ? "甲通知会话" : "乙通知会话" } });
const snapshotReads = () => ipc.mock.calls.filter(([method]) => method === "snapshot").length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  approvals = [];
  readHistory = async (method, params) => method === "thread/resume" ? resumed(params) : { data: [] };
  copyText.mockReset().mockResolvedValue(undefined);
  readApprovals = async () => ({ requests: approvals });
  subscribe.mockReset().mockImplementation(async (name: string, callback: (event: Json) => void) => {
    if (name === "relay:resume") signalResume = () => callback({});
    if (name === "relay:event") relayEvent = callback;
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

it("opens the exact approval when two devices return the same request and session IDs", async () => {
  const secondDevice = { ...snapshot.devices[0], id: "other", peer: { id: "pc2", name: "第二台电脑", platform: "windows" } };
  const original = ipc.getMockImplementation()!;
  ipc.mockImplementation((...args) => args[0] === "snapshot"
    ? Promise.resolve({ ...snapshot, devices: [...snapshot.devices, secondDevice] }) : original(...args));
  readApprovals = async device => ({ requests: [{ id: "same", method: "item/commandExecution/requestApproval",
    params: { threadId: "first", command: device, reason: device === "other" ? "乙审批原因" : "甲审批原因" } }] });
  render(<App />);
  await act(async () => {});
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "任务收件箱" })); });
  const inbox = within(screen.getByRole("dialog", { name: "任务收件箱" }));
  expect(inbox.getByText("甲审批原因")).toBeTruthy();
  await act(async () => { fireEvent.click(inbox.getByRole("button", { name: /乙审批原因/ })); });
  const approval = within(screen.getByRole("dialog", { name: "待处理审批" }));
  expect(approval.getByText("other", { exact: true })).toBeTruthy();
  expect(approval.queryByText("peer", { exact: true })).toBeNull();
});

it("retains offline queues and reports and retries only the failing device", async () => {
  const disconnected = { ...snapshot.devices[0], id: "offline", state: "offline", peerSharing: false,
    peer: { id: "pc2", name: "离线电脑", platform: "windows" } };
  const original = ipc.getMockImplementation()!;
  ipc.mockImplementation((...args) => {
    if (args[0] === "snapshot") return Promise.resolve({ ...snapshot, devices: [...snapshot.devices, disconnected] });
    if (args[0] === "workbench_snapshot") return Promise.resolve({ revision: 1, drafts: {}, draftThreads: {}, created: {}, queues: {
      offlineQueue: { device: "offline", threadId: "saved", thread: { id: "saved" },
        paused: "请确认发送结果", items: [{ id: "failed", status: "failed", error: "连接中断" }] },
    } });
    return original(...args);
  });
  const read = vi.fn().mockRejectedValue(new Error("远程读取失败"));
  readApprovals = read;
  render(<App />);
  await act(async () => {});
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "任务收件箱" })); });
  const inbox = within(screen.getByRole("dialog", { name: "任务收件箱" }));
  expect(inbox.getByText("离线电脑")).toBeTruthy();
  expect(inbox.getByRole<HTMLButtonElement>("button", { name: /1 条消息发送未确认.*队列已暂停/ }).disabled).toBe(true);
  expect(inbox.getByText(/远程读取失败/)).toBeTruthy();
  read.mockClear().mockResolvedValue({ requests: [] });
  await act(async () => { fireEvent.click(inbox.getByRole("button", { name: "重试此设备" })); });
  expect(read).toHaveBeenCalledExactlyOnceWith("peer");
  expect(inbox.queryByText(/远程读取失败/)).toBeNull();
});

it("focuses the original online queue without retrying its messages", async () => {
  const original = ipc.getMockImplementation()!;
  ipc.mockImplementation((...args) => args[0] === "workbench_snapshot"
    ? Promise.resolve({ revision: 1, drafts: {}, draftThreads: {}, created: {}, queues: {
      '["peer","first"]': { device: "peer", threadId: "first", thread: { id: "first" },
        paused: "先核对会话", items: [{ id: "queued", draft: { text: "等待发送的消息" }, status: "failed" }] },
    } }) : original(...args));
  render(<App />);
  await act(async () => {});
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "任务收件箱" })); });
  const inbox = within(screen.getByRole("dialog", { name: "任务收件箱" }));
  await act(async () => { fireEvent.click(inbox.getByRole("button", { name: /先核对会话/ })); });
  const queue = screen.getByRole("region", { name: "待发消息" });
  expect(within(queue).getByText("等待发送的消息")).toBeTruthy();
  expect(document.activeElement).toBe(queue);
  expect(ipc.mock.calls.some(([method]) => method === "queue_resume")).toBe(false);
});

it("discards a pending read when device sharing is suspended", async () => {
  let finish!: (result: { requests: Json[] }) => void;
  readApprovals = () => new Promise(resolve => { finish = resolve; });
  render(<App />);
  await act(async () => {});
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "任务收件箱" })); });
  await act(async () => {
    relayEvent({ type: "device", device: { ...snapshot.devices[0], peerSharing: false } });
    finish({ requests: [{ id: "stale", method: "item/commandExecution/requestApproval", params: { reason: "旧审批" } }] });
  });
  const inbox = within(screen.getByRole("dialog", { name: "任务收件箱" }));
  expect(inbox.queryByText("旧审批")).toBeNull();
  expect(inbox.getByText("当前没有可访问的执行设备。")).toBeTruthy();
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

it("opens a completed turn from a cold notification and exports only its recorded evidence", async () => {
  const previous = { id: "previous", status: "completed", items: [{ id: "old", type: "agentMessage", text: "其他回合的答复" }] };
  const target = { id: "wanted", status: "failed", durationMs: 2200, items: [
    { id: "partial", type: "agentMessage", phase: "partial_answer", text: "运行中的答复" },
    { id: "command", type: "commandExecution", command: "npm test", status: "failed", exitCode: 3, aggregatedOutput: "原始测试输出" },
    { id: "command2", type: "commandExecution", command: "git status" },
    { id: "files", type: "fileChange", changes: [{ path: "src/relay.ts", diff: "原始差异" }] },
    { id: "final", type: "agentMessage", phase: "final_answer", text: "最终验收结论" },
  ] };
  readHistory = async (method, params) => {
    if (method === "thread/resume") return { ...resumed(params), relayCapabilities: { turnHistory: false } };
    if (method === "thread/read") return { thread: { ...resumed(params).thread, turns: [previous, target] } };
    throw new Error("unexpected read " + method);
  };
  mobileAction.mockImplementation(async (action: string) => action === "launchTarget" ? { ...first, turnId: target.id } : {});
  render(<App />);
  await act(async () => {});
  const card = within(screen.getByRole("dialog", { name: "回合交付卡" }));
  expect(card.getByText("失败", { exact: true })).toBeTruthy();
  expect(card.getByText("2s")).toBeTruthy();
  expect(card.getByText("最终验收结论")).toBeTruthy();
  expect(card.queryByText("运行中的答复")).toBeNull();
  expect(card.queryByText("其他回合的答复")).toBeNull();
  expect(card.getAllByText("退出码 3").length).toBeGreaterThan(0);
  expect(card.getByText("结果未记录")).toBeTruthy();
  await act(async () => { fireEvent.click(card.getByRole("button", { name: "复制为 Markdown" })); });
  const markdown = copyText.mock.calls[0][0];
  expect(markdown).toContain("src/relay.ts");
  expect(markdown).toContain("退出码 3");
  expect(markdown.indexOf("npm test")).toBeLessThan(markdown.indexOf("git status"));
  expect(markdown).not.toMatch(/原始测试输出|原始差异|其他回合的答复/);
});

it("loads summary evidence in pages and reads deferred command output on demand", async () => {
  const target = { id: "wanted", status: "interrupted", itemsView: "summary", items: [] };
  const command = { id: "command", type: "commandExecution", command: "npm test", status: "interrupted" };
  readHistory = vi.fn(async (method, params) => {
    if (method === "thread/resume") return { thread: { ...resumed(params).thread, historyMode: "paginated" },
      relayCapabilities: { itemHistory: true, deferredItemOutput: true } };
    if (method === "thread/turns/list") return { data: [target] };
    if (method === "thread/items/list") return params.cursor
      ? { data: [{ turnId: target.id, item: { id: "files", type: "fileChange", changes: [{ path: "src/relay.ts", diff: "原始差异" }] } }] }
      : { data: [{ turnId: target.id, item: command, outputDeferred: true }], nextCursor: "items-2" };
    if (method === "thread/items/read") return { data: [{ turnId: target.id, item: { ...command, aggregatedOutput: "按需读取的输出" } }] };
    throw new Error("unexpected read " + method);
  });
  mobileAction.mockImplementation(async (action: string) => action === "launchTarget" ? { ...first, turnId: target.id } : {});
  render(<App />);
  await act(async () => {});
  const card = within(screen.getByRole("dialog", { name: "回合交付卡" }));
  expect(card.queryByText("未记录最终答复。")).toBeNull();
  await act(async () => { fireEvent.click(card.getByRole("button", { name: "复制为 Markdown" })); });
  expect(copyText.mock.calls[0][0]).toContain("条目未加载完整");
  await act(async () => { fireEvent.click(card.getByRole("button", { name: "继续读取条目" })); });
  expect(readHistory).not.toHaveBeenCalledWith("thread/items/read", expect.anything());
  await act(async () => { fireEvent.click(card.getByRole("button", { name: "读取完整输出" })); });
  expect(card.getByText("按需读取的输出")).toBeTruthy();
  await act(async () => { fireEvent.click(card.getByRole("button", { name: "继续读取条目" })); });
  expect(card.queryByText("条目未加载完整")).toBeNull();
  expect(card.getByText("未记录最终答复。")).toBeTruthy();
  expect(card.getAllByText("src/relay.ts").length).toBeGreaterThan(0);
  expect(card.getByText("按需读取的输出")).toBeTruthy();
  await act(async () => { relayEvent({ type: "device", device: { ...snapshot.devices[0], state: "offline", peerSharing: false } }); });
  expect(card.getByText("按需读取的输出")).toBeTruthy();
});

it("limits automatic delivery lookup to five older pages and resumes from the last cursor", async () => {
  const read = vi.fn(async (method, params) => {
    if (method === "thread/resume") return resumed(params);
    if (method === "thread/turns/list") {
      const index = Number(params.cursor ?? 0);
      return { data: [{ id: index === 6 ? "wanted" : `turn-${index}`, status: "completed", items: [] }],
        nextCursor: index < 6 ? String(index + 1) : null };
    }
    return { data: [] };
  });
  readHistory = read;
  render(<App />);
  await act(async () => {});
  mobileAction.mockResolvedValueOnce({ ...first, turnId: "wanted" });
  await act(async () => { signalResume(); });
  const cursors = () => read.mock.calls.filter(([method]) => method === "thread/turns/list").map(([, params]) => params.cursor);
  expect(cursors()).toEqual([undefined, "1", "2", "3", "4", "5"]);
  expect(screen.queryByRole("dialog", { name: "回合交付卡" })).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "继续查找" })); });
  expect(cursors().at(-1)).toBe("6");
  expect(screen.getByRole("dialog", { name: "回合交付卡" })).toBeTruthy();
});

it("discards an older delivery lookup after a newer foreground notification", async () => {
  let finish!: (page: Json) => void;
  const older = new Promise<Json>(resolve => { finish = resolve; });
  readHistory = async (method, params) => {
    if (method === "thread/resume") return resumed(params);
    if (method === "thread/turns/list") {
      if (params.threadId === first.threadId) return params.cursor ? older : { data: [], nextCursor: "old" };
      return { data: [{ id: "second-turn", status: "completed", items: [{ id: "final", type: "agentMessage", text: "新通知结果" }] }] };
    }
    return { data: [] };
  };
  mobileAction.mockImplementation(async (action: string) => action === "launchTarget" ? { ...first, turnId: "first-turn" } : {});
  render(<App />);
  await act(async () => {});
  expect(screen.getByText("正在查找回合…")).toBeTruthy();
  mobileAction.mockImplementation(async (action: string) => action === "launchTarget" ? { ...second, turnId: "second-turn" } : {});
  await act(async () => { signalResume(); });
  await act(async () => { finish({ data: [{ id: "first-turn", status: "completed", items: [] }] }); });
  const card = within(screen.getByRole("dialog", { name: "回合交付卡" }));
  expect(card.getByText("新通知结果")).toBeTruthy();
});

it.each([true, false])("uses cached delivery evidence when switching conversations (online: %s)", async online => {
  const read = vi.fn(async (method, params) => {
    if (method === "thread/resume") return resumed(params);
    if (method === "thread/turns/list") return { data: [{ id: params.threadId + "-turn", status: "completed",
      items: [{ id: "final", type: "agentMessage", text: params.threadId === "first" ? "缓存中的目标答复" : "另一个回合" }] }] };
    return { data: [] };
  });
  readHistory = read;
  let launch: Json = { ...first, turnId: "first-turn" };
  mobileAction.mockImplementation(async (action: string) => {
    if (action !== "launchTarget") return {};
    const target = launch;
    launch = {};
    return target;
  });
  render(<App />);
  await act(async () => {});
  expect(screen.getByRole("dialog", { name: "回合交付卡" })).toBeTruthy();
  launch = second;
  await act(async () => { signalResume(); });
  expect(screen.getByText("乙通知会话")).toBeTruthy();

  if (!online) {
    const offline = { ...snapshot.devices[0], state: "offline", peerSharing: false };
    const original = ipc.getMockImplementation()!;
    ipc.mockImplementation((...args) => args[0] === "snapshot"
      ? Promise.resolve({ ...snapshot, devices: [offline] }) : original(...args));
    await act(async () => { relayEvent({ type: "device", device: offline }); });
  }
  read.mockClear();
  launch = { ...first, turnId: "first-turn" };
  await act(async () => { signalResume(); });
  expect(within(screen.getByRole("dialog", { name: "回合交付卡" })).getByText("缓存中的目标答复")).toBeTruthy();
  expect(read).not.toHaveBeenCalledWith("thread/turns/list", expect.objectContaining({ threadId: "first" }));
});

it("refreshes on foreground return even without a launch target", async () => {
  render(<App />);
  await act(async () => {});
  expect(snapshotReads()).toBe(1);
  await act(async () => { signalResume(); });
  expect(snapshotReads()).toBe(2);
});
