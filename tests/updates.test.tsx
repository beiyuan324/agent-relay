import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useUpdates, type UpdateStatus } from "../src/updates";

const { command, subscribe } = vi.hoisted(() => ({ command: vi.fn(), subscribe: vi.fn() }));
vi.mock("../src/api", () => ({ native: true, command, subscribeEvent: subscribe }));

const ready: UpdateStatus = {
  revision: 1, phase: "upToDate", currentVersion: "0.1.6",
  version: null, notes: null, downloaded: 0, total: null, lastChecked: null, error: null,
};

beforeEach(() => {
  vi.useFakeTimers();
  command.mockReset();
  subscribe.mockReset();
  subscribe.mockResolvedValue(vi.fn());
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("keeps automatic update checks after the initial status read fails", async () => {
  command.mockRejectedValueOnce(new Error("更新状态暂时不可用")).mockResolvedValueOnce(ready);
  const { result } = renderHook(useUpdates);
  await act(async () => {});
  expect(result.current.error).toBe("更新状态暂时不可用");

  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(command.mock.calls).toEqual([["update_status"], ["check_for_updates"]]);
  expect(result.current.status).toEqual(ready);
  expect(result.current.error).toBeNull();
});

it("lets native update events received during the status read prevent an automatic check", async () => {
  let publish!: (status: UpdateStatus) => void;
  subscribe.mockImplementation(async (_event, receive) => {
    publish = receive;
    return vi.fn();
  });
  let resolve!: (status: UpdateStatus) => void;
  command.mockReturnValueOnce(new Promise<UpdateStatus>(done => { resolve = done; })).mockResolvedValue(ready);
  const { result } = renderHook(useUpdates);
  await act(async () => {});
  const downloading = { ...ready, revision: 2, phase: "downloading" as const };
  await act(async () => {
    publish(downloading);
    resolve(ready);
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(result.current.status).toEqual(downloading);
  expect(command.mock.calls).toEqual([["update_status"]]);
});
