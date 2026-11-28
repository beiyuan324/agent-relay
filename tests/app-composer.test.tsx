import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../src/App";
import type { NativeWorkbenchSnapshot, QueuedMessage } from "../src/native-workbench";
import { EMPTY_PROJECT_CATALOG } from "../src/projects";
import type { Json, Snapshot } from "../src/relay-types";

const { rpc, ipc } = vi.hoisted(() => ({ rpc: vi.fn(), ipc: vi.fn() }));
vi.mock("../src/api", () => ({
  native: true, desktop: false, android: false, call: rpc, command: ipc,
  subscribeEvent: async () => () => {},
  copyText: vi.fn(), mobileAction: vi.fn(),
}));

const snapshot: Snapshot = {
  settings: { identity: { id: "local", name: "本机", platform: "windows" }, codexPath: "", relayUrl: "", listenPort: 47321, sharing: false, theme: "system", devices: [] },
  devices: [], addresses: [], diagnostics: [], diagnosticsRevision: 0, listenerError: null,
  capabilities: { localExecution: true, hostSharing: true, backgroundConnection: false },
};
const workbench: NativeWorkbenchSnapshot = { revision: 0, queues: {}, created: {}, drafts: {}, draftThreads: {} };
const threads = [{ id: "first", name: "甲会话", cwd: "/first" }, { id: "second", name: "乙会话" }];
const skillPath = "/first/skills/tune-project/SKILL.md";
const skillCatalog = { data: [{ skills: [
  { name: "tune-project", enabled: false, path: "/disabled/SKILL.md" },
  { name: "tune-project" },
  { name: "tune-project", path: skillPath, description: "完整说明", interface: { displayName: "整理项目", shortDescription: "整理项目文件" } },
], errors: [{ message: "另一个技能读取失败" }] }] };
const models = [
  { id: "alpha", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }], serviceTiers: [{ id: "fast" }] },
  { id: "beta", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }] },
];
const modelSelect = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "选择模型" });
const effortSelect = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "推理强度" });
const composer = () => screen.getByRole<HTMLTextAreaElement>("combobox", { name: "向 本机 发送消息" });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  rpc.mockReset().mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/list") return { data: threads };
    if (method === "thread/resume") return { thread: threads.find(thread => thread.id === params.threadId), model: "alpha", reasoningEffort: params.threadId === "first" ? "high" : "medium" };
    if (method === "model/list") return { data: models };
    if (method === "relay/projects") return EMPTY_PROJECT_CATALOG;
    if (method === "collaborationMode/list") return { data: [{ mode: "plan", model: "alpha" }] };
    return { data: [], requests: [] };
  });
  ipc.mockReset().mockImplementation(async (method: string) => {
    if (method === "snapshot") return snapshot;
    if (method === "update_status") return { revision: 0, phase: "development", currentVersion: "test" };
    return workbench;
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

async function openFirstThread() {
  render(<App />);
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "甲会话" })); });
  expect(modelSelect().value).toBe("alpha");
}
async function enqueueDraft(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  await act(async () => { fireEvent.keyDown(composer(), { key: "Enter" }); });
  return ipc.mock.calls.find(([method]) => method === "queue_enqueue")?.[1]?.item;
}

function deferEnqueue() {
  let finish!: () => void;
  const pending = new Promise<NativeWorkbenchSnapshot>(resolve => { finish = () => resolve(workbench); });
  const original = ipc.getMockImplementation()!;
  ipc.mockImplementation((...args) => args[0] === "queue_enqueue" ? pending : original(...args));
  return async () => { await act(async () => { finish(); }); };
}

it("keeps an explicitly selected host default and omits the turn model override", async () => {
  await openFirstThread();
  fireEvent.change(modelSelect(), { target: { value: "" } });

  expect(modelSelect().value).toBe("");
  expect(await enqueueDraft("使用主机默认")).toMatchObject({ model: "", effort: "" });
});

