import { useCallback, useEffect, useRef, useState } from "react";
import { message } from "./presentation";
import { call } from "./api";
import type { CollaborationMode, ComposerModelChoice, Json, MessageOptions, RelayEvent } from "./relay-types";
import { referenceInput, type ComposerDraft } from "./mentions";
import { useNativeWorkbench, type DraftTransition, type NativeWorkbenchSnapshot } from "./native-workbench";
import { isThreadApproval } from "./approvals";
import { useProjectCatalog } from "./project-catalog";
import { useThreadList } from "./thread-list";
import { mergeHistoryItems, readItemOutput, readSearchHit, readThreadHistory, readTurnItems, readTurnPage, type SearchHit } from "./thread-history";
import { readModelCatalog } from "./executor-catalog";
import { useConversationCache } from "./conversation-cache";
import { deviceKey as keyOf, mergeLive, mergeApprovals, type ApprovalUpdate } from "./workbench-state";
export { applyEvent } from "./workbench-state";

interface ComposerOptions {
  modelChoice?: ComposerModelChoice;
  // null 保留待发消息原先省略的选项，后续接续会话不会用主机设置补上。
  collaborationMode?: CollaborationMode | null;
  serviceTier?: string | null;
}

type Session = { ready: boolean; resumeError?: string; historyError?: string };
type CommandLock = { token: symbol; label: string; phase: "reply" | "startingTurn" | "runningTurn"; turnId?: string };

const conflictingTurnIds = (active?: string, completed?: string) =>
  active !== undefined && completed !== undefined && active !== completed;

