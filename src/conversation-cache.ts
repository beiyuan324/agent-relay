import { useCallback, useEffect, useRef, useState } from "react";
import type { Json } from "./relay-types";
import { applyEvent, pruneCache, retainedBytes } from "./workbench-state";

type Conversations = Readonly<Record<string, Json>>;
const maxPendingEvents = 512;
const maxPendingBytes = 2 * 1024 * 1024;
const maxRecentTurns = 512;
const flushDelayMs = 100;

interface BatchEvent { key: string; threadId: string; event: Json; receivedAt: number }

export function useConversationCache(context: {
  selectedKey: () => string | null;
  queuedKeys: () => string[];
  onEvicted: (keys: string[]) => void;
}) {
  const [threads, render] = useState<Conversations>({});
  const current = useRef(threads);
  const latestContext = useRef(context); latestContext.current = context;
  const access = useRef(new Map<string, number>());
  const accessClock = useRef(0);
  const updatedTurns = useRef(new Map<string, Map<string, number>>());
  const turnClock = useRef(0);
  const pending = useRef<{ events: BatchEvent[]; bytes: number }>({ events: [], bytes: 0 });
  const scheduled = useRef<{ frame: number; timer: number } | null>(null);

  const read = useCallback((key: string): Json | undefined => current.current[key], []);
  const update = useCallback((change: (previous: Conversations) => Conversations) => {
    const previous = current.current, next = change(previous);
    const selected = latestContext.current.selectedKey();
    const protectedKeys = new Set(latestContext.current.queuedKeys());
    if (selected) protectedKeys.add(selected);
    for (const [key, thread] of Object.entries(next)) {
      if (thread !== previous[key] || key === selected) access.current.set(key, ++accessClock.current);
    }
    const snapshot = pruneCache(next, protectedKeys, access.current);
    current.current = snapshot;
    render(snapshot);

    const evicted: string[] = [];
    for (const key of access.current.keys()) {
      if (snapshot[key]) continue;
      access.current.delete(key);
      updatedTurns.current.delete(key);
      evicted.push(key);
    }
    if (evicted.length) latestContext.current.onEvicted(evicted);
  }, []);

  const clearBatch = useCallback(() => {
    if (scheduled.current) {
      window.cancelAnimationFrame(scheduled.current.frame);
      window.clearTimeout(scheduled.current.timer);
      scheduled.current = null;
    }
    pending.current = { events: [], bytes: 0 };
  }, []);

  const flush = useCallback(() => {
    const { events } = pending.current;
    clearBatch();
    if (!events.length) return;
    const selected = latestContext.current.selectedKey();
    update(previous => {
      const next = { ...previous };
      for (const { key, threadId, event, receivedAt } of events) {
        if (!next[key] && key !== selected) continue;
        next[key] = applyEvent(next[key] || { id: threadId, turns: [] }, event, receivedAt);
      }
      return next;
    });
  }, [clearBatch, update]);

  const receive = useCallback((key: string, threadId: string, event: Json) => {
    if (!read(key) && key !== latestContext.current.selectedKey()) return;
    const turnId = event.params?.turnId || event.params?.turn?.id;
    if (turnId) {
      let turns = updatedTurns.current.get(key);
      if (!turns) {
        turns = new Map();
        updatedTurns.current.set(key, turns);
      }
      // 只有最新更新的回合才能影响正在读入的历史，不必保留或重放原始事件。
      turns.delete(turnId);
      turns.set(turnId, ++turnClock.current);
      if (turns.size > maxRecentTurns) turns.delete(turns.keys().next().value!);
    }
    const batch = pending.current;
    batch.events.push({ key, threadId, event, receivedAt: Date.now() });
    batch.bytes += retainedBytes(event);
    if (batch.events.length >= maxPendingEvents || batch.bytes >= maxPendingBytes) flush();
    else if (!scheduled.current) {
      scheduled.current = { frame: window.requestAnimationFrame(flush), timer: window.setTimeout(flush, flushDelayMs) };
    }
  }, [flush, read]);

  useEffect(() => clearBatch, [clearBatch]);

  const checkpoint = useCallback(() => turnClock.current, []);
  const turnsSince = useCallback((key: string, since: number) => {
    const touched = new Set<string>();
    for (const [id, version] of updatedTurns.current.get(key) ?? []) if (version > since) touched.add(id);
    return touched;
  }, []);
  return { threads, read, update, receive, flush, checkpoint, turnsSince };
}
