import { useCallback, useEffect, useRef, useState } from "react";
import { message } from "./presentation";
import { command, native, subscribeEvent } from "./api";
import type { Json } from "./relay-types";
import { referenceInput, type ComposerDraft } from "./mentions";
import type { CollaborationMode } from "./slash-commands";
import { deviceKey } from "./workbench-state";

export interface QueuedMessage {
  id: string;
  draft: ComposerDraft;
  input: Json[];
  model: string;
  effort: string;
  collaborationMode?: CollaborationMode;
  serviceTier?: string;
  status: "queued" | "sending" | "failed";
  error?: string;
}

interface QueueThread {
  id: string;
  cwd?: string;
  projectId?: string;
  relayDraft?: boolean;
  relayDraftId?: string;
  relayModel?: string;
  relayHistoryPending?: boolean;
}

export interface NativeWorkbenchSnapshot {
  revision: number;
  queues: Readonly<Record<string, { device: string; threadId: string; thread: QueueThread; items: QueuedMessage[]; paused?: string }>>;
  drafts: Record<string, ComposerDraft>;
  draftThreads: Record<string, Json>;
  created: Record<string, { device: string; from: string; thread: QueueThread & Json; response: Json }>;
}

export interface DraftTransition {
  key: string;
  expected: ComposerDraft;
  next: ComposerDraft;
}

const emptyQueues: NativeWorkbenchSnapshot["queues"] = {};

export function useNativeWorkbench(project: (snapshot: NativeWorkbenchSnapshot, first: boolean) => void, onError: (error: string) => void) {
  const current = useRef<Pick<NativeWorkbenchSnapshot, "revision" | "queues"> | null>(null);
  const callbacks = useRef({ project, onError });
  callbacks.current = { project, onError };
  const pendingEnqueues = useRef(new Set<string>());
  const draftWrites = useRef(Promise.resolve());
  const orderDraftWrite = useCallback(<T>(write: () => Promise<T>) => {
    const result = draftWrites.current.then(write);
    draftWrites.current = result.then(() => undefined, () => undefined);
    return result;
  }, []);
  const saveDraft = useCallback((key: string, draft: ComposerDraft, thread: Json | null) =>
    orderDraftWrite(() => command<void>("save_draft", { key, draft, thread })), [orderDraftWrite]);
  const [projection, setProjection] = useState<{ queues: NativeWorkbenchSnapshot["queues"]; restoredDrafts: NativeWorkbenchSnapshot["drafts"] | null }>({ queues: emptyQueues, restoredDrafts: null });
  const getQueues = useCallback(() => current.current?.queues ?? emptyQueues, []);
  const acceptSnapshot = useCallback((snapshot: NativeWorkbenchSnapshot) => {
    const previous = current.current;
    if (previous && snapshot.revision <= previous.revision) return;
    current.current = { revision: snapshot.revision, queues: snapshot.queues };
    setProjection(view => ({ queues: snapshot.queues, restoredDrafts: view.restoredDrafts ?? snapshot.drafts }));
    callbacks.current.project(snapshot, previous === null);
  }, []);

  useEffect(() => {
    if (!native) return;
    let stopped = false;
    let dispose: (() => void) | undefined;
    const report = (error: unknown) => { if (!stopped) callbacks.current.onError(message(error)); };
    const accept = (snapshot: NativeWorkbenchSnapshot) => { if (!stopped) acceptSnapshot(snapshot); };
    const refresh = () => { void command<NativeWorkbenchSnapshot>("workbench_snapshot").then(accept).catch(report); };
    void subscribeEvent("relay:queue", accept).then(unlisten => {
      if (stopped) { unlisten(); return; }
      dispose = unlisten;
      refresh();
    }).catch(report);
    const visible = () => { if (document.visibilityState === "visible") refresh(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", visible);
    return () => {
      stopped = true;
      dispose?.();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [acceptSnapshot]);

  const enqueue = async (device: string, thread: QueueThread, options: Pick<QueuedMessage, "draft" | "model" | "effort" | "collaborationMode" | "serviceTier">, draft?: DraftTransition) => {
    const draftKey = deviceKey(device, thread.relayDraftId || thread.id);
    if (pendingEnqueues.current.has(draftKey)) return false;
    pendingEnqueues.current.add(draftKey);
    try {
      const item: QueuedMessage = { ...options, id: crypto.randomUUID(), input: referenceInput(options.draft), status: "queued" };
      const write = () => command<NativeWorkbenchSnapshot>("queue_enqueue", { device, thread, draft, item });
      acceptSnapshot(await (draft ? orderDraftWrite(write) : write()));
      return true;
    } catch (error) {
      callbacks.current.onError(message(error));
      return false;
    } finally {
      pendingEnqueues.current.delete(draftKey);
    }
  };
  const remove = async (key: string, id: string, restoreDraft?: string) => {
    try {
      const write = () => command<QueuedMessage>("queue_remove", { key, id, restoreDraft });
      return await (restoreDraft === undefined ? write() : orderDraftWrite(write));
    } catch (error) { callbacks.current.onError(message(error)); }
  };
  const pause = useCallback((key: string, reason: string) => {
    if (!getQueues()[key]?.items.length) return;
    void command("queue_pause", { key, reason }).catch(error => callbacks.current.onError(message(error)));
  }, [getQueues]);
  const resume = (key: string, retry?: string) => {
    void command("queue_resume", { key, retry: retry || null }).catch(error => callbacks.current.onError(message(error)));
  };

  return { ...projection, getQueues, saveDraft, enqueue, remove, pause, resume };
}