export function useWorkbench(device: string, available: boolean, onError: (error: string) => void, availableDevices?: ReadonlySet<string>) {
  const [archiveExpanded, setArchiveExpanded] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState<Record<string, boolean>>({});
  const archiveMutations = useRef(new Set<string>());
  const archiveFlags = useRef<Record<string, boolean>>({});
  const [listRevision, setListRevision] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [sessions, renderSessions] = useState(new Map<string, Session>());
  const currentSessions = useRef(sessions);
  const updateSessions = useCallback((change: (next: Map<string, Session>) => void) => {
    const next = new Map(currentSessions.current);
    change(next);
    currentSessions.current = next;
    renderSessions(next);
  }, []);
  const newThreads = useRef<Record<string, Json>>({});
  // 原生迁移记录的两个索引。历史缓存可以独立淘汰，草稿归属仍然有效。
  const { current: migrations } = useRef({ threadIdsByDraft: new Map<string, string>(), draftIdsByThread: new Map<string, string>() });
  const draftKeyFor = useCallback((device: string, id: string) => {
    const key = keyOf(device, id);
    const draftId = migrations.draftIdsByThread.get(key);
    return draftId === undefined ? key : keyOf(device, draftId);
  }, [migrations]);
  const pendingEnqueues = useRef(new Map<string, { modeOnAccept?: CollaborationMode }>());
  const [composerOptions, setComposerOptions] = useState<Record<string, ComposerOptions>>({});
  const updateComposerOptions = (key: string, options: ComposerOptions) => {
    setComposerOptions(previous => ({ ...previous, [key]: { ...previous[key], ...options } }));
  };
  const chooseComposerOptions = (key: string, options: ComposerOptions) => {
    if (options.collaborationMode !== undefined) {
      const pending = pendingEnqueues.current.get(key);
      if (pending) pending.modeOnAccept = undefined;
    }
    updateComposerOptions(key, options);
  };
  const [models, setModels] = useState<Json[]>([]);
  const [executor, setExecutor] = useState<{ device: string; environment: Json } | null>(null);
  const environment = executor?.device === device ? executor.environment : null;
  const [historyView, setHistoryView] = useState({ summary: false, deferOutput: false });
  const [historyHit, setHistoryHit] = useState<(SearchHit & { key: string }) | null>(null);
  const historyHitKey = useRef<string | null>(null);
  const steeringRequests = useRef(new Set<string>());
  const [, setSteeringRevision] = useState(0);
  const [permissions, setPermissions] = useState<Json | null>(null);
  const [commandState, setCommandState] = useState<Partial<Record<string, CommandLock>>>({});
  const commandLocks = useRef(commandState);
  const goalVersions = useRef<Record<string, number>>({});
  const goalReads = useRef(new Map<string, { session: Session; version: number; promise: Promise<Json> }>());
  const updateCommand = useCallback((key: string, lock?: CommandLock) => {
    if (!lock && !commandLocks.current[key]) return;
    const next = { ...commandLocks.current };
    if (lock) next[key] = lock;
    else delete next[key];
    commandLocks.current = next;
    setCommandState(next);
  }, []);
  const [requests, setRequests] = useState<Record<string, Json[]>>({});
  const [search, setSearch] = useState("");
  const [opening, setOpening] = useState(false);

  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [environmentRevision, setEnvironmentRevision] = useState(0);
  const { catalog: projectCatalog, loading: projectsLoading, error: projectsError, refresh: refreshProjects } = useProjectCatalog(device, available);
  const refreshTargets = useRef(new Set<string>());
  const active = useRef({ device, selected, available, archiveExpanded });
  active.current = { device, selected, available, archiveExpanded };
  const approvalUpdates = useRef<Record<string, Map<string, ApprovalUpdate>>>({});
  const sequence = useRef(0);
  const selection = useRef<Record<string, { id: string; archived: boolean }>>({});
  const previousDevice = useRef(device);
  const openEpoch = useRef(0);
  const olderRead = useRef<number | null>(null);
  const processEpoch = useRef<Record<string, number>>({});
  const liveTurns = useRef<Record<string, { id?: string; status: string; sequence: number }>>({});
  const onErrorRef = useRef(onError); onErrorRef.current = onError;

  const term = search.trim();
  const { rows: threads, updateRows: setThreads, nextCursor, loading, error: listError, loadMore, retry: retryThreads, invalidate: invalidateThreads } = useThreadList({
    device, enabled: available, archived: false, term, revision: listRevision, project: projectThreadPage, onCursorError: onError,
  });
  const {
    rows: archivedThreads, updateRows: setArchivedThreads, nextCursor: archivedNextCursor,
    loading: archivedLoading, error: archivedError, loadMore: loadMoreArchived, retry: retryArchived, invalidate: invalidateArchived,
  } = useThreadList({ device, enabled: available && archiveExpanded, archived: true, term, revision: listRevision, project: projectThreadPage });
  const listed = useRef(threads); listed.current = threads;
  const archivedListed = useRef(archivedThreads); archivedListed.current = archivedThreads;
  const refreshThreadLists = useCallback(() => {
    invalidateThreads();
    invalidateArchived();
    setListRevision(previous => previous + 1);
  }, [invalidateArchived, invalidateThreads]);

  const { queues, restoredDrafts, getQueues, saveDraft, enqueue, remove, resume, pause: pauseQueue } = useNativeWorkbench(projectQueueSnapshot, onError);
  const { threads: cache, read: readCache, update: setCache, receive: receiveEvent, flush: flushEvents, checkpoint, turnsSince } = useConversationCache({
    selectedKey: () => {
      const { device, selected } = active.current;
      return selected ? keyOf(device, selected) : null;
    },
    queuedKeys: () => Object.keys(getQueues()),
    onEvicted: keys => {
      for (const key of keys) delete liveTurns.current[key];
      updateSessions(next => { for (const key of keys) next.delete(key); });
    },
  });

  const setGoal = useCallback((key: string, goal: Json | null) => {
    setCache(previous => previous[key] ? { ...previous, [key]: { ...previous[key], goal } } : previous);
  }, [setCache]);

  const loadGoal = useCallback(async (target: string, id: string): Promise<Json> => {
    const key = keyOf(target, id);
    const session = currentSessions.current.get(key);
    if (!session?.ready) throw new Error("请先接续会话再读取目标");
    const version = goalVersions.current[key] ?? 0;
    const pending = goalReads.current.get(key);
    if (pending?.session === session && pending.version === version) return pending.promise;

    const promise: Promise<Json> = call(target, "thread/goal/get", { threadId: id }).then(result => {
      if (currentSessions.current.get(key) !== session) throw new Error("会话状态已变化，请重新打开目标");
      if (version !== (goalVersions.current[key] ?? 0)) return { goal: readCache(key)?.goal ?? null };
      const goal = result.goal ?? null;
      setGoal(key, goal);
      return { goal };
    }).finally(() => {
      if (goalReads.current.get(key)?.promise === promise) goalReads.current.delete(key);
    });
    goalReads.current.set(key, { session, version, promise });
    return promise;
  }, [readCache, setGoal]);

  useEffect(() => {
    const reachable = availableDevices || new Set(available ? [device] : []);
    const offline = [...currentSessions.current].filter(([key, session]) => session.ready && !reachable.has(JSON.parse(key)[0]));
    if (offline.length) updateSessions(next => {
      for (const [key, session] of offline) next.set(key, { ...session, ready: false });
    });
  }, [availableDevices, device, available, updateSessions]);

  const updateApproval = useCallback((target: string, id: string, request?: Json) => {
    approvalUpdates.current[target]?.set(id, { sequence: ++sequence.current, request });
    setRequests(previous => {
      const requests = (previous[target] || []).filter(row => String(row.id) !== id);
      if (request) requests.push(request);
      return { ...previous, [target]: requests };
    });
  }, []);

  function projectThreadPage(target: string, rows: Json[], term: string, archived: boolean) {
    for (const thread of rows) {
      const key = keyOf(target, thread.id);
      archiveFlags.current[key] = archived;
      if (!archived) {
        materializeThread(target, thread.id);
        delete newThreads.current[key];
      }
    }
    if (archived) return [];
    const query = term.toLocaleLowerCase();
    return Object.entries(newThreads.current)
      .filter(([key, thread]) => JSON.parse(key)[0] === target && (thread.relayHistoryPending === false || thread.relayDraft)
        && (!query || [thread.name, thread.preview, thread.cwd].some(value => typeof value === "string" && value.toLocaleLowerCase().includes(query))))
      .map(([, thread]) => thread);
  }

  useEffect(() => {
    const changedDevice = previousDevice.current !== device;
    if (changedDevice) {
      previousDevice.current = device;
      const restore = selection.current[device];
      active.current = { ...active.current, selected: restore?.id || null, archiveExpanded: false };
      setArchiveExpanded(false);
      setThreads(projectThreadPage(device, [], "", false));
      setArchivedThreads([]);
      setSelected(restore?.id || null); setExecutor(null); setModels([]); setPermissions(null); setSearch(""); setOlderCursor(null);
    }
    ++openEpoch.current;
    flushEvents();
    updateSessions(next => {
      for (const [key, session] of next) {
        if (JSON.parse(key)[0] === device && session.ready) next.set(key, { ...session, ready: false });
      }
    });
    setOpening(false);
    if (!available) return;
    let stopped = false;
    const target = device;
    const refresh = refreshTargets.current.delete(target);
    const pendingStartedAt = sequence.current;
    const generation = processEpoch.current[target] || 0;
    const current = () => !stopped && generation === (processEpoch.current[target] || 0);
    const pendingUpdates = new Map<string, ApprovalUpdate>();
    approvalUpdates.current[target] = pendingUpdates;
    const restore = selection.current[device];
    if (restore) void open(restore.id, restore.archived, { preserveHistory: !changedDevice && historyHitKey.current !== keyOf(target, restore.id) });
    void Promise.allSettled([
      call(target, "relay/environment", { refresh }).then(result => {
        if (current()) setExecutor({ device: target, environment: result });
      }),
      readModelCatalog(target, current).then(rows => { if (current()) setModels(rows); }),
      call(target, "relay/pending").then(result => {
        if (current()) setRequests(previous => ({ ...previous, [target]: mergeApprovals(result.requests || [], pendingUpdates, pendingStartedAt) }));
      }).finally(() => { if (approvalUpdates.current[target] === pendingUpdates) delete approvalUpdates.current[target]; }),
    ]).then(results => {
      if (current()) {
        const failure = results.find(result => result.status === "rejected");
        if (failure?.status === "rejected") onErrorRef.current(message(failure.reason));
      }
    });
    return () => {
      stopped = true;
      if (approvalUpdates.current[target] === pendingUpdates) delete approvalUpdates.current[target];
    };
  }, [device, available, environmentRevision, flushEvents, updateSessions]);

  const open = useCallback(async (id: string, archivedHint?: boolean, options: { preserveHistory?: boolean; hit?: SearchHit; summary?: Json } = {}) => {
    const target = active.current.device;
    if (!active.current.available) return;
    id = migrations.threadIdsByDraft.get(keyOf(target, id)) ?? id;
    flushEvents();
    const key = keyOf(target, id);
    if (archiveMutations.current.has(key)) return;
    const archived = archivedHint ?? archiveFlags.current[key] ?? false;
    if (archiveFlags.current[key] !== undefined && archiveFlags.current[key] !== archived) return;
    const previous = readCache(key);
    const preserveHistory = !!options.preserveHistory && !!previous;
    const retainedTurns: Json[] = preserveHistory ? previous.turns || [] : [];
    const commandAtOpen = commandLocks.current[key];
    const epoch = ++openEpoch.current;
    const current = () => epoch === openEpoch.current && target === active.current.device && active.current.available;
    const startedAt = checkpoint();
    selection.current[target] = { id, archived };
    delete liveTurns.current[key];
    updateSessions(next => next.set(key, { ready: false }));
    active.current = { ...active.current, selected: id };
    setSelected(id); setOpening(true);
    if (!preserveHistory) {
      setPermissions(null);
      if (historyHitKey.current !== key) {
        setOlderCursor(null);
        historyHitKey.current = null;
        setHistoryHit(null);
      }
    }
    const summary = options.summary ?? (archived ? archivedListed.current : listed.current).find(thread => thread.id === id);
    if (!preserveHistory) setCache(previous => ({ ...previous, [key]: { ...summary, ...previous[key], id, relayArchived: archived, turns: previous[key]?.turns || [] } }));
    try {
      let result: Json | undefined;
      let resumeError = "", historyError = "";
      try {
        const draft = newThreads.current[key];
        result = !archived && draft?.relayDraft
          ? { thread: draft, relayHistoryPending: true, model: draft.relayModel }
          : await call(target, archived ? "thread/read" : "thread/resume", { threadId: id, ...(archived ? { includeTurns: false } : {}) });
        if (!result?.thread) throw new Error("Codex 返回了无效的会话数据，请检查版本兼容性");
      } catch (error) { result = undefined; if (!archived) resumeError = message(error); }
      if (!current()) return;
      let thread: Json = result?.thread || { ...summary, id };
      let capabilities = result?.relayCapabilities;
      if (result?.relayHistoryPending === true) {
        // Local drafts and newly started sessions have no persisted history yet.
        thread = { ...newThreads.current[key], ...thread };
        newThreads.current[key] = { ...thread, relayHistoryPending: true };
        setCache(previous => ({ ...previous, [key]: { ...previous[key], ...thread, turns: previous[key]?.turns || [], interrupted: false } }));
        setPermissions({ approvalPolicy: result.approvalPolicy, sandbox: result.sandbox, model: result.model, reasoningEffort: result.reasoningEffort });
        setOlderCursor(null);
        historyHitKey.current = null;
        setHistoryHit(null);
        updateSessions(next => next.set(key, { ready: true }));
        return;
      }
      // Show the resume failure while the independent history read is still pending.
      if (!result && !archived) {
        updateSessions(next => next.set(key, { ready: false, resumeError }));
        setCache(previous => ({ ...previous, [key]: previous[key] || { ...summary, id, turns: [] } }));
        try {
          const history = await call(target, "thread/read", { threadId: id, includeTurns: false });
          if (history.thread) {
            thread = history.thread;
            capabilities = history.relayCapabilities;
          }
        } catch { /* The history page or full read below can still succeed. */ }
      }
      if (!current()) return;
      const historyView = {
        summary: !!options.hit || (capabilities?.itemHistory === true && thread.historyMode === "paginated"),
        deferOutput: capabilities?.deferredItemOutput === true,
      };
      const history = await (options.hit
        ? readSearchHit(target, id, options.hit, historyView.deferOutput, current)
        : readThreadHistory(target, id, retainedTurns, current, { summary: historyView.summary, paged: capabilities?.turnHistory !== false })
      ).catch(error => {
        historyError = message(error);
        return null;
      });
      if (!current()) return;
      if (history?.kind === "full") thread = history.thread;
      else if (history?.kind === "paged") thread = { ...thread, turns: history.turns };
      const latest = (thread.turns || []).at(-1);
      if (!options.hit && commandAtOpen?.phase === "runningTurn" && commandLocks.current[key] === commandAtOpen
        && !historyError && thread.status?.type !== "active" && liveTurns.current[key]?.status !== "inProgress"
        && !(thread.turns || []).some((turn: Json) => turn.status === "inProgress")) updateCommand(key);
      if (!options.hit) {
        if (historyError) pauseQueue(key, "会话历史未同步完整，请重新读取后继续队列");
        else if (latest && ["failed", "interrupted"].includes(latest.status)) pauseQueue(key, "上个回合未正常完成，队列已暂停");
      }
      if (history) {
        setHistoryView(historyView);
        historyHitKey.current = options.hit ? key : null;
        setHistoryHit(options.hit ? { ...options.hit, key } : null);
      }
      flushEvents();
      const touched = turnsSince(key, startedAt);
      if (history?.kind === "full") setOlderCursor(null);
      else if (history?.nextCursor !== undefined) setOlderCursor(history.nextCursor);
      // Merge live snapshots; replaying deltas onto a fetched snapshot can duplicate text.
      setCache(previous => {
        const history = { ...previous[key], ...thread, turns: historyError ? previous[key]?.turns || thread.turns || [] : thread.turns || [] };
        if (options.hit) {
          for (const turn of previous[key]?.turns || []) if (turn.status === "inProgress") touched.add(turn.id);
        }
        return { ...previous, [key]: { ...mergeLive(history, previous[key], touched), interrupted: false, relayArchived: archived } };
      });
      if (result && !archived) {
        const draftKey = draftKeyFor(target, id);
        const hostMode = result.collaborationMode?.mode as CollaborationMode | undefined;
        const hostTier = result.serviceTier as string | null | undefined;
        setComposerOptions(previous => {
          const existing = previous[draftKey];
          const collaborationMode = existing?.collaborationMode !== undefined ? existing.collaborationMode : hostMode;
          const serviceTier = existing?.serviceTier !== undefined ? existing.serviceTier : hostTier ?? undefined;
          if (collaborationMode === existing?.collaborationMode && serviceTier === existing?.serviceTier) return previous;
          return { ...previous, [draftKey]: { ...existing, collaborationMode, serviceTier } };
        });
        setPermissions({ approvalPolicy: result.approvalPolicy, sandbox: result.sandbox, model: result.model, reasoningEffort: result.reasoningEffort });
      }
      updateSessions(next => next.set(key, { ready: !!result && !archived, resumeError, historyError }));
    } catch (error) {
      if (current()) {
        setCache(previous => ({ ...previous, [key]: previous[key] || { ...summary, id, turns: [] } }));
        updateSessions(next => next.set(key, { ready: false, ...(archived ? { historyError: message(error) } : { resumeError: message(error) }) }));
      }
    } finally { if (epoch === openEpoch.current) setOpening(false); }
  }, [checkpoint, draftKeyFor, flushEvents, migrations, pauseQueue, readCache, setCache, turnsSince, updateCommand, updateSessions]);

  const toggleArchive = useCallback(() => {
    const expanded = !active.current.archiveExpanded;
    active.current = { ...active.current, archiveExpanded: expanded };
    setArchiveExpanded(expanded);
  }, []);

  const applyArchiveState = useCallback((target: string, id: string, archived: boolean) => {
    const key = keyOf(target, id);
    if (archiveFlags.current[key] === archived) return;
    archiveFlags.current[key] = archived;
    delete newThreads.current[key];
    updateSessions(next => next.delete(key));
    setCache(previous => previous[key] ? { ...previous, [key]: { ...previous[key], relayArchived: archived } } : previous);
    if (selection.current[target]?.id === id) delete selection.current[target];
    if (target !== active.current.device) return;
    refreshThreadLists();
    setThreads(previous => previous.filter(thread => thread.id !== id));
    setArchivedThreads(previous => previous.filter(thread => thread.id !== id));
    if (active.current.selected === id) {
      ++openEpoch.current;
      active.current = { ...active.current, selected: null };
      setSelected(null); setOpening(false); setOlderCursor(null); setPermissions(null);
    }
  }, [refreshThreadLists, setArchivedThreads, setCache, setThreads, updateSessions]);

  function materializeThread(target: string, id: string) {
    const key = keyOf(target, id);
    const pending = newThreads.current[key];
    if (!pending || pending.relayHistoryPending !== true || pending.relayDraft || archiveFlags.current[key] === true) return;
    const thread = { ...pending, relayHistoryPending: false };
    newThreads.current[key] = thread;
    setCache(previous => previous[key] ? { ...previous, [key]: { ...previous[key], relayHistoryPending: false } } : previous);
    if (target === active.current.device) setThreads(previous => [thread, ...previous.filter(row => row.id !== id)]);
  }

  const event = useCallback((event: RelayEvent) => {
    if (event.type !== "codex") return;
    const target = event.device;
    const value = event.message;
    const p = value.params || {};
    if (value.method === "relay/codexExited") {
      flushEvents();
      delete approvalUpdates.current[target];
      processEpoch.current[target] = (processEpoch.current[target] || 0) + 1;
      for (const key of Object.keys(commandLocks.current)) if (JSON.parse(key)[0] === target) updateCommand(key);
      for (const key of Object.keys(liveTurns.current)) if (JSON.parse(key)[0] === target) delete liveTurns.current[key];
      const endedAt = Date.now();
      const discarded = new Set<string>();
      for (const [key, thread] of Object.entries(newThreads.current)) {
        if (JSON.parse(key)[0] === target && thread.relayHistoryPending === true && !thread.relayDraft) {
          discarded.add(thread.id);
          delete newThreads.current[key];
        }
      }
      if (active.current.device === target) setThreads(previous => previous.filter(thread => !discarded.has(thread.id)));
      updateSessions(next => {
        for (const [key, session] of next) {
          if (JSON.parse(key)[0] === target && !newThreads.current[key]?.relayDraft) {
            next.set(key, { ...session, ready: false, resumeError: archiveFlags.current[key] ? undefined : p.reason || "Codex 进程已退出，请重试接续" });
          }
        }
      });
      if (active.current.device === target) {
        ++openEpoch.current;
        setOpening(false);
        const id = active.current.selected;
        if (!id || !newThreads.current[keyOf(target, id)]?.relayDraft) setPermissions(null);
      }
      setRequests(previous => ({ ...previous, [target]: [] }));
      setCache(previous => Object.fromEntries(Object.entries(previous).map(([key, thread]) => {
        if (JSON.parse(key)[0] !== target || thread.relayDraft) return [key, thread];
        return [key, { ...thread, interrupted: true, turns: (thread.turns || []).map((turn: Json) => turn.status === "inProgress" ? { ...turn, status: "interrupted", relayTiming: { ...turn.relayTiming, completedAtMs: endedAt } } : turn) }];
      })));
      if (active.current.device === target) onErrorRef.current(p.reason || "Codex 进程已退出，请刷新会话");
      return;
    }
    if (value.id !== undefined && value.method) {
      updateApproval(target, String(value.id), value);
      return;
    }
    if (value.method === "relay/approvalResolved") {
      updateApproval(target, p.id);
      return;
    }
    if (value.method === "project/changed" || value.method === "thread/project/updated") {
      if (target === active.current.device) {
        refreshProjects(target);
        refreshThreadLists();
      }
      return;
    }
    const id = p.threadId || p.thread?.id;
    if (!id) return;
    const key = keyOf(target, id);
    const command = commandLocks.current[key];
    const turnId = typeof p.turn?.id === "string" ? p.turn.id : undefined;
    if (value.method === "thread/closed") updateCommand(key);
    else if (command && command.phase !== "reply") {
      if (value.method === "turn/started" && turnId !== undefined && command.turnId === undefined) {
        updateCommand(key, { ...command, turnId });
      } else if (value.method === "turn/completed" && !conflictingTurnIds(command.turnId, turnId)) {
        updateCommand(key);
      }
    }
    if (value.method === "thread/goal/updated" || value.method === "thread/goal/cleared") {
      goalVersions.current[key] = (goalVersions.current[key] ?? 0) + 1;
      setGoal(key, value.method === "thread/goal/cleared" ? null : p.goal);
      return;
    }
    if (value.method === "thread/name/updated" && target === active.current.device) {
      setThreads(previous => previous.map(thread => thread.id === id ? { ...thread, name: p.threadName ?? p.name } : thread));
      setArchivedThreads(previous => previous.map(thread => thread.id === id ? { ...thread, name: p.threadName ?? p.name } : thread));
    }
    if (value.method === "thread/archived" || value.method === "thread/unarchived") {
      applyArchiveState(target, id, value.method === "thread/archived");
      return;
    }
    if (value.method === "thread/status/changed" && p.status?.type === "active" && liveTurns.current[key]?.status !== "inProgress") delete liveTurns.current[key];
    if ((value.method === "turn/started" || value.method === "turn/completed") && (readCache(key) || getQueues()[key])) {
      const running = liveTurns.current[key];
      if (value.method === "turn/started" || running?.status !== "inProgress" || !conflictingTurnIds(running.id, turnId)) {
        liveTurns.current[key] = { id: turnId, status: p.turn?.status || (value.method === "turn/started" ? "inProgress" : "completed"), sequence: ++sequence.current };
      }
    }
    if (value.method === "thread/closed" && archiveFlags.current[key] !== true) {
      if (currentSessions.current.has(key)) updateSessions(next => {
        next.set(key, { ...next.get(key), ready: false, resumeError: "会话已关闭，请重试接续" });
      });
      delete liveTurns.current[key];
      if (target === active.current.device && id === active.current.selected) {
        ++openEpoch.current;
        setOpening(false);
        setPermissions(null);
      }
    }
    if (value.method === "turn/started") {
      materializeThread(target, id);
      if (target === active.current.device && !newThreads.current[key] && !listed.current.some(thread => thread.id === id)) refreshThreadLists();
    }
    if (value.method === "thread/started" && p.thread && newThreads.current[key]) {
      const pending = newThreads.current[key];
      newThreads.current[key] = { ...pending, ...p.thread, preview: p.thread.preview || pending.preview };
    }
    const hasConversation = newThreads.current[key]?.relayHistoryPending !== true && (p.thread?.preview?.trim() || p.thread?.turns?.length || readCache(key)?.turns?.length);
    if (target === active.current.device && archiveFlags.current[key] !== true && value.method === "thread/started" && p.thread && hasConversation) {
      setThreads(previous => [p.thread, ...previous.filter(t => t.id !== p.thread.id)]);
    }
    receiveEvent(key, id, value);
  }, [applyArchiveState, flushEvents, getQueues, materializeThread, readCache, receiveEvent, refreshProjects, refreshThreadLists, setCache, setGoal, updateApproval, updateCommand, updateSessions]);

  const archiveReason = (thread: Json): string => {
    const key = keyOf(device, thread.id);
    const current = cache[key] || thread;
    if (!available) return "连接设备后可归档";
    if (archiveBusy[key]) return "正在更新归档状态";
    if (newThreads.current[key]?.relayHistoryPending === true) return "发送首条消息后可归档";
    if (selected === thread.id && opening) return "正在读取会话";
    if (commandLocks.current[key]) return commandLocks.current[key].label;
    const queue = getQueues()[key];
    if (queue?.items.some(item => item.status === "sending")) return "正在发送消息";
    if (queue?.items.length) return "请先处理此会话的待发消息";
    if (current.status?.type === "active" || (current.turns || []).some((turn: Json) => turn.status === "inProgress")) return "请等待当前任务结束后归档";
    if ((requests[device] || []).some(request => request.params?.threadId === thread.id)) return "请先处理此会话的待办审批";
    return "";
  };
  const changeArchive = async (thread: Json, archived: boolean): Promise<boolean> => {
    const target = active.current.device;
    const key = keyOf(target, thread.id);
    if (target !== device || !active.current.available || archiveMutations.current.has(key)) return false;
    const reason = archived ? archiveReason(thread) : "";
    if (reason) { onErrorRef.current(reason); return false; }
    archiveMutations.current.add(key);
    setArchiveBusy(previous => ({ ...previous, [key]: true }));
    try {
      const result = await call(target, archived ? "thread/archive" : "thread/unarchive", { threadId: thread.id });
      if (!archived && result.thread) setCache(previous => ({ ...previous, [key]: { ...previous[key], ...result.thread, relayArchived: false, turns: previous[key]?.turns || result.thread.turns || [] } }));
      applyArchiveState(target, thread.id, archived);
      return true;
    } catch (error) {
      onErrorRef.current(`${archived ? "归档" : "恢复"}会话失败：${message(error)}`);
      return false;
    } finally {
      archiveMutations.current.delete(key);
      setArchiveBusy(previous => { const next = { ...previous }; delete next[key]; return next; });
    }
  };

  const create = async (cwd: string, model: string, expectedDevice: string, projectId?: string) => {
    const target = active.current.device;
    if (target !== expectedDevice || !active.current.available) throw new Error("执行电脑已切换或离线，请重新选择设备后新建会话");
    if (Object.values(getQueues()).some(queue => queue.items.some(item => item.status === "sending"))) {
      throw new Error("正在发送消息，请稍候");
    }
    const existing = Object.entries(newThreads.current).find(([key, thread]) =>
      JSON.parse(key)[0] === target && thread.relayHistoryPending === true && thread.cwd === cwd && (thread.projectId || "") === (projectId || ""));
    if (existing) { await open(existing[1].id); return; }
    const id = "draft:" + crypto.randomUUID();
    const thread: Json = { id, cwd, ...(projectId ? { projectId } : {}), turns: [], relayDraft: true, relayDraftId: id, relayModel: model, relayHistoryPending: true };
    const key = keyOf(target, id);
    newThreads.current[key] = thread;
    ++openEpoch.current;
    active.current = { ...active.current, selected: id };
    setCache(previous => ({ ...previous, [key]: thread }));
    selection.current[target] = { id: thread.id, archived: false };
    setSelected(thread.id); setOpening(false); setSearch(""); setOlderCursor(null);
    setPermissions({ model });
    updateSessions(next => next.set(key, { ready: true }));
  };
  function projectQueueSnapshot(snapshot: NativeWorkbenchSnapshot, first: boolean) {
    if (first) {
      const draftThreads = { ...snapshot.draftThreads };
      for (const [key, queue] of Object.entries(snapshot.queues)) {
        if (queue.thread.relayDraft) draftThreads[key] ??= queue.thread;
      }
      const pending = Object.entries(draftThreads).filter(([, thread]) => thread.relayDraft);
      for (const [key, thread] of pending) newThreads.current[key] = thread;
      if (pending.length) {
        setCache(previous => ({ ...Object.fromEntries(pending), ...previous }));
        refreshThreadLists();
      }
    }
    for (const [draftKey, created] of Object.entries(snapshot.created)) {
      const target = created.device, id = created.thread.id, key = keyOf(target, id);
      if (migrations.threadIdsByDraft.has(draftKey)) {
        if (created.thread.relayHistoryPending === false) materializeThread(target, id);
        continue;
      }
      migrations.threadIdsByDraft.set(draftKey, id);
      migrations.draftIdsByThread.set(key, created.from);
      const pending = newThreads.current[draftKey];
      const draft = readCache(draftKey);
      const thread = { ...pending, ...created.thread, turns: draft?.turns || [] };
      if (thread.relayHistoryPending) newThreads.current[key] = thread;
      delete newThreads.current[draftKey];
      if (selection.current[target]?.id === created.from) selection.current[target] = { id, archived: false };
      if (active.current.device === target && active.current.selected === created.from) {
        ++openEpoch.current; active.current = { ...active.current, selected: id };
        setSelected(id); setOpening(false);
        const result = created.response;
        setPermissions({ approvalPolicy: result.approvalPolicy, sandbox: result.sandbox, model: result.model, reasoningEffort: result.reasoningEffort });
      }
      setCache(previous => { const next = { ...previous, [key]: previous[key] || thread }; delete next[draftKey]; return next; });
      updateSessions(next => {
        next.delete(draftKey);
        if (readCache(key)) next.set(key, { ready: true });
      });
      if (thread.relayHistoryPending === false && target === active.current.device) refreshThreadLists();
    }
  }
  const send = async (draft: ComposerDraft, { draftTransition, applyModeOnAccept, ...options }: MessageOptions & {
    draftTransition?: DraftTransition;
    applyModeOnAccept?: boolean;
  }): Promise<boolean> => {
    const { device: target, selected: id, available } = active.current;
    if (!id || !available || !draft.text.trim()) return false;
    const key = keyOf(target, id);
    if (!currentSessions.current.get(key)?.ready || archiveFlags.current[key] === true || archiveMutations.current.has(key)) return false;
    if (commandLocks.current[key]) { onErrorRef.current(commandLocks.current[key].label); return false; }
    if (options.collaborationMode && !options.model) { onErrorRef.current("请选择模型后再使用协作模式"); return false; }
    const source = readCache(key);
    if (!source) return false;
    const draftKey = draftKeyFor(target, id);
    if (pendingEnqueues.current.has(draftKey) || steeringRequests.current.has(draftKey)) return false;
    const pending = { modeOnAccept: applyModeOnAccept ? options.collaborationMode : undefined };
    pendingEnqueues.current.set(draftKey, pending);
    const thread = {
      id, cwd: source.cwd, projectId: source.projectId,
      relayDraft: source.relayDraft, relayDraftId: source.relayDraft ? id : migrations.draftIdsByThread.get(key),
      relayModel: source.relayModel, relayHistoryPending: source.relayHistoryPending,
    };
    try {
      const accepted = await enqueue(target, thread, { draft, ...options }, draftTransition);
      if (accepted && pending.modeOnAccept) updateComposerOptions(draftKey, { collaborationMode: pending.modeOnAccept });
      return accepted;
    } finally {
      pendingEnqueues.current.delete(draftKey);
    }
  };

  const runCommand = async (method: string, params: Json = {}, expected = { device, id: selected }): Promise<Json> => {
    const current = active.current, target = expected.device, id = expected.id;
    if (!id || current.device !== target || current.selected !== id || !current.available || !currentSessions.current.get(keyOf(target, id))?.ready) throw new Error("会话或设备已变化，请重新打开命令");
    const key = keyOf(target, id), thread = readCache(key);
    if (!thread || thread.relayDraft || thread.relayArchived) throw new Error("发送首条消息并接续会话后可执行此命令");
    const previousCommand = commandLocks.current[key];
    if (previousCommand) throw new Error(previousCommand.label);
    const startsWork = method === "thread/compact/start" || method === "review/start";
    if ((startsWork || method === "thread/fork") && (getQueues()[key]?.items.length || liveTurns.current[key]?.status === "inProgress" || thread.status?.type === "active" || (thread.turns || []).some((turn: Json) => turn.status === "inProgress"))) throw new Error("请等待当前回合结束并处理待发消息后执行此命令");
    if (startsWork && (requests[target] || []).some(request => isThreadApproval(request, id))) throw new Error("请先处理当前会话的待办审批");
    const label = method === "thread/compact/start" ? "正在压缩上下文…" : method === "review/start" ? "正在审查代码…" : "正在执行命令…";
    const operation: CommandLock = { token: Symbol(), label, phase: startsWork ? "startingTurn" : "reply" };
    updateCommand(key, operation);
    const goalVersion = goalVersions.current[key] ?? 0;
    const generation = processEpoch.current[target] || 0;
    const startedSequence = sequence.current;
    try {
      const result = await call(target, method, { ...params, threadId: id });
      if (generation !== (processEpoch.current[target] || 0)) throw new Error("Codex 进程已退出，请重新读取会话确认命令结果");
      if (method === "thread/fork" && result.thread?.id) {
        const forkKey = keyOf(target, result.thread.id);
        const inherited = composerOptions[draftKeyFor(target, id)];
        if (inherited) updateComposerOptions(forkKey, { collaborationMode: inherited.collaborationMode, serviceTier: inherited.serviceTier });
        setCache(previous => ({ ...previous, [forkKey]: result.thread }));
        if (active.current.device === target) {
          setThreads(previous => [result.thread, ...previous.filter(thread => thread.id !== result.thread.id)]);
          if (active.current.selected === id) await open(result.thread.id);
        }
      }
      if (method === "thread/name/set") {
        setCache(previous => ({ ...previous, [key]: { ...previous[key], name: params.name } }));
        if (active.current.device === target) setThreads(previous => previous.map(thread => thread.id === id ? { ...thread, name: params.name } : thread));
      }
      if ((method === "thread/goal/set" || method === "thread/goal/clear") && goalVersion === (goalVersions.current[key] ?? 0)) {
        goalVersions.current[key] = goalVersion + 1;
        setGoal(key, method === "thread/goal/clear" ? null : result.goal ?? null);
      }
      if (startsWork) {
        const turn = result.turn;
        const terminal = !!turn?.id && ["completed", "failed", "interrupted"].includes(turn.status);
        const live = liveTurns.current[key];
        if (turn?.id && (!live || live.sequence <= startedSequence || (terminal && live.id === turn.id && live.status === "inProgress"))) {
          flushEvents();
          liveTurns.current[key] = { id: turn.id, status: turn.status || "inProgress", sequence: Math.max(startedSequence, live?.sequence ?? 0) };
          setCache(previous => {
            const thread = previous[key];
            if (!thread) return previous;
            const turns: Json[] = thread.turns || [];
            const index = turns.findIndex(row => row.id === turn.id);
            if (index < 0) return { ...previous, [key]: { ...thread, turns: [...turns, turn] } };
            if (!terminal || turns[index].status !== "inProgress") return previous;
            const running = turns[index];
            const finished = { ...running, ...turn, items: turn.items?.length ? turn.items : running.items };
            const updatedTurns = [...turns];
            updatedTurns[index] = finished;
            return { ...previous, [key]: { ...thread, turns: updatedTurns } };
          });
        }
        const command = commandLocks.current[key];
        if (command?.token === operation.token) {
          updateCommand(key, terminal ? undefined : { ...command, phase: "runningTurn", turnId: turn?.id ?? command.turnId });
        }
      }
      return result;
    } catch (error) {
      if (commandLocks.current[key]?.token === operation.token) updateCommand(key);
      if (startsWork) pauseQueue(key, "命令结果尚未确认，请重新读取会话后继续队列");
      throw new Error(message(error) + "；若执行电脑的 Codex 版本不支持此命令，请先升级。");
    } finally {
      if (!startsWork && commandLocks.current[key]?.token === operation.token) updateCommand(key);
    }
  };
  const selectedKey = selected ? keyOf(device, selected) : null;
  const thread = selectedKey ? cache[selectedKey] : undefined;
  const session = selectedKey ? sessions.get(selectedKey) : undefined;
  const draftKey = draftKeyFor(device, selected || "");
  const choice = composerOptions[draftKey];
  const collaborationMode = choice?.collaborationMode ?? undefined;

  const restoreQueued = async (id: string, persistDraft: boolean) => {
    if (!selectedKey) return;
    const item = await remove(selectedKey, id, persistDraft ? draftKey : undefined);
    if (!item) return;
    chooseComposerOptions(draftKey, {
      modelChoice: { model: item.model, effort: item.effort },
      collaborationMode: item.collaborationMode ?? null,
      serviceTier: item.serviceTier ?? null,
    });
    return item.draft;
  };
  const resumeQueue = (retryId?: string) => {
    const current = active.current;
    if (!current.selected || !current.available) return;
    const key = keyOf(current.device, current.selected);
    if (currentSessions.current.get(key)?.ready) resume(key, retryId);
  };
  const ready = available && !!session?.ready;
  useEffect(() => {
    if (!ready || !selected || thread?.relayDraft || thread?.relayHistoryPending) return;
    void loadGoal(device, selected).catch(() => { /* Older Codex hosts do not expose goal mode. */ });
  }, [device, selected, ready, session, thread?.relayDraft, thread?.relayHistoryPending, loadGoal]);
  const activeTurn = [...(thread?.turns || [])].reverse().find((turn: Json) => turn.status === "inProgress");
  const steer = async (draft: ComposerDraft, expectedTurnId: string): Promise<boolean> => {
    const { device: target, selected: id, available } = active.current;
    if (!id || device !== target || selected !== id || !available || !draft.text.trim() || environment?.capabilities?.turnSteer !== true) return false;
    const key = keyOf(target, id), draftKey = draftKeyFor(target, id);
    if (!currentSessions.current.get(key)?.ready || archiveFlags.current[key] || archiveMutations.current.has(key)
      || commandLocks.current[key] || pendingEnqueues.current.has(draftKey) || steeringRequests.current.has(draftKey)) return false;
    steeringRequests.current.add(draftKey);
    setSteeringRevision(revision => revision + 1);
    try {
      const result = await call(target, "turn/steer", { threadId: id, expectedTurnId, input: referenceInput(draft) });
      if (result.turnId !== expectedTurnId) throw new Error("Codex 未确认向目标回合追加指令，请刷新会话确认");
      return true;
    } catch (error) {
      const current = active.current;
      if (target === current.device && id === current.selected) {
        onErrorRef.current(`未能确认追加指令，草稿已保留。${message(error)}`);
      }
      return false;
    } finally {
      steeringRequests.current.delete(draftKey);
      setSteeringRevision(revision => revision + 1);
    }
  };
  const stop = async () => {
    if (!selected || !available || !currentSessions.current.get(keyOf(device, selected))?.ready || !activeTurn?.id) return;
    try { await call(device, "turn/interrupt", { threadId: selected, turnId: activeTurn.id }); }
    catch (error) { onErrorRef.current(message(error)); }
  };
  const resolve = async (id: string, result: Json) => {
    const target = device;
    const current = active.current;
    if (target !== current.device || !current.available || !current.selected || !currentSessions.current.get(keyOf(target, current.selected))?.ready) {
      throw new Error("请先成功接续当前会话，再处理审批");
    }
    await call(target, "relay/approval", { id, result });
    updateApproval(target, id);
  };
  const older = async () => {
    if (!selected || !olderCursor || opening || !available) return;
    const target = device, id = selected, key = keyOf(device, selected), cursor = olderCursor;
    const epoch = openEpoch.current;
    if (olderRead.current === epoch) return;
    olderRead.current = epoch;
    const current = () => epoch === openEpoch.current && active.current.available && active.current.device === target && active.current.selected === id;
    setOpening(true);
    try {
      const page = await readTurnPage(target, id, cursor, { summary: historyView.summary });
      if (!current()) return;
      setOlderCursor(page.nextCursor);
      setCache(previous => {
        const thread = previous[key]; if (!thread) return previous;
        const known = new Set((thread.turns as Json[]).map(turn => turn.id));
        const old = page.turns.filter(turn => !known.has(turn.id));
        return { ...previous, [key]: { ...thread, turns: [...old, ...thread.turns] } };
      });
    } catch (error) { if (current()) onErrorRef.current(message(error)); }
    finally {
      if (olderRead.current === epoch) olderRead.current = null;
      if (current()) setOpening(false);
    }
  };
  const { deferOutput } = historyView;
  const loadTurnItems = useCallback(async (turnId: string, cursor: string | null) => {
    if (!selected || !selectedKey || !available || opening) return;
    const key = selectedKey, epoch = openEpoch.current;
    const turn = readCache(key)?.turns?.find((turn: Json) => turn.id === turnId);
    if (!turn?.relayHasItemHistory || turn.status === "inProgress" || turn.relayItemCursor === null
      || (turn.relayItemCursor ?? null) !== cursor) return;
    const page = await readTurnItems(device, selected, turnId, cursor, deferOutput);
    if (epoch !== openEpoch.current) return;
    flushEvents();
    setCache(previous => {
      const thread = previous[key];
      if (!thread) return previous;
      const turns = thread.turns.map((turn: Json) => {
        if (turn.id !== turnId || (turn.relayItemCursor ?? null) !== cursor) return turn;
        const saved = [...turn.items.slice(0, turn.relayLoadedItemCount ?? 0), ...page.items];
        const complete = !page.nextCursor;
        return { ...turn, items: mergeHistoryItems(saved, turn.items, complete), relayLoadedItemCount: saved.length,
          relayItemCursor: page.nextCursor, itemsView: complete ? "full" : turn.itemsView };
      });
      return { ...previous, [key]: { ...thread, turns } };
    });
  }, [available, deferOutput, device, flushEvents, opening, readCache, selected, selectedKey, setCache]);
  const loadItemOutput = useCallback(async (turnId: string, itemId: string) => {
    if (!selected || !selectedKey || !available || opening) return;
    const key = selectedKey, epoch = openEpoch.current;
    const full = await readItemOutput(device, selected, turnId, itemId);
    if (epoch !== openEpoch.current) return;
    setCache(previous => {
      const thread = previous[key];
      if (!thread) return previous;
      const turns = thread.turns.map((turn: Json) => turn.id === turnId
        ? { ...turn, items: turn.items.map((item: Json) => item.id === itemId ? full : item) } : turn);
      return { ...previous, [key]: { ...thread, turns } };
    });
  }, [available, device, opening, selected, selectedKey, setCache]);
  const selectedQueue = selectedKey ? queues[selectedKey] : undefined;
  return {
    threads, selected, thread, draftKey,
    models, environment, permissions, requests: requests[device] || [],
    historyHit: historyHit?.key === selectedKey ? historyHit : null, loadTurnItems, loadItemOutput,
    projectCatalog, projectsLoading, projectsError,
    archivedThreads, archivedNextCursor, archivedLoading, archivedError, archiveExpanded, toggleArchive,
    changeArchive, archiveReason,
    isArchiveBusy: (id: string) => !!archiveBusy[keyOf(device, id)],
    search, setSearch, nextCursor, loading, listError, opening, sending: selectedQueue?.items.some(item => item.status === "sending") ?? false, activeTurn, olderCursor,
    queue: selectedQueue?.items || [],
    queuePaused: selectedQueue?.paused,
    removeQueued: (id: string) => { if (selectedKey) void remove(selectedKey, id); },
    restoreQueued, resumeQueue, runCommand,
    chooseComposerOptions: (options: ComposerOptions) => { if (selected) chooseComposerOptions(draftKey, options); },
    collaborationMode, mode: collaborationMode ?? "default",
    modelChoice: choice?.modelChoice, serviceTier: choice?.serviceTier ?? undefined,
    commandBusy: selectedKey ? commandState[selectedKey]?.label : undefined,
    ready, resumeError: session?.resumeError, historyError: session?.historyError,
    open, event, create, send, steer, steering: steeringRequests.current.has(draftKey), stop, resolve, older, loadGoal, restoredDrafts, saveDraft,
    refresh: () => {
      const target = active.current.device;
      refreshTargets.current.add(target);
      setEnvironmentRevision(previous => previous + 1);
      refreshThreadLists();
      refreshProjects(target);
    },
    loadMore, retryThreads, loadMoreArchived, retryArchived,
  };
}
