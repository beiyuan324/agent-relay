import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { call } from "./api";
import { message } from "./presentation";
import type { Json } from "./relay-types";

interface ThreadListOptions {
  device: string;
  enabled: boolean;
  archived: boolean;
  term: string;
  revision: number;
  project: (device: string, rows: Json[], term: string, archived: boolean) => Json[];
  onError?: (error: string) => void;
}

export function useThreadList({ device, enabled, archived, term, revision, project, onError }: ThreadListOptions) {
  const [rows, updateRows] = useState<Json[]>([]);
  const [next, setNext] = useState<{ cursor: string; load: () => Promise<void> } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const callbacks = useRef({ project, onError });
  callbacks.current = { project, onError };
  const lifecycle = useRef<{ stop: () => void; retry: () => Promise<void> } | null>(null);

  // 查询条件提交后立即撤销旧分页，再等待防抖计时。
  useLayoutEffect(() => {
    setNext(null);
    setError("");
    setLoading(enabled);
    if (!enabled) return;
    let stopped = false;
    let fetching = false;
    const load = async (cursor: string | null) => {
      if (stopped || fetching) return;
      fetching = true;
      if (!cursor) setNext(null);
      setLoading(true);
      setError("");
      try {
        const result = await call(device, "thread/list", {
          cursor, limit: 40, sortKey: "updated_at", archived, ...(term ? { searchTerm: term } : {}),
        });
        if (stopped) return;
        const data: Json[] = (result.data || []).map((row: Json) => ({ ...row, relayArchived: archived }));
        const pending = callbacks.current.project(device, data, term, archived);
        updateRows(previous => {
          const listed = cursor ? [...previous, ...data.filter(row => !previous.some(thread => thread.id === row.id))] : data;
          return [...pending, ...listed.filter(row => !pending.some(thread => thread.id === row.id))];
        });
        const nextCursor = result.nextCursor || null;
        setNext(nextCursor ? { cursor: nextCursor, load: () => load(nextCursor) } : null);
      } catch (failure) {
        if (!stopped) {
          const detail = message(failure);
          setError(detail);
          callbacks.current.onError?.(detail);
        }
      } finally {
        fetching = false;
        if (!stopped) setLoading(false);
      }
    };
    const timer = window.setTimeout(() => { void load(null); }, 250);
    const stop = () => { stopped = true; window.clearTimeout(timer); };
    lifecycle.current = { stop, retry: () => { window.clearTimeout(timer); return load(null); } };
    return () => { stop(); lifecycle.current = null; };
  }, [device, enabled, archived, term, revision]);

  const invalidate = useCallback(() => { lifecycle.current?.stop(); }, []);
  const retry = useCallback(async () => { await lifecycle.current?.retry(); }, []);
  const loadMore = async () => { await next?.load(); };
  return { rows, updateRows, nextCursor: next?.cursor ?? null, loading, error, loadMore, retry, invalidate };
}
