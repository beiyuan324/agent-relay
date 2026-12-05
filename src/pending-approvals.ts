import { useCallback, useEffect, useRef, useState } from "react";
import { call } from "./api";
import { message } from "./presentation";
import type { Json } from "./relay-types";

type PendingApprovals = { requests: Json[]; loading: boolean; error?: string };

export function usePendingApprovals(reachable: ReadonlySet<string>) {
  const [devices, setDevices] = useState<Partial<Record<string, PendingApprovals>>>({});
  const inFlight = useRef(new Map<string, Map<string, Json | undefined>>());
  const available = useRef(reachable);
  available.current = reachable;

  const invalidate = useCallback((target: string) => {
    inFlight.current.delete(target);
    setDevices(previous => {
      if (!Object.hasOwn(previous, target)) return previous;
      const next = { ...previous };
      delete next[target];
      return next;
    });
  }, []);
  const previouslyReachable = useRef(reachable);
  useEffect(() => {
    for (const target of previouslyReachable.current) {
      if (!reachable.has(target)) invalidate(target);
    }
    previouslyReachable.current = reachable;
  }, [reachable, invalidate]);

  const update = useCallback((target: string, id: string, request?: Json) => {
    if (!available.current.has(target)) return;
    inFlight.current.get(target)?.set(id, request);
    setDevices(previous => {
      const entry = previous[target];
      const requests = (entry?.requests ?? []).filter(row => String(row.id) !== id);
      if (request) requests.push(request);
      return { ...previous, [target]: { ...entry, loading: entry?.loading ?? false, requests } };
    });
  }, []);

  const refresh = useCallback(async (target: string) => {
    if (!available.current.has(target) || inFlight.current.has(target)) return;
    const changes = new Map<string, Json | undefined>();
    inFlight.current.set(target, changes);
    const current = () => inFlight.current.get(target) === changes && available.current.has(target);
    setDevices(previous => ({ ...previous, [target]: { requests: previous[target]?.requests ?? [], loading: true } }));
    try {
      const result = await call(target, "relay/pending");
      if (!current()) return;
      const requests = new Map<string, Json>((result.requests ?? []).map((request: Json) => [String(request.id), request]));
      for (const [id, request] of changes) {
        if (request) requests.set(id, request);
        else requests.delete(id);
      }
      setDevices(previous => ({ ...previous, [target]: { requests: [...requests.values()], loading: false } }));
    } catch (error) {
      if (current()) setDevices(previous => ({
        ...previous, [target]: { requests: previous[target]?.requests ?? [], loading: false, error: message(error) },
      }));
    } finally {
      if (inFlight.current.get(target) === changes) inFlight.current.delete(target);
    }
  }, []);
  const refreshAll = useCallback(() => {
    for (const target of available.current) void refresh(target);
  }, [refresh]);

  return { devices, update, invalidate, refresh, refreshAll };
}