it("keeps a manual choice across refresh and uses the next thread's settings on navigation", async () => {
  await openFirstThread();
  expect(effortSelect().value).toBe("high");
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  fireEvent.change(modelSelect(), { target: { value: "beta" } });
  expect(effortSelect().value).toBe("low");
  fireEvent.change(effortSelect(), { target: { value: "medium" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "刷新会话" })); });
  expect(rpc.mock.calls.filter(([, method]) => method === "thread/resume")).toHaveLength(2);
  expect(modelSelect().value).toBe("beta");
  expect(effortSelect().value).toBe("medium");

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "乙会话" })); });
  expect(modelSelect().value).toBe("alpha");
  expect(effortSelect().value).toBe("medium");

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "甲会话" })); });
  expect(modelSelect().value).toBe("beta");
  expect(effortSelect().value).toBe("medium");
});

it("restores a queued host-default choice when moving the message back to editing", async () => {
  const draft = { text: "之前的消息", mentions: [] };
  const item: QueuedMessage = { id: "queued", draft, input: [], model: "", effort: "", status: "queued" };
  const nativeQueue = { ...workbench, queues: { '["local","first"]': { device: "local", threadId: "first", thread: threads[0], items: [item] } } };
  const original = ipc.getMockImplementation()!;
  ipc.mockImplementation(async (...args) => args[0] === "workbench_snapshot" ? nativeQueue : args[0] === "queue_remove" ? item : original(...args));
  await openFirstThread();

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条待发消息" })); });
  expect(composer().value).toBe(draft.text);
  expect(modelSelect().value).toBe("");

  const read = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (...args) => {
    const response = await read(...args);
    return args[1] === "thread/resume" ? { ...response, collaborationMode: { mode: "plan" }, serviceTier: "fast" } : response;
  });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "刷新会话" })); });
  expect(rpc.mock.calls.filter(([, method]) => method === "thread/resume")).toHaveLength(2);
  const restored = await enqueueDraft(draft.text);
  expect(restored).toMatchObject({ model: "", effort: "" });
  expect(restored.collaborationMode).toBeUndefined();
  expect(restored.serviceTier).toBeUndefined();
});

it("restores queued text and sending options to the source composer after navigation", async () => {
  const item: QueuedMessage = {
    id: "queued", draft: { text: "之前排队的计划", mentions: [] }, input: [],
    model: "beta", effort: "medium", collaborationMode: "plan", serviceTier: "default", status: "queued",
  };
  const queueKey = '["local","first"]';
  const snapshotWithItem = { ...workbench, queues: { [queueKey]: { device: "local", threadId: "first", thread: threads[0], items: [item] } } };
  let finish!: (item: QueuedMessage) => void;
  const pending = new Promise<QueuedMessage>(resolve => { finish = resolve; });
  const original = ipc.getMockImplementation()!;
  ipc.mockImplementation((...args) => args[0] === "workbench_snapshot" ? Promise.resolve(snapshotWithItem) : args[0] === "queue_remove" ? pending : original(...args));
  await openFirstThread();
  await enqueueDraft("/fast on");
  expect(screen.getByText("Fast")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条待发消息" }));
  expect(ipc.mock.calls).toContainEqual(["queue_remove", { key: queueKey, id: item.id, restoreDraft: undefined }]);
  expect(composer().readOnly).toBe(true);

  const other = screen.getByRole("button", { name: "乙会话" });
  await act(async () => { fireEvent.click(other); });
  fireEvent.change(composer(), { target: { value: "乙会话草稿" } });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "发送消息" }).disabled).toBe(false);
  other.focus();
  await act(async () => { finish(item); await vi.advanceTimersByTimeAsync(20); });
  expect(composer().value).toBe("乙会话草稿");
  expect(document.activeElement).toBe(other);
  expect(modelSelect().value).toBe("alpha");
  expect(screen.getByRole("button", { name: "默认模式" })).toBeTruthy();

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "甲会话" })); });
  expect(composer().value).toBe(item.draft.text);
  expect(modelSelect().value).toBe("beta");
  expect(effortSelect().value).toBe("medium");
  expect(screen.getByRole("button", { name: "计划模式" })).toBeTruthy();
  expect(screen.queryByText("Fast")).toBeNull();
  expect(await enqueueDraft(item.draft.text)).toMatchObject({ model: "beta", effort: "medium", collaborationMode: "plan", serviceTier: "default" });
});

