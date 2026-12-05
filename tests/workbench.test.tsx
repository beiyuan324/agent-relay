import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWorkbench } from "../src/workbench";
import type { Json } from "../src/relay-types";
import type { NativeWorkbenchSnapshot, QueuedMessage } from "../src/native-workbench";
import { useConversationCache } from "../src/conversation-cache";
import { CACHE_MAX_THREADS } from "../src/workbench-state";
const { rpc, ipc, queueListeners } = vi.hoisted(() => ({ rpc: vi.fn(), ipc: vi.fn(), queueListeners: new Set<(snapshot: NativeWorkbenchSnapshot) => void>() }));
vi.mock("../src/api", () => ({
  call: rpc, command: ipc, native: true,
  subscribeEvent: async (name: string, handler: (snapshot: NativeWorkbenchSnapshot) => void) => {
    expect(name).toBe("relay:queue");
    queueListeners.add(handler);
    return () => queueListeners.delete(handler);
  },
}));
const emptySnapshot: NativeWorkbenchSnapshot = { revision: 0, queues: {}, created: {}, drafts: {}, draftThreads: {} };
const queueKey = JSON.stringify(["local", "thread"]);
const queuedItem: QueuedMessage = { id: "queued", draft: { text: "hello", mentions: [] }, input: [], model: "", effort: "", status: "queued" };
const threadQueue = { device: "local", threadId: "thread", thread: { id: "thread" }, items: [queuedItem] };
function publishQueue(fields: Partial<NativeWorkbenchSnapshot>) {
  for (const listener of queueListeners) listener({ ...emptySnapshot, ...fields });
}
function deferred<T = Json>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function settle() { await act(async () => { await Promise.resolve(); }); }
function event(method: string, params: Json = {}, id?: string) {
  return { type: "codex" as const, device: "local", message: { method, params, ...(id ? { id } : {}) } };
}
beforeEach(() => {
  vi.useFakeTimers();
  rpc.mockReset();
  queueListeners.clear(); ipc.mockReset();
  ipc.mockResolvedValue(emptySnapshot);
  rpc.mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/resume") return { thread: { id: params.threadId } };
    if (method === "thread/turns/list") return { data: [{ id: "turn", status: "inProgress", items: [] }], nextCursor: "older" };
    return { data: [], requests: [] };
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });
it("invalidates installation detection only for the explicitly refreshed device", async () => {
  const { result, rerender } = renderHook(({ device }) => useWorkbench(device, true, vi.fn()), { initialProps: { device: "local" } });
  await settle();
  expect(rpc.mock.calls.filter(([, method]) => method === "relay/environment").at(-1)?.[2]).toEqual({ refresh: false });
  act(() => { result.current.refresh(); });
  await settle();
  expect(rpc.mock.calls.filter(([, method]) => method === "relay/environment").at(-1)?.[2]).toEqual({ refresh: true });
  rerender({ device: "remote" });
  await settle();
  expect(rpc.mock.calls.filter(([, method]) => method === "relay/environment").at(-1)?.[2]).toEqual({ refresh: false });
});
it("stops reading the model catalog when an empty page repeats its cursor", async () => {
  const read = rpc.getMockImplementation()!;
  const pages = vi.fn().mockResolvedValueOnce({ data: [], nextCursor: "same" })
    .mockResolvedValueOnce({ data: [], nextCursor: "same" })
    .mockRejectedValue(new Error("重复游标仍被请求"));
  rpc.mockImplementation((...args) => args[1] === "model/list" ? pages() : read(...args));
  const onError = vi.fn();
  const { result } = renderHook(() => useWorkbench("local", true, onError));
  await settle();

  expect(rpc.mock.calls.filter(([, method]) => method === "model/list")).toEqual([
    ["local", "model/list", { limit: 100, cursor: null }],
    ["local", "model/list", { limit: 100, cursor: "same" }],
  ]);
  expect(onError).toHaveBeenCalledWith("模型列表分页未能继续");
  expect(result.current.models).toEqual([]);
});
it("bounds the number of catalog requests even when each empty page has a fresh cursor", async () => {
  const read = rpc.getMockImplementation()!;
  let pages = 0;
  rpc.mockImplementation(async (...args) => {
    if (args[1] !== "model/list") return read(...args);
    if (++pages > 100) throw new Error("目录请求超出了页数上限");
    return { data: [], nextCursor: String(pages) };
  });
  const onError = vi.fn();
  renderHook(() => useWorkbench("local", true, onError));
  await settle();

  expect(pages).toBe(100);
  expect(onError).toHaveBeenCalledWith("模型列表分页未能继续");
});
function catalogWithProject(name: string) {
  return {
    data: [{ id: name, name, rootPaths: ["/project"], native: true }],
    assignments: {}, workspaceRootHints: {}, legacyAssignments: false, nativeProjects: true,
  };
}
it("coalesces project events and manual refresh behind the active catalog read", async () => {
  const first = deferred(), newest = deferred();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(newest.promise);
  rpc.mockImplementation(async (_device: string, method: string) => method === "relay/projects" ? read() : { data: [], requests: [] });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  act(() => { result.current.event(event("project/changed")); });
  act(() => { result.current.refresh(); });
  act(() => { result.current.event(event("thread/project/updated")); });
  expect(read).toHaveBeenCalledTimes(1);

  await act(async () => { first.resolve(catalogWithProject("已过期的项目")); });
  expect(read).toHaveBeenCalledTimes(2);
  expect(result.current.projectCatalog.data).toEqual([]);
  expect(result.current.projectsLoading).toBe(true);

  const latest = catalogWithProject("最新项目");
  await act(async () => { newest.resolve(latest); });
  expect(result.current.projectCatalog).toEqual(latest);
  expect(result.current.projectsLoading).toBe(false);
});
it("only polls the visible catalog and ignores the previous device's result", async () => {
  const initial = deferred(), oldPoll = deferred();
  const firstDevice = vi.fn().mockReturnValueOnce(initial.promise).mockReturnValueOnce(oldPoll.promise);
  const otherDeviceCatalog = catalogWithProject("另一台设备的项目");
  rpc.mockImplementation(async (device: string, method: string) => {
    if (method !== "relay/projects") return { data: [], requests: [] };
    return device === "local" ? firstDevice() : otherDeviceCatalog;
  });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const { result, rerender } = renderHook(({ device }) => useWorkbench(device, true, vi.fn()), { initialProps: { device: "local" } });
  await act(async () => { initial.resolve(catalogWithProject("本机项目")); });
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(firstDevice).toHaveBeenCalledTimes(1);

  visibility.mockReturnValue("visible");
  act(() => { window.dispatchEvent(new Event("focus")); });
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(firstDevice).toHaveBeenCalledTimes(2);

  rerender({ device: "remote" });
  await settle();
  expect(result.current.projectCatalog).toEqual(otherDeviceCatalog);
  await act(async () => { oldPoll.resolve(catalogWithProject("迟到的本机项目")); });
  expect(result.current.projectCatalog).toEqual(otherDeviceCatalog);
  expect(result.current.projectsLoading).toBe(false);
});
it.each([false, true])("discards responses for the previous search during debounce (archived: %s)", async archived => {
  const initial = deferred();
  rpc.mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/list" && params.archived === archived) {
      return params.searchTerm ? { data: [{ id: "matching" }], nextCursor: null } : initial.promise;
    }
    return { data: [], requests: [] };
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  if (archived) act(() => { result.current.toggleArchive(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });

  act(() => { result.current.setSearch("matching"); });
  await act(async () => { initial.resolve({ data: [{ id: "old" }], nextCursor: "old-cursor" }); });
  const rows = () => archived ? result.current.archivedThreads : result.current.threads;
  expect(rows()).toEqual([]);

  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(rows().map(thread => thread.id)).toEqual(["matching"]);
});
it.each([false, true])("never pages a new query with the old cursor (archived: %s)", async archived => {
  const read = vi.fn((params: Json) => ({
    data: [{ id: params.cursor ? "second" : params.searchTerm || "first" }],
    nextCursor: params.cursor ? null : params.searchTerm ? "new-cursor" : "old-cursor",
  }));
  rpc.mockImplementation(async (_device: string, method: string, params: Json) =>
    method === "thread/list" && params.archived === archived ? read(params) : { data: [], requests: [] });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  if (archived) act(() => { result.current.toggleArchive(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(read).toHaveBeenCalledTimes(1);

  const oldLoadMore = archived ? result.current.loadMoreArchived : result.current.loadMore;
  act(() => { result.current.setSearch("query"); });
  const more = () => archived ? result.current.loadMoreArchived() : result.current.loadMore();
  await act(async () => { await oldLoadMore(); await more(); });
  expect(read).toHaveBeenCalledTimes(1);

  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  await act(async () => { await more(); });
  expect(read.mock.calls.map(([params]) => [params.searchTerm, params.cursor])).toEqual([
    [undefined, null], ["query", null], ["query", "new-cursor"],
  ]);
  const rows = archived ? result.current.archivedThreads : result.current.threads;
  expect(rows.map(thread => thread.id)).toEqual(["query", "second"]);
});
it.each([false, true])("stops a cursor cycle without discarding loaded sessions (archived: %s)", async archived => {
  const read = vi.fn((params: Json) => ({
    data: [{ id: params.cursor || "first" }],
    nextCursor: params.cursor === "alpha" ? "beta" : "alpha",
  }));
  rpc.mockImplementation(async (_device: string, method: string, params: Json) =>
    method === "thread/list" && params.archived === archived ? read(params) : { data: [], requests: [] });
  const onError = vi.fn();
  const { result } = renderHook(() => useWorkbench("local", true, onError));
  if (archived) act(() => { result.current.toggleArchive(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  const more = () => archived ? result.current.loadMoreArchived : result.current.loadMore;
  await act(async () => { await more()(); });
  const previousLoad = more();
  await act(async () => { await previousLoad(); });

  expect(archived ? result.current.archivedNextCursor : result.current.nextCursor).toBeNull();
  expect((archived ? result.current.archivedThreads : result.current.threads).map(thread => thread.id)).toEqual(["first", "alpha", "beta"]);
  if (archived) expect(result.current.archivedError).toBe("Codex 返回了重复的会话分页游标");
  else expect(onError).toHaveBeenCalledWith("Codex 返回了重复的会话分页游标");
  await act(async () => { await previousLoad(); await more()(); });
  expect(read.mock.calls.map(([params]) => params.cursor)).toEqual([null, "alpha", "beta"]);

  if (archived) await act(async () => { await result.current.retryArchived(); });
  else {
    act(() => { result.current.refresh(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  }
  expect(archived ? result.current.archivedNextCursor : result.current.nextCursor).toBe("alpha");
});

it("invalidates an active page when a thread moves to the archive", async () => {
  const oldPage = deferred();
  const read = vi.fn(async (params: Json) => params.archived
    ? { data: [{ id: "archiving" }], nextCursor: null }
    : params.cursor ? oldPage.promise : { data: [], nextCursor: "cursor" });
  rpc.mockImplementation(async (_device: string, method: string, params: Json) =>
    method === "thread/list" ? read(params) : { data: [], requests: [] });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  let page: ReturnType<typeof result.current.loadMore>;
  act(() => { page = result.current.loadMore(); });
  act(() => { result.current.event(event("thread/archived", { threadId: "archiving" })); });
  await act(async () => { oldPage.resolve({ data: [{ id: "archiving" }], nextCursor: null }); await page; });
  expect(result.current.threads).toEqual([]);
  expect(result.current.nextCursor).toBeNull();

  act(() => { result.current.toggleArchive(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(result.current.archivedThreads).toEqual([{ id: "archiving", relayArchived: true }]);
});
it("does not resurrect approvals resolved during the initial snapshot", async () => {
  const pending = deferred();
  rpc.mockImplementation(async (_device: string, method: string) => method === "relay/pending" ? pending.promise : { data: [] });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await act(async () => {
    result.current.event(event("serverRequest/resolved", { requestId: "keep" }));
    result.current.event(event("relay/approvalResolved", { id: "resolved" }));
    result.current.event(event("item/commandExecution/requestApproval", {}, "new"));
    pending.resolve({ requests: [{ id: "keep" }, { id: "resolved" }] });
  });
  expect(result.current.requests.map(request => request.id)).toEqual(["keep", "new"]);
});
it("ignores pending snapshots from an exited process", async () => {
  const pending = deferred();
  rpc.mockImplementation(async (_device: string, method: string) => method === "relay/pending" ? pending.promise : { data: [] });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await act(async () => {
    result.current.event(event("relay/codexExited"));
    pending.resolve({ requests: [{ id: "stale" }] });
  });
  expect(result.current.requests).toEqual([]);
});
it("keeps a successful goal change ahead of an earlier read without a notification", async () => {
  const oldRead = deferred(), original = rpc.getMockImplementation()!;
  const goal = { objective: "新目标", status: "active" };
  rpc.mockImplementation(async (...args) => {
    if (args[1] === "thread/goal/get") return oldRead.promise;
    if (args[1] === "thread/goal/set") return { goal };
    return original(...args);
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  await act(async () => { await result.current.runCommand("thread/goal/set", goal); });
  expect(result.current.thread?.goal).toEqual(goal);

  await act(async () => { oldRead.resolve({ goal: null }); });
  expect(result.current.thread?.goal).toEqual(goal);
});

it("gives a goal notification priority over an in-flight change and read", async () => {
  const oldRead = deferred(), oldWrite = deferred(), original = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (...args) => {
    if (args[1] === "thread/goal/get") return oldRead.promise;
    if (args[1] === "thread/goal/set") return oldWrite.promise;
    return original(...args);
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  const read = result.current.loadGoal("local", "thread");
  const oldGoal = { objective: "旧目标", status: "active" };
  let write!: Promise<Json>;
  act(() => { write = result.current.runCommand("thread/goal/set", oldGoal); });
  act(() => { result.current.event(event("thread/goal/cleared", { threadId: "thread" })); });
  await act(async () => {
    oldWrite.resolve({ goal: oldGoal });
    oldRead.resolve({ goal: oldGoal });
    await write;
    expect(await read).toEqual({ goal: null });
  });
  expect(result.current.thread?.goal).toBeNull();
});

it.each([false, true])("rechecks the goal when a save reply belongs to an evicted snapshot (refresh fails: %s)", async refreshFails => {
  const reply = deferred(), original = rpc.getMockImplementation()!;
  const outdated = { objective: "过时的保存回执" };
  let persisted: Json | null = null;
  const readGoal = vi.fn(async () => ({ goal: persisted }));
  const onError = vi.fn();
  rpc.mockImplementation(async (...args) => {
    if (args[1] === "thread/goal/get" && args[2].threadId === "thread") return readGoal();
    if (args[1] === "thread/goal/set") return reply.promise;
    if (args[1] === "thread/turns/list") return { data: [] };
    return original(...args);
  });
  const { result } = renderHook(() => useWorkbench("local", true, onError));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  let save!: Promise<Json>;
  act(() => { save = result.current.runCommand("thread/goal/set", outdated); });

  persisted = { objective: "重新读取的执行端目标" };
  await act(async () => {
    const { open } = result.current;
    for (let i = 0; i < CACHE_MAX_THREADS; i++) await open(`other-${i}`);
    await open("thread");
  });
  expect(result.current.thread?.goal).toEqual(persisted);
  expect(readGoal).toHaveBeenCalledTimes(2);

  if (refreshFails) readGoal.mockRejectedValueOnce(new Error("连接暂时中断"));
  await act(async () => {
    reply.resolve({ goal: outdated });
    expect(await save).toEqual({ goal: outdated });
  });
  expect(result.current.thread?.goal).toEqual(persisted);
  expect(readGoal).toHaveBeenCalledTimes(3);
  if (refreshFails) expect(onError).toHaveBeenCalledExactlyOnceWith("目标已保存，重新读取失败。连接暂时中断");
  else expect(onError).not.toHaveBeenCalled();
});

it("replaces a pending goal read when the same thread is reopened", async () => {
  const oldRead = deferred(), newRead = deferred(), original = rpc.getMockImplementation()!;
  const readGoal = vi.fn().mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
  rpc.mockImplementation(async (...args) => args[1] === "thread/goal/get" ? readGoal() : original(...args));
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  await act(async () => { await result.current.open("thread"); });
  expect(readGoal).toHaveBeenCalledTimes(2);

  const goal = { objective: "重新接续后的目标" };
  await act(async () => { newRead.resolve({ goal }); });
  await act(async () => { oldRead.resolve({ goal: { objective: "已失效的目标" } }); });
  expect(result.current.thread?.goal).toEqual(goal);
});

it.each(["turn", "refresh"])("keeps a rename locked until its own reply (%s)", async interruption => {
  const reply = deferred(), original = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (...args) => {
    if (args[1] === "thread/name/set") return reply.promise;
    if (args[1] === "thread/turns/list") return { data: [{ id: "unrelated", status: "completed" }] };
    return original(...args);
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  let rename!: Promise<Json>;
  act(() => { rename = result.current.runCommand("thread/name/set", { name: "新名称" }); });
  expect(result.current.commandBusy).toBeTruthy();

  await act(async () => {
    if (interruption === "turn") result.current.event(event("turn/completed", { threadId: "thread", turn: { id: "unrelated", status: "completed" } }));
    else result.current.refresh();
  });
  expect(result.current.commandBusy).toBeTruthy();
  await expect(result.current.runCommand("thread/name/set", { name: "重复改名" })).rejects.toThrow("正在执行命令");

  await act(async () => { reply.resolve({}); await rename; });
  expect(result.current.commandBusy).toBeUndefined();
  expect(result.current.thread?.name).toBe("新名称");
  expect(rpc.mock.calls.filter(([, method]) => method === "thread/name/set")).toHaveLength(1);
});

it.each([false, true])("releases the compaction lock when its turn completes (before reply: %s)", async completionBeforeReply => {
  const reply = deferred(), original = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (...args) => {
    if (args[1] === "thread/compact/start") return reply.promise;
    if (args[1] === "thread/turns/list") return { data: [] };
    return original(...args);
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  let compact!: Promise<Json>;
  act(() => { compact = result.current.runCommand("thread/compact/start"); });
  await act(async () => { result.current.refresh(); });
  expect(result.current.commandBusy).toBe("正在压缩上下文…");

  const complete = () => result.current.event(event("turn/completed", { threadId: "thread", turn: { id: "compact", status: "completed" } }));
  if (completionBeforeReply) act(complete);
  await act(async () => { reply.resolve({}); await compact; });
  if (!completionBeforeReply) {
    expect(result.current.commandBusy).toBe("正在压缩上下文…");
    act(complete);
  }
  expect(result.current.commandBusy).toBeUndefined();
});

it.each([false, true])("keeps the review lock when a different turn completes (before reply: %s)", async beforeReply => {
  const reply = deferred(), original = rpc.getMockImplementation()!;
  const turn = { id: "review", status: "inProgress", items: [] };
  rpc.mockImplementation(async (...args) => {
    if (args[1] === "review/start") return reply.promise;
    if (args[1] === "thread/turns/list") return { data: [] };
    return original(...args);
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  let review!: Promise<Json>;
  act(() => { review = result.current.runCommand("review/start"); });
  const acknowledge = () => act(async () => { reply.resolve({ turn }); await review; });
  if (beforeReply) act(() => {
    result.current.event(event("turn/started", { threadId: "thread", turn }));
  });
  else await acknowledge();

  act(() => {
    result.current.event(event("turn/completed", { threadId: "thread", turn: { id: "previous", status: "completed" } }));
  });
  expect(result.current.commandBusy).toBe("正在审查代码…");
  if (beforeReply) await acknowledge();
  expect(result.current.commandBusy).toBe("正在审查代码…");

  act(() => {
    result.current.event(event("turn/completed", { threadId: "thread", turn: { ...turn, status: "completed" } }));
  });
  expect(result.current.commandBusy).toBeUndefined();
});

it.each([false, true])("releases the review lock on a terminal reply (start notification: %s)", async started => {
  const reply = deferred(), original = rpc.getMockImplementation()!;
  const turn = { id: "review", status: "failed", items: [] };
  const item = { id: "reply", type: "agentMessage", text: "审查中" };
  rpc.mockImplementation(async (...args) => {
    if (args[1] === "review/start") return reply.promise;
    if (args[1] === "thread/turns/list") return { data: [] };
    return original(...args);
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  let review!: Promise<Json>;
  act(() => { review = result.current.runCommand("review/start", { target: { type: "uncommittedChanges" } }); });
  if (started) act(() => {
    result.current.event(event("turn/started", { threadId: "thread", turn: { ...turn, status: "inProgress" } }));
    result.current.event(event("item/completed", { threadId: "thread", turnId: turn.id, item }));
  });
  await act(async () => { reply.resolve({ turn }); await review; });
  expect(result.current.commandBusy).toBeUndefined();
  expect(result.current.activeTurn).toBeUndefined();
  expect(result.current.thread?.turns).toMatchObject([{ ...turn, items: started ? [item] : [] }]);
});

it("batches streamed deltas in receive order", async () => {
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  act(() => {
    result.current.event(event("item/agentMessage/delta", { threadId: "thread", turnId: "turn", itemId: "reply", delta: "hello" }));
    result.current.event(event("item/agentMessage/delta", { threadId: "thread", turnId: "turn", itemId: "reply", delta: " world" }));
  });
  expect(result.current.thread?.turns[0].items).toEqual([]);
  act(() => { vi.advanceTimersByTime(100); });
  expect(result.current.thread?.turns[0].items[0].text).toBe("hello world");
});
it("flushes a large event immediately instead of retaining an oversized frame batch", async () => {
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  const text = "x".repeat(1_100_000);
  act(() => { result.current.event(event("item/agentMessage/delta", { threadId: "thread", turnId: "turn", itemId: "reply", delta: text })); });
  expect(result.current.thread?.turns[0].items[0].text).toBe(text);
  act(() => { vi.advanceTimersByTime(100); });
  expect(result.current.thread?.turns[0].items[0].text.length).toBe(text.length);
});
it("preserves history item reads while an older turn page loads", async () => {
  const itemPage = deferred(), output = deferred(), olderPage = deferred();
  const item = { id: "command", type: "commandExecution" };
  rpc.mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/resume") return {
      thread: { id: params.threadId, historyMode: "paginated" }, relayCapabilities: { itemHistory: true, deferredItemOutput: true },
    };
    if (method === "thread/turns/list") return params.cursor ? olderPage.promise : {
      data: [{ id: "turn", status: "completed", itemsView: "summary", items: [{ ...item, relayOutputDeferred: true }] }], nextCursor: "older",
    };
    if (method === "thread/items/list") return itemPage.promise;
    if (method === "thread/items/read") return output.promise;
    return { data: [], requests: [] };
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });

  let items!: Promise<void>, full!: Promise<void>, older!: Promise<void>;
  act(() => {
    items = result.current.loadTurnItems("turn", null);
    full = result.current.loadItemOutput("turn", item.id);
    older = result.current.older();
    void result.current.older();
  });

  await act(async () => {
    output.resolve({ data: [{ turnId: "turn", item: { ...item, aggregatedOutput: "完整输出" } }] });
    await full;
    itemPage.resolve({ data: [{ turnId: "turn", item, outputDeferred: true }], nextCursor: null });
    await items;
    olderPage.resolve({ data: [{ id: "older-turn", status: "completed", items: [] }], nextCursor: null });
    await older;
  });
  const turns = result.current.thread?.turns;
  expect(turns.map((turn: Json) => turn.id)).toEqual(["older-turn", "turn"]);
  expect(turns[1]).toMatchObject({ itemsView: "full", items: [{ aggregatedOutput: "完整输出", relayOutputDeferred: false }] });
  expect(rpc.mock.calls.filter(([, method, params]) => method === "thread/turns/list" && params.cursor)).toHaveLength(1);
});

it("rejects older-page responses after reopening the same session", async () => {
  const old = deferred(), onError = vi.fn();
  const { result } = renderHook(() => useWorkbench("local", true, onError));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  rpc.mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/resume") return { thread: { id: params.threadId } };
    if (method === "thread/turns/list" && params.cursor) return old.promise;
    if (method === "thread/turns/list") return { data: [{ id: "fresh", status: "completed", items: [] }], nextCursor: "fresh-cursor" };
    return {};
  });
  let older!: Promise<void>;
  act(() => { older = result.current.older(); });
  await act(async () => { await result.current.open("thread"); });
  await act(async () => { old.resolve({ data: [{ id: "stale", items: [] }], nextCursor: "stale-cursor" }); await older; });
  expect(result.current.thread?.turns.map((turn: Json) => turn.id)).toEqual(["fresh"]);
  expect(result.current.olderCursor).toBe("fresh-cursor");
  expect(onError).not.toHaveBeenCalled();
});
it("clears the old pagination cursor when the executor no longer supports turn pagination", async () => {
  let refreshing = false;
  const refetched: string[] = [];
  rpc.mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/resume") return { thread: { id: params.threadId } };
    if (method === "thread/turns/list") {
      if (!refreshing) return { data: [{ id: "cached", status: "completed" }], nextCursor: "old-cursor" };
      if (params.cursor) { refetched.push(params.cursor); throw Object.assign(new Error("Method not found"), { code: -32601 }); }
      return { data: [{ id: "new", status: "completed" }], nextCursor: "expired-cursor" };
    }
    if (method === "thread/read" && params.includeTurns) return { thread: { id: params.threadId, turns: [{ id: "cached", status: "completed" }, { id: "new", status: "completed" }] } };
    return { data: [], requests: [] };
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  expect(result.current.olderCursor).toBe("old-cursor");

  refreshing = true;
  act(() => { result.current.refresh(); });
  await settle();
  expect(refetched).toEqual(["expired-cursor"]);
  expect(result.current.thread?.turns.map((turn: Json) => turn.id)).toEqual(["cached", "new"]);
  expect(result.current.historyError).toBeFalsy();
  expect(result.current.olderCursor).toBeNull();
});

it.each([false, true])("keeps the cursor for the oldest displayed page when refreshing (retained prefix: %s)", async retainsPrefix => {
  let refreshing = false;
  const oldest = { id: "older-cached", status: "completed" };
  const cached = { id: "cached", status: "completed" };
  const newest = { id: "new", status: "completed" };
  rpc.mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/resume") return { thread: { id: params.threadId } };
    if (method === "thread/turns/list") {
      if (!refreshing) return { data: retainsPrefix ? [cached, oldest] : [cached], nextCursor: "old-cursor" };
      return { data: [newest, cached], nextCursor: "fresh-cursor" };
    }
    return { data: [], requests: [] };
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });

  refreshing = true;
  act(() => { result.current.refresh(); });
  await settle();
  expect(result.current.thread?.turns).toMatchObject(retainsPrefix ? [oldest, cached, newest] : [cached, newest]);
  expect(result.current.olderCursor).toBe(retainsPrefix ? "old-cursor" : "fresh-cursor");
});

it.each(["overlap", "disjoint", "empty"])("replaces cached turns when a refresh reaches the end of history (%s)", async shape => {
  let refreshing = false;
  const removed = { id: "removed", status: "completed" };
  const cached = { id: "cached", status: "completed" };
  const recent = { id: "recent", status: "completed" };
  const refetched: (string | undefined)[] = [];
  rpc.mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/resume") return { thread: { id: params.threadId } };
    if (method === "thread/turns/list") {
      if (!refreshing) return { data: [cached, removed], nextCursor: "old-cursor" };
      refetched.push(params.cursor);
      if (shape === "empty") return { data: [], nextCursor: null };
      if (!params.cursor) return { data: [recent], nextCursor: "tail" };
      return { data: shape === "overlap" ? [cached] : [], nextCursor: null };
    }
    return { data: [], requests: [] };
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  expect(result.current.olderCursor).toBe("old-cursor");

  refreshing = true;
  act(() => { result.current.refresh(); });
  await settle();
  expect(refetched).toEqual(shape === "empty" ? [undefined] : [undefined, "tail"]);
  expect(result.current.thread?.turns.map((turn: Json) => turn.id)).toEqual(shape === "overlap" ? ["cached", "recent"] : shape === "disjoint" ? ["recent"] : []);
  expect(result.current.olderCursor).toBeNull();
});

it("delegates sending to native code and ignores an older queue revision", async () => {
  rpc.mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/resume") return { thread: { id: params.threadId } };
    if (method === "thread/turns/list") return { data: [{ id: "previous", status: "completed", items: [] }] };
    return { data: [], requests: [] };
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  await act(async () => { expect(await result.current.send({ text: "hello", mentions: [] }, { model: "", effort: "" })).toBe(true); });
  expect(ipc.mock.calls.some(([method]) => method === "queue_enqueue")).toBe(true);
  expect(rpc.mock.calls.some(([, method]) => method === "turn/start")).toBe(false);
  act(() => {
    publishQueue({ revision: 3, queues: { [queueKey]: { ...threadQueue, items: [{ ...queuedItem, status: "failed" }], paused: "提交结果未知" } } });
    publishQueue({ revision: 2 });
  });
  expect(result.current.queue[0]?.status).toBe("failed");
  expect(result.current.queuePaused).toBe("提交结果未知");
});
it("uses the same session readiness for rendering and sending after a close", async () => {
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  expect(result.current.ready).toBe(true);

  const draft = { text: "继续", mentions: [] };
  await act(async () => {
    result.current.event(event("thread/closed", { threadId: "thread" }));
    expect(await result.current.send(draft, { model: "", effort: "" })).toBe(false);
  });
  expect(result.current.ready).toBe(false);
  expect(result.current.resumeError).toContain("会话已关闭");
  expect(ipc.mock.calls.filter(([method]) => method === "queue_enqueue")).toEqual([]);

  await act(async () => { await result.current.open("thread"); });
  expect(result.current.ready).toBe(true);
  await act(async () => { expect(await result.current.send(draft, { model: "", effort: "" })).toBe(true); });
});
it("does not let an in-flight resume reopen a closed session", async () => {
  const resume = deferred();
  const original = rpc.getMockImplementation()!;
  rpc.mockImplementation((...args) => args[1] === "thread/resume" ? resume.promise : original(...args));
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  let opening!: Promise<void>;
  act(() => { opening = result.current.open("thread"); });
  expect(result.current.opening).toBe(true);

  act(() => result.current.event(event("thread/closed", { threadId: "thread" })));
  await act(async () => { resume.resolve({ thread: { id: "thread" } }); await opening; });

  expect(result.current.ready).toBe(false);
  expect(result.current.opening).toBe(false);
  expect(result.current.resumeError).toContain("会话已关闭");
});
it("keeps a local draft usable when the Codex process exits", async () => {
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.create("/project", "", "local"); });
  expect(result.current.thread?.relayDraft).toBe(true);

  act(() => result.current.event(event("relay/codexExited")));
  expect(result.current.ready).toBe(true);
  await act(async () => {
    expect(await result.current.send({ text: "新会话", mentions: [] }, { model: "", effort: "" })).toBe(true);
  });
  expect(ipc.mock.calls.filter(([method]) => method === "queue_enqueue")).toHaveLength(1);
});
it("projects native queue pauses without sending a second pause for execution events", async () => {
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  act(() => { publishQueue({ revision: 1, queues: { [queueKey]: threadQueue } }); });
  act(() => {
    result.current.event(event("turn/completed", { threadId: "thread", turn: { id: "turn", status: "failed" } }));
    result.current.event(event("thread/closed", { threadId: "thread" }));
    result.current.event(event("relay/codexExited"));
  });
  expect(ipc.mock.calls.filter(([method]) => method === "queue_pause")).toEqual([]);
  expect(result.current.queuePaused).toBeUndefined();
  act(() => { publishQueue({ revision: 2, queues: { [queueKey]: { ...threadQueue, paused: "原生队列已暂停" } } }); });
  expect(result.current.queuePaused).toBe("原生队列已暂停");
});
it("retains the input when native enqueueing fails", async () => {
  const onError = vi.fn();
  const { result } = renderHook(() => useWorkbench("local", true, onError));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  ipc.mockImplementation(async (method: string) => {
    if (method === "queue_enqueue") throw new Error("无法保存待发消息");
    return emptySnapshot;
  });
  await act(async () => { expect(await result.current.send({ text: "保留草稿", mentions: [] }, { model: "", effort: "" })).toBe(false); });
  expect(result.current.queue).toEqual([]);
  expect(onError).toHaveBeenCalledWith("无法保存待发消息");
});
it("does not let a late enqueue response overwrite a newer queue event", async () => {
  const reply = deferred<NativeWorkbenchSnapshot>();
  ipc.mockImplementation(async (method: string) => method === "queue_enqueue" ? reply.promise : emptySnapshot);
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  await act(async () => {
    const sending = result.current.send(queuedItem.draft, { model: "", effort: "" });
    expect(await result.current.send(queuedItem.draft, { model: "", effort: "" })).toBe(false);
    publishQueue({ revision: 2 });
    reply.resolve({ ...emptySnapshot, revision: 1, queues: { [queueKey]: threadQueue } });
    expect(await sending).toBe(true);
  });
  expect(result.current.queue).toEqual([]);
  expect(ipc.mock.calls.filter(([method]) => method === "queue_enqueue")).toHaveLength(1);
});
it("applies the accepted plan mode after the source draft becomes a real thread", async () => {
  const reply = deferred<NativeWorkbenchSnapshot>();
  ipc.mockImplementation(async (method: string) => method === "queue_enqueue" ? reply.promise : emptySnapshot);
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.create("/project", "model", "local"); });
  const from = result.current.selected!;
  const draftKey = result.current.draftKey;
  let sending!: Promise<boolean>;
  act(() => {
    sending = result.current.send(queuedItem.draft, { model: "model", effort: "", collaborationMode: "plan", applyModeOnAccept: true });
  });
  const thread = { id: "created", relayDraft: false, relayDraftId: from, relayHistoryPending: true };
  await act(async () => {
    publishQueue({ revision: 2, created: { [draftKey]: { device: "local", from, thread, response: { model: "model" } } } });
  });
  expect(result.current.selected).toBe(thread.id);
  expect(result.current.draftKey).toBe(draftKey);
  await act(async () => {
    expect(await result.current.send(queuedItem.draft, { model: "model", effort: "" })).toBe(false);
    reply.resolve({ ...emptySnapshot, revision: 1 });
    expect(await sending).toBe(true);
  });
  expect(result.current.collaborationMode).toBe("plan");
  expect(ipc.mock.calls.filter(([method]) => method === "queue_enqueue")).toHaveLength(1);
});
it("inherits mode and service tier on fork without copying an explicit model choice", async () => {
  rpc.mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/resume") return { thread: { id: params.threadId }, serviceTier: "default" };
    if (method === "thread/fork") return { thread: { id: "forked" } };
    return { data: [], requests: [] };
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  act(() => { result.current.chooseComposerOptions({ collaborationMode: "plan", serviceTier: "fast", modelChoice: { model: "m", effort: "high" } }); });
  await act(async () => { await result.current.runCommand("thread/fork"); });

  expect(result.current.selected).toBe("forked");
  expect(result.current.collaborationMode).toBe("plan");
  expect(result.current.serviceTier).toBe("fast");
  expect(result.current.modelChoice).toBeUndefined();
});

it("orders draft saves, enqueue transitions and queue restores even after a failed save", async () => {
  const firstSave = deferred<void>();
  const enqueueReply = deferred<NativeWorkbenchSnapshot>();
  const restoreReply = deferred<QueuedMessage>();
  const failure = new Error("草稿保存失败");
  const next = { text: "新的草稿", mentions: [] };
  const transition = { key: queueKey, expected: queuedItem.draft, next };
  ipc.mockImplementation((method: string, args: Json) => {
    if (method === "save_draft") return args.draft === next ? Promise.resolve() : firstSave.promise.then(() => { throw failure; });
    if (method === "queue_enqueue") return enqueueReply.promise;
    if (method === "queue_remove") return restoreReply.promise;
    return Promise.resolve(emptySnapshot);
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.open("thread"); });
  ipc.mockClear();

  let saved!: Promise<unknown>;
  let sent!: Promise<boolean>;
  let restored!: ReturnType<typeof result.current.restoreQueued>;
  let updated!: Promise<void>;
  await act(async () => {
    saved = result.current.saveDraft(queueKey, queuedItem.draft, null).catch(error => error);
    sent = result.current.send(queuedItem.draft, { model: "", effort: "", draftTransition: transition });
    restored = result.current.restoreQueued(queuedItem.id, true);
    updated = result.current.saveDraft(queueKey, next, null);
  });
  expect(ipc.mock.calls.map(([method]) => method)).toEqual(["save_draft"]);

  await act(async () => { firstSave.resolve(); expect(await saved).toBe(failure); });
  expect(ipc.mock.calls.map(([method]) => method)).toEqual(["save_draft", "queue_enqueue"]);
  expect(ipc.mock.lastCall?.[1].draft).toBe(transition);

  await act(async () => { enqueueReply.resolve(emptySnapshot); expect(await sent).toBe(true); });
  expect(ipc.mock.lastCall).toEqual(["queue_remove", { key: queueKey, id: queuedItem.id, restoreDraft: queueKey }]);

  await act(async () => { restoreReply.resolve(queuedItem); expect(await restored).toBe(queuedItem.draft); await updated; });
  expect(ipc.mock.calls.map(([method]) => method)).toEqual(["save_draft", "queue_enqueue", "queue_remove", "save_draft"]);
});

it("restores the first draft snapshot and remaps the selected draft after native creation", async () => {
  const draftKey = JSON.stringify(["local", "draft"]);
  const draftThread = { id: "draft", cwd: "project", relayDraft: true, relayDraftId: "draft", relayHistoryPending: true, preview: queuedItem.draft.text };
  const queuedDraft = { ...threadQueue, threadId: "draft", thread: { ...draftThread, preview: "入队时的旧预览" } };
  ipc.mockResolvedValue({ ...emptySnapshot, drafts: { [draftKey]: queuedItem.draft }, draftThreads: { [draftKey]: draftThread }, queues: { [draftKey]: queuedDraft } });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  expect(result.current.restoredDrafts?.[draftKey]).toEqual(queuedItem.draft);
  await act(async () => { await result.current.open("draft"); });
  expect(result.current.thread?.relayDraft).toBe(true);
  expect(result.current.thread?.preview).toBe(queuedItem.draft.text);
  const thread = { ...draftThread, id: "thread", relayDraft: false };
  act(() => {
    publishQueue({ revision: 2, created: { [draftKey]: { device: "local", from: "draft", thread, response: { model: "m" } } } });
    publishQueue({ revision: 2 });
  });
  expect(result.current.selected).toBe("thread");
  expect(result.current.draftKey).toBe(draftKey);
  expect(result.current.permissions?.model).toBe("m");
  expect(result.current.restoredDrafts?.[draftKey]).toEqual(queuedItem.draft);
});
it("preserves the draft identity and sending options after the materialized conversation is evicted", async () => {
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  await act(async () => { await result.current.create("/project", "model", "local"); });
  const from = result.current.selected!;
  const draftKey = result.current.draftKey;
  const modelChoice = { model: "preferred-model", effort: "high" };
  act(() => { result.current.chooseComposerOptions({ modelChoice, collaborationMode: "plan" }); });
  const thread = { id: "created", relayDraft: false, relayDraftId: from, relayHistoryPending: false, preview: "仅存在于迁移快照中的预览" };
  act(() => { publishQueue({ revision: 1, created: { [draftKey]: { device: "local", from, thread, response: {} } } }); });
  expect(result.current.thread?.preview).toBe(thread.preview);
  expect(result.current.draftKey).toBe(draftKey);

  await act(async () => {
    const { open } = result.current;
    for (let i = 0; i < CACHE_MAX_THREADS; i++) await open(`other-${i}`);
    await open(thread.id);
  });
  expect(result.current.thread?.preview).toBeUndefined();
  expect(result.current.draftKey).toBe(draftKey);
  expect(result.current.modelChoice).toEqual(modelChoice);
  expect(result.current.collaborationMode).toBe("plan");
  await act(async () => { await result.current.open(from); });
  expect(result.current.selected).toBe(thread.id);
  expect(result.current.draftKey).toBe(draftKey);

  await act(async () => { expect(await result.current.send(queuedItem.draft, modelChoice)).toBe(true); });
  expect(ipc.mock.calls.find(([method]) => method === "queue_enqueue")?.[1].thread).toMatchObject({ id: thread.id, relayDraftId: from });
});

it("keeps selected and queued conversations and forgets metadata as soon as a cache entry is evicted", () => {
  const onEvicted = vi.fn();
  const { result } = renderHook(() => useConversationCache({
    selectedKey: () => "selected", queuedKeys: () => ["queued"], onEvicted,
  }));
  const cache = result.current;
  act(() => {
    cache.update(() => ({ selected: { id: "selected" }, queued: { id: "queued" }, old: { id: "old" } }));
    const checkpoint = cache.checkpoint();
    cache.receive("old", "old", { method: "turn/started", params: { turn: { id: "older-turn", items: [] } } });
    expect(cache.turnsSince("old", checkpoint)).toEqual(new Set(["older-turn"]));
    cache.flush();
    expect(cache.read("old")?.turns[0].id).toBe("older-turn");
    for (let index = 0; index < CACHE_MAX_THREADS - 2; index++) {
      const id = `recent-${index}`;
      cache.update(previous => ({ ...previous, [id]: { id } }));
    }
    expect(cache.read("old")).toBeUndefined();
    expect(cache.turnsSince("old", checkpoint).size).toBe(0);
  });
  expect(onEvicted.mock.calls).toEqual([[["old"]]]);
  expect(result.current.threads).toMatchObject({ selected: { id: "selected" }, queued: { id: "queued" } });
  expect(Object.keys(result.current.threads)).toHaveLength(CACHE_MAX_THREADS);
});
it("merges queued deltas before completing a history read", async () => {
  const history = deferred();
  rpc.mockImplementation(async (_device: string, method: string, params: Json) => {
    if (method === "thread/resume") return { thread: { id: params.threadId } };
    if (method === "thread/turns/list") return history.promise;
    return { data: [], requests: [] };
  });
  const { result } = renderHook(() => useWorkbench("local", true, vi.fn()));
  await settle();
  let opening!: Promise<void>;
  act(() => { opening = result.current.open("thread"); });
  await settle();
  await act(async () => {
    result.current.event(event("item/agentMessage/delta", { threadId: "thread", turnId: "turn", itemId: "reply", delta: "hello world" }));
    history.resolve({ data: [{ id: "turn", status: "inProgress", items: [{ id: "reply", text: "hello" }] }] });
    await opening;
  });
  expect(result.current.thread?.turns[0].items[0].text).toBe("hello world");
});
