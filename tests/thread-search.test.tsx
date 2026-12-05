import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThreadSearch } from "../src/ThreadSearch";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("../src/api", () => ({ call: rpc }));

beforeEach(() => {
  rpc.mockReset();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function dialog() {
  return render(<ThreadSearch device="local" deviceName="本机" initialTerm="结果" close={vi.fn()} select={vi.fn()} />);
}

const match = (id: string) => ({ thread: { id, name: id }, snippet: "正文" });

it("keeps results from the last page of a cursor cycle and retries from the first page", async () => {
  rpc.mockResolvedValueOnce({ data: [match("第一批")], nextCursor: "a" });
  rpc.mockResolvedValueOnce({ data: [match("第二批")], nextCursor: "b" });
  rpc.mockResolvedValueOnce({ data: [match("第三批")], nextCursor: "a" });
  rpc.mockResolvedValueOnce({ data: [match("重新搜索")], nextCursor: null });
  const view = dialog();

  await view.findByText("第一批");
  fireEvent.click(view.getByRole("button", { name: "加载更多结果" }));
  await view.findByText("第二批");
  fireEvent.click(view.getByRole("button", { name: "加载更多结果" }));
  await view.findByRole("alert");
  expect(view.getByText("第三批")).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "重试搜索" }));
  await view.findByText("重新搜索");
  expect(view.queryByText("第一批")).toBeNull();
  expect(rpc.mock.calls.map(([, , params]) => params.cursor)).toEqual([null, "a", "b", null]);
});

it("starts a fresh search when the same text is explicitly submitted again", async () => {
  rpc.mockResolvedValueOnce({ data: [match("原结果")], nextCursor: "old" });
  rpc.mockResolvedValueOnce({ data: [match("新结果")], nextCursor: null });
  const view = dialog();

  await view.findByText("原结果");
  fireEvent.click(view.getByRole("button", { name: "搜索", exact: true }));
  await view.findByText("新结果");
  expect(view.queryByText("原结果")).toBeNull();
  expect(rpc.mock.calls.map(([, method, params]) => [method, params.searchTerm, params.cursor]))
    .toEqual([["thread/search", "结果", null], ["thread/search", "结果", null]]);
});

it("passes the selected occurrence to history navigation with the archive scope", async () => {
  const thread = { id: "thread", name: "归档会话", historyMode: "paginated" };
  const hit = { turnId: "turn", itemId: "item", turnCursor: "history-cursor", snippet: "匹配消息" };
  rpc.mockResolvedValueOnce({ data: [], nextCursor: null });
  rpc.mockResolvedValueOnce({ data: [{ thread, snippet: "正文" }], nextCursor: null });
  rpc.mockResolvedValueOnce({ data: [hit], nextCursor: null });
  const select = vi.fn();
  const view = render(<ThreadSearch device="peer" deviceName="执行端" initialTerm="结果" close={vi.fn()} select={select} />);

  await view.findByText("没有找到匹配的会话。");
  fireEvent.click(view.getByRole("checkbox", { name: "在已归档会话中搜索" }));
  fireEvent.click(await view.findByRole("button", { name: /归档会话/ }));
  fireEvent.click(await view.findByRole("button", { name: "匹配消息" }));
  expect(rpc).toHaveBeenNthCalledWith(2, "peer", "thread/search", { searchTerm: "结果", archived: true, cursor: null, limit: 20 });
  expect(rpc).toHaveBeenNthCalledWith(3, "peer", "thread/searchOccurrences", { threadId: thread.id, searchTerm: "结果", cursor: null, limit: 20 });
  expect(select).toHaveBeenCalledExactlyOnceWith(thread, true, hit);
});

it("retries a transient request error on the page that failed", async () => {
  rpc.mockResolvedValueOnce({ data: [match("第一页")], nextCursor: "next" });
  rpc.mockRejectedValueOnce(new Error("连接中断"));
  rpc.mockResolvedValueOnce({ data: [match("第二页")], nextCursor: null });
  const view = dialog();

  await view.findByText("第一页");
  fireEvent.click(view.getByRole("button", { name: "加载更多结果" }));
  await view.findByRole("alert");
  fireEvent.click(view.getByRole("button", { name: "重试搜索" }));
  await view.findByText("第二页");
  expect(view.getByText("第一页")).toBeTruthy();
  expect(rpc.mock.calls.map(([, , params]) => params.cursor)).toEqual([null, "next", "next"]);
});