it("uses the same options for slash commands and the composer", async () => {
  await openFirstThread();
  await enqueueDraft("/model beta");
  expect(modelSelect().value).toBe("beta");
  expect(effortSelect().value).toBe("low");
  await enqueueDraft("/reasoning default");
  expect(effortSelect().value).toBe("");

  await enqueueDraft("/model");
  const choice = screen.getByRole("combobox", { name: "后续消息使用的模型" });
  fireEvent.change(choice, { target: { value: "" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "确定" })); });
  expect(modelSelect().value).toBe("");
  expect(await enqueueDraft("沿用主机设置")).toMatchObject({ model: "", effort: "" });
});

it("clears the fast tier when switching to a model that does not offer it", async () => {
  await openFirstThread();
  await enqueueDraft("/fast on");
  expect(screen.getByText("Fast")).toBeTruthy();
  fireEvent.change(modelSelect(), { target: { value: "beta" } });

  const item = await enqueueDraft("使用正常档位");
  expect(item).toMatchObject({ model: "beta", effort: "low", serviceTier: "default" });
  expect(screen.queryByText("Fast")).toBeNull();
});

it("resolves the host default to a concrete model only when the mode requires it", async () => {
  await openFirstThread();
  fireEvent.change(modelSelect(), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "默认模式" }));

  expect(modelSelect().value).toBe("");
  expect(await enqueueDraft("先制定计划")).toMatchObject({ model: "alpha", effort: "", collaborationMode: "plan" });
});

it("keeps the thread and refresh flag on every app catalog page, including filtered pages", async () => {
  const read = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (...args) => {
    if (args[1] !== "app/list") return read(...args);
    const { cursor } = args[2];
    if (!cursor) return { data: [{ id: "private", name: "不可引用", isAccessible: false }], nextCursor: "next" };
    return { data: [
      { id: "disabled", name: "已停用", isAccessible: true, isEnabled: false },
      { id: "app://calendar", name: "日历", isAccessible: true },
    ] };
  });
  await openFirstThread();
  await act(async () => { fireEvent.change(composer(), { target: { value: "@" } }); });
  fireEvent.click(screen.getByRole("button", { name: "应用", exact: true }));
  const options = within(screen.getByRole("listbox", { name: "选择引用" })).getAllByRole("option");
  expect(options.map(item => item.getAttribute("aria-label"))).toEqual(["应用：日历，已连接的应用"]);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "刷新引用列表" })); });
  expect(rpc.mock.calls.filter(([, method]) => method === "app/list")).toEqual([false, true].flatMap(forceRefetch => [
    ["local", "app/list", { cursor: null, limit: 100, threadId: "first", forceRefetch }],
    ["local", "app/list", { cursor: "next", limit: 100, threadId: "first", forceRefetch }],
  ]));
});

it("shows MCP servers across pages requested for the active persisted thread", async () => {
  const read = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (...args) => {
    if (args[1] !== "mcpServerStatus/list") return read(...args);
    return args[2].cursor ? { data: [{ name: "第二个服务" }], nextCursor: null }
      : { data: [{ name: "第一个服务" }], nextCursor: "next" };
  });
  await openFirstThread();
  expect(await enqueueDraft("/mcp")).toBeUndefined();
  expect(screen.getByRole("dialog", { name: "MCP 服务状态" })).toBeTruthy();
  expect(screen.getByText("第一个服务")).toBeTruthy();
  expect(screen.getByText("第二个服务")).toBeTruthy();
  expect(rpc.mock.calls.filter(([, method]) => method === "mcpServerStatus/list")).toEqual([
    ["local", "mcpServerStatus/list", { cursor: null, limit: 100, threadId: "first" }],
    ["local", "mcpServerStatus/list", { cursor: "next", limit: 100, threadId: "first" }],
  ]);
});

it("uses the same usable skill and description from the menu and slash command", async () => {
  const read = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (...args) => args[1] === "skills/list" ? skillCatalog : read(...args));
  await openFirstThread();
  await act(async () => { fireEvent.change(composer(), { target: { value: "/tune-project" } }); });
  const option = screen.getByRole("option", { name: /\/tune-project/ });
  expect(option.getAttribute("title")).toBe("整理项目文件");
  expect(screen.getByText("技能：另一个技能读取失败")).toBeTruthy();
  fireEvent.click(option);
  expect(composer().value).toBe("$tune-project ");

  expect(await enqueueDraft("/tune-project 附加说明")).toBeUndefined();
  expect(composer().value).toBe("$tune-project 附加说明");
  const item = await enqueueDraft(composer().value);
  expect(item.draft.mentions).toMatchObject([{ kind: "skill", label: "整理项目", path: skillPath, detail: "整理项目文件" }]);
  expect(item.input).toContainEqual({ type: "skill", name: "tune-project", path: skillPath });
});

