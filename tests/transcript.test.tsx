import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Transcript } from "../src/Transcript";
afterEach(cleanup);
it("mounts completed process content only when expanded", () => {
  Element.prototype.scrollIntoView = vi.fn();
  const thread = { id: "thread", turns: [{ id: "turn", status: "completed", items: [
    { id: "cmd", type: "commandExecution", command: "build", aggregatedOutput: "large command output" },
    { id: "reply", type: "agentMessage", phase: "final_answer", text: "已完成" },
  ] }] };
  const { container, getByText, queryByText } = render(<Transcript conversationKey='["local","thread"]' scrollPositions={new Map()} thread={thread} running={false} older={() => {}} hasOlder={false} loading={false} />);
  expect(queryByText("large command output")).toBeNull();
  const details = container.querySelector(".turn-process") as HTMLDetailsElement;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  expect(getByText("large command output")).toBeTruthy();
});

it("restores scroll positions separately for devices with the same thread ID", () => {
  const jumpToEnd = vi.fn();
  Element.prototype.scrollIntoView = jumpToEnd;
  const thread = { id: "same", turns: [] };
  const positions = new Map<string, number>();
  const view = (device: string) => <Transcript conversationKey={JSON.stringify([device, thread.id])} scrollPositions={positions} thread={thread} running={false} older={() => {}} hasOlder={false} loading={false} />;
  const { container, rerender, queryByRole } = render(view("first"));
  const scroll = container.querySelector<HTMLElement>(".transcript")!;
  Object.defineProperties(scroll, { scrollHeight: { value: 1000 }, clientHeight: { value: 300 } });
  scroll.scrollTop = 180;
  fireEvent.scroll(scroll);
  expect(queryByRole("button", { name: "回到最新消息" })).toBeTruthy();

  jumpToEnd.mockClear();
  rerender(view("second"));
  expect(jumpToEnd).toHaveBeenCalledOnce();
  expect(queryByRole("button", { name: "回到最新消息" })).toBeNull();
  scroll.scrollTop = 420;
  fireEvent.scroll(scroll);

  rerender(view("first"));
  expect(scroll.scrollTop).toBe(180);
  rerender(view("second"));
  expect(scroll.scrollTop).toBe(420);

  rerender(<></>);
  rerender(view("first"));
  expect(container.querySelector<HTMLElement>(".transcript")?.scrollTop).toBe(180);
});

it("keeps a saved position while the opening transcript is still too short", () => {
  Element.prototype.scrollIntoView = vi.fn();
  const key = '["local","thread"]';
  const positions = new Map([[key, 450]]);
  const view = (id: string, loading: boolean) => <Transcript conversationKey={JSON.stringify(["local", id])} scrollPositions={positions} thread={{ id, turns: [] }} running={false} older={() => {}} hasOlder={false} loading={loading} />;
  const { container, rerender, queryByRole } = render(view("other", false));
  const scroll = container.querySelector<HTMLElement>(".transcript")!;
  let height = 400;
  let top = 0;
  Object.defineProperties(scroll, {
    scrollHeight: { get: () => height },
    clientHeight: { value: 300 },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, height - 300)); } },
  });

  rerender(view("thread", true));
  scroll.scrollTop = 100;
  fireEvent.scroll(scroll);
  height = 1000;
  rerender(view("thread", false));

  expect(scroll.scrollTop).toBe(450);
  expect(queryByRole("button", { name: "回到最新消息" })).toBeTruthy();
});

it("does not apply an unfinished page's scroll anchor to the next conversation", () => {
  Element.prototype.scrollIntoView = vi.fn();
  const older = vi.fn();
  const positions = new Map<string, number>();
  const view = (id: string, loading = false) => <Transcript conversationKey={JSON.stringify(["local", id])} scrollPositions={positions} thread={{ id, turns: [] }} running={false} older={older} hasOlder loading={loading} />;
  const { container, getByRole, rerender } = render(view("second"));
  const scroll = container.querySelector<HTMLElement>(".transcript")!;
  let height = 1000;
  Object.defineProperties(scroll, { scrollHeight: { get: () => height }, clientHeight: { value: 300 } });
  scroll.scrollTop = 120;
  fireEvent.scroll(scroll);

  rerender(view("first"));
  scroll.scrollTop = 200;
  fireEvent.scroll(scroll);
  fireEvent.click(getByRole("button", { name: "加载更早的回合" }));
  expect(older).toHaveBeenCalledOnce();
  rerender(view("first", true));
  height = 1500;
  rerender(view("second", true));
  expect(scroll.scrollTop).toBe(120);
  rerender(view("second"));
  expect(scroll.scrollTop).toBe(120);

  fireEvent.click(getByRole("button", { name: "加载更早的回合" }));
  rerender(view("second", true));
  height = 1800;
  rerender(view("second"));
  expect(scroll.scrollTop).toBe(420);
});
