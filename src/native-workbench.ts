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

export interface DraftWrite {
  before: Promise<void>;
  transition: { key: string; expected: ComposerDraft; next: ComposerDraft };
}

const emptyQueues: NativeWorkbenchSnapshot["queues"] = {};

export function saveDraft(key: string, draft: ComposerDraft, thread: Json | null) {
  return command<void>("save_draft", { key, draft, thread });
}

export function useNativeWorkbench(project: (snapshot: NativeWorkbenchSnapshot, first: boolean) => void, onError: (error: string) => void) {
  const current = useRef<Pick<NativeWorkbenchSnapshot, "revision" | "queues"> | null>(null);
  const callbacks = useRef({ project, onError });
  callbacks.current = { project, onError };
  const pendingEnqueues = useRef(new Set<string>());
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

  const enqueue = async (device: string, thread: QueueThread, options: Pick<QueuedMessage, "draft" | "model" | "effort" | "collaborationMode" | "serviceTier">, draftWrite?: DraftWrite) => {
    const draftKey = deviceKey(device, thread.relayDraftId || thread.id);
    if (pendingEnqueues.current.has(draftKey)) return false;
    pendingEnqueues.current.add(draftKey);
    try {
      if (draftWrite) await draftWrite.before;
      const item: QueuedMessage = { ...options, id: crypto.randomUUID(), input: referenceInput(options.draft), status: "queued" };
      acceptSnapshot(await command<NativeWorkbenchSnapshot>("queue_enqueue", { device, thread, draft: draftWrite?.transition, item }));
      return true;
    } catch (error) {
      callbacks.current.onError(message(error));
      return false;
    } finally {
      pendingEnqueues.current.delete(draftKey);
    }
  };
  const remove = async (key: string, id: string, restore?: { key: string; before: Promise<void> }) => {
    try {
      if (restore) await restore.before;
      return await command<QueuedMessage>("queue_remove", { key, id, restoreDraft: restore?.key });
    } catch (error) { callbacks.current.onError(message(error)); }
  };
  const pause = useCallback((key: string, reason: string) => {
    if (!getQueues()[key]?.items.length) return;
    void command("queue_pause", { key, reason }).catch(error => callbacks.current.onError(message(error)));
  }, [getQueues]);
  const resume = (key: string, retry?: string) => {
    void command("queue_resume", { key, retry: retry || null }).catch(error => callbacks.current.onError(message(error)));
  };

  return { ...projection, getQueues, enqueue, remove, pause, resume };
}