it("discards an unfinished skill lookup when the composer changes", async () => {
  let finish!: (result: typeof skillCatalog) => void;
  const pending = new Promise<typeof skillCatalog>(resolve => { finish = resolve; });
  const read = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (...args) => args[1] === "skills/list" ? pending : read(...args));
  await openFirstThread();
  const command = "/tune-project 保留原命令";
  await enqueueDraft(command);
  expect(rpc.mock.calls).toContainEqual(["local", "skills/list", { cwds: ["/first"] }]);

  const other = screen.getByRole("button", { name: "乙会话" });
  await act(async () => { fireEvent.click(other); });
  fireEvent.change(composer(), { target: { value: "乙会话草稿" } });
  other.focus();
  await act(async () => { finish(skillCatalog); await vi.advanceTimersByTimeAsync(20); });
  expect(composer().value).toBe("乙会话草稿");
  expect(document.activeElement).toBe(other);

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "甲会话" })); });
  expect(composer().value).toBe(command);
});

it("shares a pending goal read between the composer and the goal dialog", async () => {
  let finish!: (result: Json) => void;
  const pending = new Promise<Json>(resolve => { finish = resolve; });
  const original = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (...args) => args[1] === "thread/goal/get" ? pending : original(...args));
  await openFirstThread();
  await enqueueDraft("/goal");
  const dialog = screen.getByRole("dialog", { name: "目标" });
  expect(rpc.mock.calls.filter(([, method]) => method === "thread/goal/get")).toEqual([["local", "thread/goal/get", { threadId: "first" }]]);

  await act(async () => { finish({ goal: { objective: "从执行端读取的目标", status: "active", tokenBudget: 100 } }); });
  expect(screen.getByText("从执行端读取的目标", { selector: ".composer-goal small" })).toBeTruthy();
  expect(within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "持续目标" }).value).toBe("从执行端读取的目标");
});

it("keeps the submitted plan mode with its source thread after navigation", async () => {
  const finish = deferEnqueue();
  await openFirstThread();
  expect(await enqueueDraft("/plan 先整理文件")).toMatchObject({ collaborationMode: "plan" });

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "乙会话" })); });
  await finish();
  expect(screen.getByRole("button", { name: "默认模式" })).toBeTruthy();

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "甲会话" })); });
  expect(screen.getByRole("button", { name: "计划模式" })).toBeTruthy();
  expect(composer().value).toBe("");
});

it("keeps a newer explicit mode choice when the queued plan is accepted", async () => {
  const finish = deferEnqueue();
  await openFirstThread();
  expect(await enqueueDraft("/plan 先整理文件")).toMatchObject({ collaborationMode: "plan" });
  fireEvent.click(screen.getByRole("button", { name: "默认模式" }));
  fireEvent.click(screen.getByRole("button", { name: "计划模式" }));

  await finish();
  expect(screen.getByRole("button", { name: "默认模式" })).toBeTruthy();
});

it("switches the plan's source thread to default mode after accepting implementation", async () => {
  const read = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (...args) => args[1] === "thread/turns/list" && args[2].threadId === "first"
    ? { data: [{ id: "turn", status: "completed", items: [{ id: "plan", type: "plan", text: "先整理文件" }] }] }
    : read(...args));
  const finish = deferEnqueue();
  await openFirstThread();
  fireEvent.click(screen.getByRole("button", { name: "默认模式" }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "实施此计划" })); });
  expect(ipc.mock.calls.find(([method]) => method === "queue_enqueue")?.[1]?.item).toMatchObject({ collaborationMode: "default" });

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "乙会话" })); });
  fireEvent.click(screen.getByRole("button", { name: "默认模式" }));
  await finish();
  expect(screen.getByRole("button", { name: "计划模式" })).toBeTruthy();

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "甲会话" })); });
  expect(screen.getByRole("button", { name: "默认模式" })).toBeTruthy();
});
