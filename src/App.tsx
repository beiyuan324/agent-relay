import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Activity, AlertCircle, Archive, ArchiveRestore, ArrowLeft, ArrowUp, ChevronDown, ChevronRight, CircleHelp, FileCode2, Folder, Inbox, Laptop, Loader2, Monitor, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Search, Settings2, ShieldCheck, Square, X } from "lucide-react";
import { android, call, command, copyText, mobileAction, native } from "./api";
import { useAndroidResume, type AndroidLaunchTarget } from "./android-resume";
import type { CollaborationMode, Json } from "./relay-types";
import { useNativeSnapshot, type RelayDisplayError } from "./native-snapshot";
import { deviceStateLabel, relativeTime, threadTitle, message } from "./presentation";
import { useWorkbench } from "./workbench";
import { isThreadApproval } from "./approvals";
import { deviceKey } from "./workbench-state";
import { updateProgress, useUpdates } from "./updates";
import { groupProjectThreads, type CodexProject, type ProjectGroup } from "./projects";
import { WindowTitlebar } from "./WindowTitlebar";
import { MentionComposer } from "./MentionComposer";
import { MessageQueue } from "./MessageQueue";
import { ContextUsage } from "./ContextUsage";
import { EMPTY_DRAFT, editDraft, insertMention, type ComposerDraft } from "./mentions";
import { resolveComposerModel } from "./composer-model";
import { readSkillCatalog } from "./skill-catalog";
import { readMcpCatalog } from "./executor-catalog";
import { commandMenuText, SLASH_COMMANDS, expandPrompt, parseSlash, type SlashCommand } from "./slash-commands";
import { CommandDialog, goalLabel, type CommandDialogState } from "./CommandDialog";
import { referenceKind, type MessageReference } from "./message-text";
import { Inspector, Transcript } from "./Transcript";
import { TurnDeliveryCard } from "./TurnDeliveryCard";
import { finishedTurn } from "./turn-evidence";
import { ThreadSearch } from "./ThreadSearch";
import { TaskInbox, type InboxTarget } from "./TaskInbox";
import { Approval } from "./Approval";
import { Modal } from "./Modal";
import { DeviceDialog, DiagnosticsDialog, NewThreadDialog, PairDialog, SettingsDialog } from "./Dialogs";
import { COMPACT_LAYOUT_QUERY, useElementWidth, useFocusScope, useMediaQuery } from "./ui";
import { applyTheme } from "./theme";

declare global { interface Window { __relayBack?: () => boolean } }

type Dialog = { kind: "pair"; id: number; initialUri: string } | "settings" | "new" | "diagnostics" | "help" | "search-body" | "inbox" | null;
type ConversationTarget = AndroidLaunchTarget & { queue?: boolean };
type DeliveryTarget = { scope: string; turnId: string; locate?: boolean };
type DeliverySearch = DeliveryTarget & { status: "loading" | "more" | "error"; error?: string };
const collapsedProjectsKey = "relay.collapsedProjects";
const deviceSidebarKey = "relay.deviceSidebarCollapsed";
const referenceLabels: Record<string, string> = { plugin: "插件", app: "应用", file: "文件" };
function readCollapsedProjects(): Record<string, boolean> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(collapsedProjectsKey) || "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter(([, value]) => value === true));
  } catch { return {}; }
}

export default function App() {
  const updates = useUpdates();
  const [deviceId, setDeviceId] = useState(() => android ? localStorage.getItem("relay.mobile.device") || "" : "local");
  const mobile = useMediaQuery(COMPACT_LAYOUT_QUERY);
  const [mobilePage, setMobilePage] = useState<"list" | "conversation">(() => android && localStorage.getItem("relay.mobile.page") === "conversation" ? "conversation" : "list");
  const [approvalHost, setApprovalHost] = useState<HTMLDivElement | null>(null);
  const [approvalSelection, setApprovalSelection] = useState<{ scope: string; id?: string } | null>(null);
  const [composerOptions, setComposerOptions] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<ConversationTarget | null>(null);
  const [focusedTask, setFocusedTask] = useState<ConversationTarget | null>(null);
  const queueSection = useRef<HTMLElement>(null);
  const navigationRevision = useRef(0);
  const [delivery, setDelivery] = useState<DeliveryTarget | null>(null);
  const [deliverySearch, setDeliverySearch] = useState<DeliverySearch | null>(null);
  const clearTaskNavigation = () => {
    ++navigationRevision.current;
    setPendingTarget(null);
    setFocusedTask(null);
    setApprovalSelection(null);
    setDelivery(null);
    setDeliverySearch(null);
  };
  const [dialog, setDialog] = useState<Dialog>(null);
  const pairDialog = typeof dialog === "object" ? dialog : null;
  const pairDialogId = useRef(0);
  const openPair = (initialUri = "") => setDialog({ kind: "pair", id: ++pairDialogId.current, initialUri });
  const [commandDialog, setCommandDialog] = useState<CommandDialogState | null>(null);
  const [promptCatalog, setPromptCatalog] = useState<{ device: string; commands: SlashCommand[]; error?: string }>({ device: "", commands: [] });
  const [modeCatalog, setModeCatalog] = useState<{ device: string; modes: Json[]; error?: string }>({ device: "", modes: [] });
  const [creatingProjectKey, setCreatingProjectKey] = useState<string | null>(null);
  const creatingThread = useRef(false);
  const [collapsedProjects, setCollapsedProjects] = useState(readCollapsedProjects);
  const beginNewThread = useCallback(() => setDialog("new"), []);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [reference, setReference] = useState<MessageReference | null>(null);
  const [referenceCopy, setReferenceCopy] = useState<{ target: MessageReference; error?: string } | null>(null);
  const promptedPairs = useRef(new Set<string>());
  const [error, setError] = useState<RelayDisplayError>("");
  const { snapshot, booting, startupError, retryStartup, refresh: refreshSnapshot } = useNativeSnapshot(event => workbench.event(event), setError, event => workbench.event(event));
  const [inspector, setInspector] = useState(false);
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [sidebar, setSidebar] = useState(() => {
    try { return localStorage.getItem(deviceSidebarKey) !== "true"; } catch { return true; }
  });
  const narrow = useMediaQuery("(max-width: 1100px)");
  const [sidebarOverlay, setSidebarOverlay] = useState(false);
  const sidebarExpanded = sidebarOverlay || (!narrow && sidebar);
  const workspace = useRef<HTMLElement>(null);
  const devicePanel = useRef<HTMLElement>(null);
  const inspectorPanel = useRef<HTMLDivElement>(null);
  const workspaceWidth = useElementWidth(workspace);
  const inspectorDrawer = inspector && workspaceWidth < 960;
  useLayoutEffect(() => {
    if (mobile && mobilePage === "list") setInspector(false);
  }, [mobile, mobilePage]);
  const details = snapshot?.devices.find(device => device.id === detailId);

  const modifier = /mac|iphone|ipad/i.test(snapshot?.settings.identity.platform || navigator.platform) ? "⌘" : "Ctrl";
  const toggleSidebar = () => {
    if (narrow) {
      if (!sidebarOverlay) setInspector(false);
      setSidebarOverlay(previous => !previous);
    } else setSidebar(previous => !previous);
  };

  const [drafts, setDrafts] = useState<Record<string, ComposerDraft>>({});
  const [sharingBusy, setSharingBusy] = useState(false);
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const transcriptPositions = useRef(new Map<string, number>());
  const device = snapshot?.devices.find(device => device.id === deviceId);
  const local = deviceId === "local";
  const available = native && !!snapshot && ((local && snapshot.capabilities.localExecution) || (device?.state === "connected" && device.peerSharing));
  const errorDevice = typeof error === "string" ? undefined : snapshot?.devices.find(device => device.id === error.device);
  const errorText = typeof error === "string" ? error : errorDevice?.state === "connected" ? "" : error.message;
  useEffect(() => {
    if (typeof error !== "string" && errorDevice?.state === "connected") setError(previous => previous === error ? "" : previous);
  }, [error, errorDevice?.state]);
  const deviceName = local ? snapshot?.settings.identity.name || "这台电脑" : device?.peer?.name || "另一台电脑";
  const availableDevices = useMemo(() => new Set<string>(native && snapshot ? [...(snapshot.capabilities.localExecution ? ["local"] : []), ...snapshot.devices.filter(device => device.state === "connected" && device.peerSharing).map(device => device.id)] : []), [snapshot]);
  const workbench = useWorkbench(deviceId, available, setError, availableDevices);
  const approvalForThread = workbench.requests.filter(request => isThreadApproval(request, workbench.selected));
  const approvalScope = deviceKey(deviceId, workbench.selected ?? "");
  const sheetRequests = approvalSelection?.scope === approvalScope
    ? approvalForThread.filter(request => approvalSelection.id === undefined || String(request.id) === approvalSelection.id) : [];
  const dialogOpen = dialog !== null || commandDialog !== null || !!details || reference !== null || composerOptions;
  const approvalSheet = mobile && !dialogOpen && workbench.ready && !workbench.opening && sheetRequests.length > 0;
  const inboxOpen = dialog === "inbox";
  const inboxDevices = new Map([["local", snapshot?.settings.identity.name || "这台电脑"],
    ...(snapshot?.devices.map(device => [device.id, device.peer?.name || device.id] as const) ?? [])]);
  const reachableKey = JSON.stringify([...availableDevices].sort());
  const refreshInbox = workbench.approvals.refreshAll;
  useEffect(() => { if (inboxOpen) refreshInbox(); }, [inboxOpen, reachableKey, refreshInbox]);
  const deliveryTurn = !dialogOpen && !approvalSheet && delivery?.scope === approvalScope ? (workbench.thread?.turns as Json[] | undefined)
    ?.find(turn => turn.id === delivery.turnId && finishedTurn(turn)) : undefined;
  const currentDeliverySearch = deliverySearch?.scope === approvalScope ? deliverySearch : null;
  const modalOpen = dialogOpen || approvalSheet || !!deliveryTurn;
  useFocusScope(devicePanel, sidebarOverlay && !modalOpen, () => setSidebarOverlay(false));
  useFocusScope(inspectorPanel, inspectorDrawer && !modalOpen && !sidebarOverlay, () => setInspector(false));
  useEffect(() => { if (!narrow) setSidebarOverlay(false); }, [narrow]);
  useEffect(() => {
    if (modalOpen) {
      setSidebarOverlay(false);
      if (inspectorDrawer) setInspector(false);
    }
  }, [modalOpen, inspectorDrawer]);
  const connectionLabel = local ? "本机执行"
    : available ? workbench.opening ? "正在同步会话" : "加密连接"
    : device?.state === "connected" ? "共享已暂停"
    : reconnectingId === deviceId && device?.state !== "handshaking" ? "正在连接"
    : device ? deviceStateLabel(device.state) : "连接已断开";
  const openReference = useCallback((reference: MessageReference) => {
    if (referenceKind(reference.href) === "thread") {
      const url = new URL(reference.href), host = url.searchParams.get("hostId");
      if (!host || host === "local") {
        if (!available) { setError("连接执行设备后才能打开引用的会话。"); return; }
        if (url.hostname !== workbench.selected) { clearTaskNavigation(); setError(""); void workbench.open(url.hostname); }
        return;
      }
    }
    setReferenceCopy(null);
    setReference(reference);
  }, [available, workbench.open, workbench.selected]);
  const refresh = useCallback(async (select?: string) => {
    const current = await refreshSnapshot();
    if (select && current) setDeviceId(select);
    return current;
  }, [refreshSnapshot]);

  useEffect(() => {
    if (!snapshot) return;
    if (details?.state === "pending" && !details.approved) promptedPairs.current.add(details.id);
    if (details || (modalOpen && !pairDialog)) return;
    const pending = snapshot.devices.find(device => device.state === "pending" && device.peer && !device.approved && !promptedPairs.current.has(device.id));
    if (!pending) return;
    promptedPairs.current.add(pending.id);
    setDialog(null);
    setDetailId(pending.id);
  }, [snapshot, details, modalOpen, pairDialog]);

  const theme = snapshot?.settings.theme || "system";
  useLayoutEffect(() => applyTheme(theme, android ? (dark) => {
    void mobileAction("theme", { dark }).catch(error => setError(message(error)));
  } : undefined), [theme]);
  useEffect(() => {
    if (snapshot && !device && (!local || !snapshot.capabilities.localExecution)) {
      setDeviceId(snapshot.capabilities.localExecution ? "local" : snapshot.devices.find(device => device.approved)?.id || snapshot.devices[0]?.id || "");
      setDetailId(null);
    }
  }, [snapshot, device, local]);
  useEffect(() => {
    setDialog(previous => previous === "new" ? null : previous);
  }, [deviceId]);
  useEffect(() => {
    try { localStorage.setItem(collapsedProjectsKey, JSON.stringify(collapsedProjects)); } catch { /* Keep the in-memory preference when storage is unavailable. */ }
  }, [collapsedProjects]);
  useEffect(() => {
    try { localStorage.setItem(deviceSidebarKey, String(!sidebar)); } catch { /* Keep the current layout when storage is unavailable. */ }
  }, [sidebar]);
  const searching = !!workbench.search.trim();
  const groupProjects = useMemo(() => groupProjectThreads(workbench.threads, workbench.projectCatalog, workbench.search), [workbench.threads, workbench.projectCatalog, workbench.search]);
  const archivedGroups = useMemo(() => groupProjectThreads(workbench.archivedThreads, workbench.projectCatalog, workbench.search).filter(group => group.threads.length), [workbench.archivedThreads, workbench.projectCatalog, workbench.search]);
  const projects = workbench.projectCatalog.data;
  const key = workbench.draftKey;
  const draftsRestored = useRef(false);
  const savedDrafts = useRef(new Map<string, ComposerDraft>());
  const editingQueueRef = useRef<string | null>(null);
  const [editingQueue, setEditingQueue] = useState<string | null>(null);
  useEffect(() => {
    if (!android || !workbench.restoredDrafts || draftsRestored.current) return;
    draftsRestored.current = true;
    savedDrafts.current = new Map(Object.entries(workbench.restoredDrafts));
    setDrafts(previous => ({ ...workbench.restoredDrafts, ...previous }));
  }, [workbench.restoredDrafts]);
  useEffect(() => {
    if (!android || !draftsRestored.current) return;
    for (const [draftKey, value] of Object.entries(drafts)) {
      if (savedDrafts.current.get(draftKey) === value) continue;
      savedDrafts.current.set(draftKey, value);
      const thread = draftKey === key && workbench.thread?.relayDraft ? workbench.thread : null;
      void workbench.saveDraft(draftKey, value, thread).catch(error => {
        if (savedDrafts.current.get(draftKey) === value) savedDrafts.current.delete(draftKey);
        setError(message(error));
      });
    }
  }, [drafts]);
  useAndroidResume(refreshSnapshot, target => {
    if (target?.uri || target?.device) {
      clearTaskNavigation();
      setError("");
      setDetailId(null);
      setComposerOptions(false);
      setReference(null);
      setCommandDialog(null);
      setSidebarOverlay(false);
      setInspector(false);
      if (target.uri) openPair(target.uri);
      else if (target.device) {
        setDialog(null);
        setDeviceId(target.device);
        setPendingTarget(target);
      }
    } else if (workbench.selected && available) workbench.refresh();
  }, setError);
  useEffect(() => {
    if (!pendingTarget || pendingTarget.device !== deviceId) return;
    if (pendingTarget.threadId) {
      const { threadId, turnId, requestId, queue } = pendingTarget;
      const cached = turnId ? workbench.cachedDeliveryTurn(deviceId, threadId, turnId) : undefined;
      const alreadySelected = workbench.selected === threadId && workbench.thread?.id === threadId;
      if (!available) {
        if (turnId && cached) {
          setMobilePage("conversation");
          if (!alreadySelected) void workbench.open(threadId, undefined, { cachedTurnId: turnId });
          setDelivery({ scope: deviceKey(deviceId, threadId), turnId, locate: true });
          setPendingTarget(null);
        } else if (turnId) {
          const reason = !device ? "执行设备已移除或尚未配对" : device.state === "connected" ? "执行设备已暂停共享" : "执行设备当前离线";
          setError(`无法打开回合交付卡。${reason}。`);
          if (!device) setPendingTarget(null);
        }
        return;
      }
      setMobilePage("conversation");
      if (requestId !== undefined) void workbench.approvals.refresh(deviceId);
      if (turnId || requestId !== undefined || queue) setFocusedTask(pendingTarget);
      if (!cached || !alreadySelected || workbench.historyHit || workbench.opening) {
        void workbench.open(threadId, undefined, { preserveHistory: !turnId, cachedTurnId: turnId });
      }
    } else if (pendingTarget.requestId !== undefined) {
      setMobilePage("list");
      setError("此审批未关联会话。请先接续该设备上的相关会话，再处理审批。");
    } else if (device?.state === "pending") setDetailId(device.id);
    setPendingTarget(null);
  }, [pendingTarget, deviceId, available, device?.state, workbench.selected]);
  useEffect(() => {
    if (!android || !deviceId) return;
    localStorage.setItem("relay.mobile.device", deviceId);
    if (workbench.selected && workbench.thread?.id === workbench.selected) {
      localStorage.setItem("relay.mobile.thread." + deviceId, workbench.selected);
      localStorage.setItem("relay.mobile.archived." + deviceId, workbench.thread.relayArchived ? workbench.selected : "");
    }
  }, [deviceId, workbench.selected, workbench.thread?.id, workbench.thread?.relayArchived]);
  const restoredSelections = useRef(new Set<string>());
  useEffect(() => {
    if (!android || !available || workbench.selected || restoredSelections.current.has(deviceId)) return;
    restoredSelections.current.add(deviceId);
    const previous = localStorage.getItem("relay.mobile.thread." + deviceId);
    if (previous && !pendingTarget) void workbench.open(previous, localStorage.getItem("relay.mobile.archived." + deviceId) === previous ? true : undefined);
  }, [deviceId, available, workbench.selected, pendingTarget]);
  useEffect(() => { if (android) localStorage.setItem("relay.mobile.page", mobilePage); }, [mobilePage]);
  const backAction = useRef<() => boolean>(() => false);
  backAction.current = () => {
    if (reference) setReference(null);
    else if (commandDialog) setCommandDialog(null);
    else if (details) setDetailId(null);
    else if (dialog) setDialog(null);
    else if (approvalSheet) setApprovalSelection(null);
    else if (deliveryTurn) setDelivery(null);
    else if (composerOptions) setComposerOptions(false);
    else if (composer.current?.getAttribute("aria-expanded") === "true") composer.current.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    else if (sidebarOverlay) setSidebarOverlay(false);
    else if (inspector) setInspector(false);
    else if (mobile && mobilePage === "conversation") { clearTaskNavigation(); setMobilePage("list"); }
    else return false;
    return true;
  };
  useEffect(() => {
    window.__relayBack = () => backAction.current();
    return () => { delete window.__relayBack; };
  }, []);
  const draftState = drafts[key] || EMPTY_DRAFT;
  const draft = draftState.text;
  const signedOut = workbench.environment?.account?.requiresOpenaiAuth && !workbench.environment?.account?.account;
  const missingCodex = workbench.environment?.installed === false;
  const canCreate = available && !missingCodex && !signedOut && creatingProjectKey === null;
  const cwd = workbench.thread?.cwd || "";
  const [copiedPath, setCopiedPath] = useState("");
  useEffect(() => {
    if (!copiedPath) return;
    const timer = window.setTimeout(() => setCopiedPath(""), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedPath]);
  const draftContext = useMemo(() => ({ key, draft: draftState, cwd }), [key, draftState, cwd]);
  const activeDraft = useRef(draftContext); activeDraft.current = draftContext;
  const canCompose = editingQueue !== key && available && workbench.ready && !workbench.commandBusy && !workbench.opening && !workbench.thread?.relayArchived && !workbench.isArchiveBusy(workbench.selected || "") && !missingCodex && !signedOut;
  useEffect(() => {
    if (!available) return;
    let stopped = false;
    setModeCatalog({ device: deviceId, modes: [] });
    setPromptCatalog({ device: deviceId, commands: [] });
    void call(deviceId, "relay/prompts").then(result => {
      if (!Array.isArray(result.data)) throw new Error("自定义命令目录无效");
      const seen = new Set<string>();
      const commands = result.data.filter((prompt: Json) => typeof prompt.name === "string" && typeof prompt.content === "string").map((prompt: Json): SlashCommand => ({ id: "prompts:" + prompt.name.toLowerCase(), label: prompt.name, description: prompt.description || "自定义提示词", keywords: prompt.argumentHint, prompt: { content: prompt.content, argumentHint: prompt.argumentHint || "" } })).filter((command: SlashCommand) => { if (seen.has(command.id)) return false; seen.add(command.id); return true; });
      if (!stopped) setPromptCatalog({ device: deviceId, commands, error: result.errors?.join("；") });
    }).catch(error => { if (!stopped) setPromptCatalog({ device: deviceId, commands: [], error: message(error) }); });
    void call(deviceId, "collaborationMode/list").then(result => {
      if (!Array.isArray(result.data)) throw new Error("执行电脑未返回协作模式目录");
      if (!stopped) setModeCatalog({ device: deviceId, modes: result.data });
    }).catch(error => { if (!stopped) setModeCatalog({ device: deviceId, modes: [], error: message(error) }); });
    return () => { stopped = true; };
  }, [deviceId, available]);
  const planPreset = modeCatalog.device === deviceId ? modeCatalog.modes.find(mode => mode.mode === "plan") : undefined;
  const { model, effort, modelLabel, effortLabel, modelOptions, effortOptions, fastTierId, serviceTier, selectModel, selectEffort, modelForTurn } = resolveComposerModel({
    choice: workbench.modelChoice, models: workbench.models, settings: workbench.permissions,
    planModel: planPreset?.model, serviceTier: workbench.serviceTier,
    onChoice: modelChoice => workbench.chooseComposerOptions({ modelChoice }),
  });
  useEffect(() => {
    if (serviceTier === "default" && workbench.serviceTier !== serviceTier) workbench.chooseComposerOptions({ serviceTier });
  }, [key, serviceTier, workbench.serviceTier]);
  const persisted = !!workbench.selected && !workbench.thread?.relayHistoryPending && !workbench.thread?.relayDraft;
  const occupied = !!workbench.activeTurn || workbench.sending || !!workbench.queue.length || workbench.thread?.status?.type === "active";
  const commands = useMemo(() => [...SLASH_COMMANDS, ...(promptCatalog.device === deviceId ? promptCatalog.commands : [])].map(command => {
    let disabledReason: string | undefined;
    if (["compact", "fork", "review", "rename", "archive", "goal"].includes(command.id) && !persisted) disabledReason = "发送首条消息后可使用";
    if (["compact", "fork", "review", "archive"].includes(command.id) && occupied) disabledReason = "请等待当前回合结束并处理待发消息";
    if (["compact", "review", "fork", "archive"].includes(command.id) && workbench.requests.some(request => isThreadApproval(request, workbench.selected))) disabledReason = "请先处理当前会话的待办审批";
    if (command.id === "plan" && !planPreset && workbench.mode !== "plan") disabledReason = modeCatalog.error ? "执行电脑不支持计划模式，请升级 Codex" : "正在读取可用的协作模式";
    if (command.id === "fast" && !fastTierId) disabledReason = "当前模型未提供 Fast 服务档位";
    if (command.id === "reasoning" && !effortOptions.length) disabledReason = "当前模型未提供可选择的推理强度";
    if (command.id === "model" && !workbench.models.length) disabledReason = "执行电脑未提供可用模型";
    if (workbench.commandBusy) disabledReason = workbench.commandBusy;
    return { ...command, disabledReason };
  }), [deviceId, promptCatalog, persisted, occupied, planPreset, modeCatalog.error, fastTierId, effortOptions.length, workbench.models.length, workbench.mode, workbench.requests, workbench.selected, workbench.commandBusy]);
  const consumeDraft = (sent: ComposerDraft, draftKey: string, next = EMPTY_DRAFT) => setDrafts(previous => previous[draftKey] === sent ? { ...previous, [draftKey]: next } : previous);
  const sendMessage = (input: ComposerDraft, mode: CollaborationMode | undefined, {
    draftChange, applyModeOnAccept,
  }: { draftChange?: { expected: ComposerDraft; next: ComposerDraft }; applyModeOnAccept?: boolean } = {}) =>
    workbench.send(input, {
      model: modelForTurn(mode), effort, collaborationMode: mode, serviceTier, applyModeOnAccept,
      draftTransition: android && draftChange ? { key, ...draftChange } : undefined,
    });
  const togglePlan = () => {
    if (!planPreset && workbench.mode !== "plan") { setError("执行电脑未提供计划模式，请等待模式目录加载或升级 Codex。"); return; }
    workbench.chooseComposerOptions({ collaborationMode: workbench.mode === "plan" ? "default" : "plan" });
    composer.current?.focus();
  };
  const executeSlash = async (command: SlashCommand, preserveDraft = false) => {
    const selected = commands.find(item => item.id === command.id);
    if (!selected) { setError("未知命令，输入 / 查看可用命令。"); return; }
    if (selected.disabledReason) { setError(selected.disabledReason); return; }
    const sent = draftState, draftKey = key, parsed = parseSlash(draft);
    const preserved = !preserveDraft && draft.startsWith("/ ") ? editDraft(sent, draft.slice(2)) : undefined;
    const argument = preserveDraft || preserved ? "" : parsed?.argument || "";
    const scope = { device: deviceId, id: workbench.selected };
    const consume = (next?: ComposerDraft) => { if (!preserveDraft) consumeDraft(sent, draftKey, next || preserved || EMPTY_DRAFT); };
    try {
      if (selected.prompt) {
        try { consume(editDraft(sent, expandPrompt(selected.prompt.content, argument) + (preserved?.text ? "\n\n" + preserved.text : ""))); window.requestAnimationFrame(() => composer.current?.focus()); }
        catch {
          setCommandDialog({ kind: "prompt", device: deviceId, threadId: workbench.selected || "", argument, prompt: selected.prompt, initial: selected.id, suffix: preserved });
          consume();
        }
        return;
      }
      if (command.id === "plan") {
        const next = argument === "off" || argument === "default" ? "default" : argument ? "plan" : workbench.mode === "plan" ? "default" : "plan";
        if (argument && !["on", "off", "default"].includes(argument)) {
          if (!await sendMessage(editDraft(sent, argument), next, {
            draftChange: { expected: sent, next: EMPTY_DRAFT }, applyModeOnAccept: true,
          })) return;
        } else workbench.chooseComposerOptions({ collaborationMode: next });
        consume(); return;
      }
      if (command.id === "model" && argument) {
        if (!selectModel(argument)) throw new Error("未找到此模型，请使用 /model 从列表选择。");
        consume(); return;
      }
      if (command.id === "reasoning" && argument) {
        if (!selectEffort(argument === "default" ? "" : argument)) throw new Error("当前模型不支持此推理强度。");
        consume(); return;
      }
      if (command.id === "fast") {
        if (argument && !["on", "off"].includes(argument)) throw new Error("用法：/fast [on|off]");
        workbench.chooseComposerOptions({ serviceTier: argument === "off" || (!argument && serviceTier === fastTierId) ? "default" : fastTierId! });
        consume(); return;
      }
      if (command.id === "skills" || command.id === "apps") { consume(editDraft(sent, (command.id === "skills" ? "$" : "@") + argument + (preserved?.text ? " " + preserved.text : ""))); window.requestAnimationFrame(() => { composer.current?.focus(); composer.current?.setSelectionRange(1 + argument.length, 1 + argument.length); }); return; }
      if (command.id === "init") {
        const input = editDraft(sent, "请检查当前项目，并为项目创建或完善 AGENTS.md，记录项目结构、开发约定、常用命令和注意事项。" + (argument ? "\n补充要求：" + argument : ""));
        const mode = planPreset || workbench.collaborationMode ? workbench.mode : undefined;
        if (await sendMessage(input, mode, { draftChange: { expected: sent, next: preserved || EMPTY_DRAFT } })) consume();
        return;
      }
      if (command.id === "compact") { if (argument) throw new Error("/compact 不接受额外参数"); await workbench.runCommand("thread/compact/start", {}, scope); consume(); return; }
      if (command.id === "fork") { if (argument) throw new Error("/fork 不接受额外参数"); await workbench.runCommand("thread/fork", {}, scope); consume(); return; }
      if (command.id === "new") {
        if (argument) throw new Error("/new 不接受额外参数");
        if (!workbench.thread?.cwd) { beginNewThread(); consume(); return; }
        await workbench.create(workbench.thread.cwd, model, deviceId, workbench.thread.projectId); consume(); return;
      }
      if (command.id === "project") { beginNewThread(); consume(); return; }
      if (command.id === "archive") { if (argument) throw new Error("/archive 不接受额外参数"); if (workbench.thread && await workbench.changeArchive(workbench.thread, true)) consume(); return; }
      if (command.id === "settings") { setDialog("settings"); consume(); return; }
      if (command.id === "feedback") { setDialog("diagnostics"); consume(); return; }
      if (command.id === "rename" && argument) { await workbench.runCommand("thread/name/set", { name: argument }, scope); consume(); return; }
      const kind = (command.id === "usage" ? "status" : command.id) as CommandDialogState["kind"];
      const state: CommandDialogState = { kind, device: deviceId, threadId: workbench.selected || "", argument, initial: kind === "rename" ? threadTitle(workbench.thread || {}) : undefined };
      if (kind === "status") {
        state.info = { deviceName, "会话 ID": workbench.selected, "执行电脑": deviceName, "项目路径": workbench.thread?.cwd || "未指定", "模型": modelForTurn(workbench.collaborationMode) || modelLabel, "推理强度": effortLabel, "协作模式": workbench.mode === "plan" ? "计划模式" : "默认模式", "审批策略": typeof workbench.permissions?.approvalPolicy === "string" ? workbench.permissions.approvalPolicy : "未提供", "沙箱": workbench.permissions?.sandbox?.type || "未提供", "上下文用量": workbench.thread?.tokenUsage?.last?.totalTokens ?? workbench.thread?.tokenUsage?.total?.totalTokens ?? "未提供", "上下文窗口": workbench.thread?.tokenUsage?.modelContextWindow ?? "未提供" };
        state.load = () => call(scope.device, "account/rateLimits/read");
      }
      if (kind === "mcp") state.load = () => readMcpCatalog(scope.device, persisted ? scope.id : undefined);
      if (kind === "goal") state.load = () => workbench.loadGoal(scope.device, state.threadId);
      setCommandDialog(state); consume();
    } catch (error) { setError(message(error)); }
  };
  const send = async () => {
    if (!canCompose || workbench.steering || !draft.trim()) return;
    if (draft.trim() === "/") { composer.current?.focus(); composer.current?.setSelectionRange(1, 1); return; }
    const slash = parseSlash(draft);
    if (slash) {
      const command = commands.find(command => command.id === slash.id);
      if (command) await executeSlash(command);
      else {
        try {
          const { skills, errors } = await readSkillCatalog(deviceId, cwd);
          if (activeDraft.current !== draftContext) return;
          const skill = skills.find(skill => skill.name.toLowerCase() === slash.id);
          if (!skill) throw new Error(errors.length ? errors.join("；") : `未知命令 /${slash.id}，输入 / 查看可用命令。`);
          const next = insertMention(draftState, 0, draft.indexOf("/") + slash.id.length + 1, skill);
          consumeDraft(draftState, key, next.draft);
          window.requestAnimationFrame(() => {
            if (activeDraft.current.key !== key || activeDraft.current.cwd !== cwd || activeDraft.current.draft !== next.draft) return;
            composer.current?.focus();
            composer.current?.setSelectionRange(next.caret, next.caret);
          });
        } catch (error) {
          if (activeDraft.current === draftContext) setError(message(error));
        }
      }
      return;
    }
    const sent = draftState, draftKey = key;
    if (await sendMessage(sent, workbench.collaborationMode, { draftChange: { expected: sent, next: EMPTY_DRAFT } })) consumeDraft(sent, draftKey);
  };
  const implementPlan = async (plan: string) => {
    if (!canCompose || !planPreset) return;
    await sendMessage({ text: "请按以下计划开始实施：\n\n" + plan, mentions: [] }, "default", { applyModeOnAccept: true });
  };
  const implementPlanRef = useRef(implementPlan); implementPlanRef.current = implementPlan;
  const onImplementPlan = useCallback((plan: string) => { void implementPlanRef.current(plan); }, []);
  const applyCommand = async (value: Json) => {
    if (!commandDialog) return;
    if (commandDialog.device !== deviceId || commandDialog.threadId !== workbench.selected) throw new Error("会话或设备已变化，请重新打开命令");
    const scope = { device: commandDialog.device, id: commandDialog.threadId };
    if (commandDialog.kind === "prompt") {
      if (draftState.text.trim() && draftState !== commandDialog.suffix) throw new Error("输入框中已有新草稿，请先关闭命令并处理草稿");
      const text = expandPrompt(commandDialog.prompt!.content, value.value);
      const next = commandDialog.suffix ? editDraft(commandDialog.suffix, text + "\n\n" + commandDialog.suffix.text) : { text, mentions: [] };
      setDrafts(previous => ({ ...previous, [key]: next }));
      window.requestAnimationFrame(() => composer.current?.focus());
    }
    else if (commandDialog.kind === "model") {
      if (!selectModel(value.value)) throw new Error("此模型已不可用");
    }
    else if (commandDialog.kind === "reasoning") {
      if (!selectEffort(value.value)) throw new Error("当前模型不支持此推理强度。");
    }
    else if (commandDialog.kind === "rename") await workbench.runCommand("thread/name/set", { name: value.value }, scope);
    else if (commandDialog.kind === "review") await workbench.runCommand("review/start", value, scope);
    else if (commandDialog.kind === "goal") await workbench.runCommand(value.action === "clear" ? "thread/goal/clear" : "thread/goal/set", value.action === "clear" ? {} : value.action === "status" ? { status: value.status } : value, scope);
  };
  const queueing = !!workbench.activeTurn || workbench.sending || workbench.queue.length > 0;
  const steerTurnId = workbench.environment?.capabilities?.turnSteer === true ? workbench.activeTurn?.id : undefined;
  const canSteer = canCompose && !!steerTurnId && !workbench.steering && !!draft.trim() && draft.trim() !== "/" && !parseSlash(draft);
  const steerMessage = async () => {
    if (!canSteer || !steerTurnId) return;
    const sent = draftState;
    setError("");
    if (await workbench.steer(sent, steerTurnId)) consumeDraft(sent, key);
  };
  const editQueued = async (id: string) => {
    if (draft.length || editingQueueRef.current !== null) return;
    editingQueueRef.current = key;
    setEditingQueue(key);
    try {
      const restored = await workbench.restoreQueued(id, android);
      if (!restored) return;
      if (android) savedDrafts.current.set(key, restored);
      setDrafts(previous => ({ ...previous, [key]: restored }));
      if (activeDraft.current.key !== key) return;
      window.requestAnimationFrame(() => {
        if (activeDraft.current.key !== key || activeDraft.current.draft !== restored) return;
        composer.current?.focus();
        composer.current?.setSelectionRange(restored.text.length, restored.text.length);
      });
    } finally {
      editingQueueRef.current = null;
      setEditingQueue(null);
    }
  };
  useEffect(() => {
    if (composer.current && (!mobile || mobilePage === "conversation")) { composer.current.style.height = "auto"; composer.current.style.height = `${Math.min(composer.current.scrollHeight, 180)}px`; }
  }, [draft, workbench.selected, mobile, mobilePage]);
  const openCommands = () => {
    if (!canCompose) return;
    if (mobile) setMobilePage("conversation");
    const menuText = commandMenuText(draft, commands);
    setDrafts(previous => ({ ...previous, [key]: editDraft(draftState, menuText) }));
    window.requestAnimationFrame(() => { composer.current?.focus(); composer.current?.setSelectionRange(1, 1); });
  };
  const shortcuts = useRef({ canCreate, modalOpen, sidebarOverlay, inspectorDrawer, canCompose, openCommands });
  shortcuts.current = { canCreate, modalOpen, sidebarOverlay, inspectorDrawer, canCompose, openCommands };
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || shortcuts.current.modalOpen || shortcuts.current.sidebarOverlay || shortcuts.current.inspectorDrawer) return;
      if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && shortcuts.current.canCompose && !(event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])"))) { event.preventDefault(); shortcuts.current.openCommands(); return; }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
        if (event.key.toLowerCase() === "k") {
          event.preventDefault();
          if (mobile) setMobilePage("list");
          requestAnimationFrame(() => searchInput.current?.focus());
        }
        if (event.key.toLowerCase() === "n") { event.preventDefault(); if (shortcuts.current.canCreate) beginNewThread(); }
        if (event.key === ",") { event.preventDefault(); setDialog("settings"); }
      }
    };
    window.addEventListener("keydown", handle); return () => window.removeEventListener("keydown", handle);
  }, [beginNewThread, mobile]);

  const action = async (name: string, args: Json = {}) => {
    try { await command(name, args); await refresh(); }
    catch (error) { setError(message(error)); }
  };
  const toggleSharing = async () => {
    setSharingBusy(true);
    await action("set_sharing", { enabled: !snapshot?.settings.sharing });
    setSharingBusy(false);
  };
  const reconnectDevice = async (id: string) => {
    setReconnectingId(id);
    setError("");
    try { await action("reconnect_device", { id }); }
    finally { setReconnectingId(null); }
  };
  const createThread = async (cwd: string, project?: CodexProject) => {
    if (creatingThread.current) throw new Error("正在创建会话，请稍候");
    if (project && !project.native) throw new Error("此版本 Codex 不支持保存原生项目归属，请升级 Codex 后在项目中新建会话。");
    clearTaskNavigation();
    const target = deviceId;
    creatingThread.current = true;
    setCreatingProjectKey(deviceKey(target, project?.id || "unassigned"));
    try {
      await workbench.create(cwd, model, target, project?.id);
      setMobilePage("conversation");
      setCollapsedProjects(previous => { const next = { ...previous, [deviceKey(target, project?.id || "unassigned")]: false }; if (project) for (const root of project.rootPaths) delete next[deviceKey(target, root)]; return next; });
    } finally {
      creatingThread.current = false;
      setCreatingProjectKey(null);
    }
  };
  const selectInboxTask = (target: InboxTarget) => {
    clearTaskNavigation();
    setDialog(null);
    setSidebarOverlay(false);
    setError("");
    setDeviceId(target.device);
    setPendingTarget(target);
  };
  useEffect(() => {
    if (!approvalSelection) return;
    if (!mobile && sheetRequests.length) {
      const card = document.getElementById("approval-" + sheetRequests[0].id);
      card?.focus();
      card?.scrollIntoView({ block: "nearest" });
    }
    if (!mobile || !sheetRequests.length) setApprovalSelection(null);
  }, [approvalSelection, sheetRequests.length, mobile]);
  const seekDelivery = async (target: DeliveryTarget) => {
    const revision = navigationRevision.current;
    const current = () => revision === navigationRevision.current;
    if (workbench.selected && workbench.cachedDeliveryTurn(deviceId, workbench.selected, target.turnId)) {
      setDelivery(target);
      setDeliverySearch(null);
      return;
    }
    if (workbench.historyError && !workbench.olderCursor) {
      setDeliverySearch({ ...target, status: "error", error: workbench.historyError });
      return;
    }
    setDeliverySearch({ ...target, status: "loading" });
    try {
      const result = await workbench.older({ turnId: target.turnId, maxPages: 5, current });
      if (!current()) return;
      if (result === "found") setDelivery(target);
      setDeliverySearch(result === "more" ? { ...target, status: "more" }
        : result === "missing" ? { ...target, status: "error", error: "会话历史中未找到该回合。" }
          : result === "cancelled" ? { ...target, status: "more" } : null);
    } catch (error) {
      if (current()) setDeliverySearch({ ...target, status: "error", error: message(error) });
    }
  };
  const pendingApprovals = workbench.approvals.devices[deviceId];
  useEffect(() => {
    if (!focusedTask || focusedTask.device !== deviceId || focusedTask.threadId !== workbench.selected || workbench.opening) return;
    if (focusedTask.turnId) {
      const target = { scope: approvalScope, turnId: focusedTask.turnId, locate: true };
      if (workbench.cachedDeliveryTurn(deviceId, workbench.selected, focusedTask.turnId)) setDelivery(target);
      else if (available) void seekDelivery(target);
      else setDeliverySearch({ ...target, status: "error", error: "连接恢复后可以继续查找。" });
    } else if (focusedTask.queue) {
      queueSection.current?.focus();
      queueSection.current?.scrollIntoView?.({ block: "nearest" });
    } else {
      if (pendingApprovals?.loading) return;
      const id = String(focusedTask.requestId);
      if (workbench.ready && approvalForThread.some(request => String(request.id) === id)) setApprovalSelection({ scope: approvalScope, id });
      else if (pendingApprovals?.error) setError("无法读取该设备的待审批，请在任务收件箱重试。");
      else if (!workbench.ready) setError("会话暂未接续，请接续后处理审批。");
      else setError("此审批已处理或已失效。");
    }
    setFocusedTask(null);
  }, [focusedTask, deviceId, available, workbench.selected, workbench.ready, workbench.opening, approvalForThread, approvalScope, pendingApprovals]);
  const renderProjectGroups = (groups: ProjectGroup[], archived: boolean) => groups.map(group => {
    const { threads } = group;
    const cwd = group.rootPaths[0];
    const key = deviceKey(deviceId, archived ? `archived:${group.id}` : group.id);
    const savedCollapse = collapsedProjects[key] ?? (!archived && group.rootPaths.some(root => collapsedProjects[deviceKey(deviceId, root)]));
    const collapsed = !searching && !!savedCollapse;
    const listId = `project-${encodeURIComponent(key)}`;
    const projectTitle = group.rootPaths.length ? `${group.name}\n${group.rootPaths.join("\n")}` : "未归属于 Codex 项目的会话";
    const projectName = <><Folder size={13} aria-hidden="true" /><span className="project-name">{group.name}</span></>;
    return <div className="project-group" key={group.id}>
      <div className="project-heading">
        {searching ? <h2 className="project-title" title={projectTitle}>{projectName}</h2> : (
          <button className="project-toggle" title={projectTitle} aria-expanded={!collapsed} aria-controls={listId} onClick={() => setCollapsedProjects(previous => {
            const next = { ...previous, [key]: !collapsed };
            if (!archived) for (const root of group.rootPaths) delete next[deviceKey(deviceId, root)];
            return next;
          })}>
            <ChevronRight size={12} className={collapsed ? "" : "expanded"} aria-hidden="true" />{projectName}
          </button>
        )}
        {!archived && group.project && cwd && <button className="icon-button project-new" title={!group.project.native ? "此版本 Codex 不支持保存原生项目归属，请升级后新建会话" : creatingProjectKey === key ? "正在创建会话…" : `在 ${group.name} 中新建会话`} aria-label={`在 ${group.name} 中新建会话`} aria-busy={creatingProjectKey === key} disabled={!canCreate || !group.project.native} onClick={() => { setError(""); void createThread(cwd, group.project).catch(error => setError(message(error))); }}>{creatingProjectKey === key ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}</button>}
      </div>
      <div className="project-children" id={listId} hidden={collapsed}>{threads.map(thread => {
        const busy = workbench.isArchiveBusy(thread.id);
        const reason = archived ? "" : workbench.archiveReason(thread);
        const actionLabel = archived ? "恢复会话" : "归档会话";
        const tooltip = () => {
          const date = relativeTime(thread.updatedAt || thread.createdAt);
          return [threadTitle(thread), date && `更新于：${date}`].filter(Boolean).join("\n");
        };
        return <div key={thread.id} className={`thread-row ${workbench.selected === thread.id ? "selected" : ""} ${busy ? "is-busy" : ""}`} aria-busy={busy}>
          <button className={`thread-item ${workbench.selected === thread.id ? "selected" : ""}`} title={tooltip()} onMouseEnter={event => { event.currentTarget.title = tooltip(); }} onFocus={event => { event.currentTarget.title = tooltip(); }} disabled={!available || busy} onClick={() => { clearTaskNavigation(); setError(""); setMobilePage("conversation"); void workbench.open(thread.id, archived); }}>
            <div className="thread-item-heading"><span className="thread-item-title">{threadTitle(thread)}</span>{!archived && thread.status?.type === "active" && <span className="thread-meta"><span className="status-dot connected" /></span>}</div>
          </button>
          <button className="icon-button thread-archive" title={reason || actionLabel} aria-label={`${actionLabel}：${threadTitle(thread)}`} disabled={!available || busy || !!reason} onClick={() => { setError(""); void workbench.changeArchive(thread, !archived); }}>{busy ? <Loader2 size={16} className="spin" /> : archived ? <ArchiveRestore size={16} /> : <Archive size={16} />}</button>
        </div>;
      })}{!threads.length && (archived ? !workbench.archivedLoading && !workbench.archivedError : !workbench.loading && !workbench.listError) && <div className="project-empty">{searching ? "没有匹配的会话" : (archived ? workbench.archivedNextCursor : workbench.nextCursor) ? "更多会话尚未加载" : "暂无会话"}</div>}</div>
    </div>;
  });

  const canTogglePlan = canCompose && (!!planPreset || workbench.mode === "plan");
  const composerSelectors = <div className="composer-selectors">
    <button type="button" className={`composer-mode ${workbench.mode === "plan" ? "is-plan" : ""}`} aria-pressed={workbench.mode === "plan"} disabled={!canTogglePlan} title="Shift + Tab 切换计划模式" onClick={togglePlan}>{workbench.mode === "plan" ? "计划模式" : "默认模式"}</button>
    {serviceTier && serviceTier !== "default" && <span className="composer-tier">Fast</span>}
    <select aria-label="选择模型" title={modelLabel} value={model} disabled={!canCompose} onChange={event => selectModel(event.target.value)}>
      {modelOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
    {!!effortOptions.length && <select aria-label="推理强度" value={effort} disabled={!canCompose} onChange={event => selectEffort(event.target.value)}>
      <option value="">默认强度</option>
      {effortOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>}
  </div>;
  const newThreadButton = <button className="primary new-thread-button" title={`新建会话 (${modifier}+N)`} disabled={!canCreate} onClick={beginNewThread}><Plus size={17} />新建会话</button>;
  const canReconnect = device && !["pending", "connected", "credentialMissing"].includes(device.state);
  const reconnecting = device && (reconnectingId === device.id || device.state === "connecting" || device.state === "handshaking");
  const reconnectButton = canReconnect && <button className="primary" disabled={reconnectingId !== null || reconnecting} onClick={() => void reconnectDevice(device.id)}><RefreshCw size={15} />{reconnecting ? "正在连接…" : "重新连接"}</button>;
  const blockedState = (() => {
    if (booting) return <div className="view-state" role="status"><Loader2 className="spin" size={22} aria-hidden="true" /><h2>正在准备工作空间</h2></div>;
    if (startupError) return <div className="view-state"><AlertCircle size={22} /><h2>无法读取工作空间</h2><p role="alert">{startupError}</p><button className="primary" onClick={retryStartup}><RefreshCw size={15} />重试读取</button></div>;
    if (!native) return <div className="view-state"><Monitor size={22} /><h2>浏览器预览</h2><p>请打开 Relay 应用，连接执行电脑并继续会话。</p></div>;
    if (!available && !device) return <div className="view-state"><Monitor size={22} /><h2>添加执行电脑</h2><p>配对后可查看和继续这台电脑上的 Codex 会话。</p><button className="primary" onClick={() => openPair()}><Plus size={17} />添加设备</button></div>;
    if (!available && device) {
      const waiting = ["connecting", "handshaking", "waiting"].includes(device.state);
      return <div className="view-state">
        {reconnecting ? <Loader2 className="spin" size={22} aria-hidden="true" /> : <Monitor size={22} />}
        <h2 role={waiting ? "status" : undefined}>{device.state === "connected" ? "对方已暂停共享" : device.state === "pending" && !device.approved ? "确认设备身份" : deviceStateLabel(device.state)}</h2>
        {device.error ? <p role="status" className="state-detail">{device.error}</p> : device.state === "connected" && <p className="state-detail">请在 {deviceName} 上开启共享。</p>}
        <div className="view-state-actions">
          {reconnectButton}
          <button className={canReconnect ? "secondary" : "primary"} onClick={() => setDetailId(device.id)}>{device.state === "pending" && !device.approved ? "确认配对" : "设备详情"}</button>
        </div>
      </div>;
    }
    if (missingCodex || signedOut) return <div className="view-state">
      <AlertCircle size={22} /><h2>{signedOut ? "Codex 未登录" : "未找到 Codex"}</h2>
      <p>{signedOut ? <>在执行电脑运行 <code>codex login</code>，登录后刷新会话列表。</> : "在执行电脑安装 Codex，或在设置中指定可执行文件。"}</p>
      <button className="primary" disabled={signedOut && workbench.loading} onClick={() => { if (signedOut) workbench.refresh(); else if (local) setDialog("settings"); else setDetailId(deviceId); }}>{signedOut ? "刷新会话" : local ? "设置 Codex" : "设备详情"}</button>
    </div>;
    return null;
  })();
  const errorInList = mobile && mobilePage === "list";
  const errorBanner = errorText && <div className="error-banner" role="alert" inert={inspectorDrawer}><AlertCircle size={15} /><span>{errorText}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setError("")}><X size={14} /></button></div>;
  return <div className={`app-frame ${windowMaximized ? "is-maximized" : ""} ${android ? "is-android" : ""} ${mobile ? "is-mobile view-" + mobilePage : ""}`}>
    {!android && <WindowTitlebar onError={setError} onMaximizedChange={setWindowMaximized} />}
    <div className={`app-shell ${!sidebarExpanded ? "sidebar-collapsed" : ""}`}>
    <div className="device-slot" inert={modalOpen || inspectorDrawer}>
    <aside className={`device-sidebar ${sidebarOverlay ? "is-overlay" : ""}`} id="device-sidebar" ref={devicePanel} tabIndex={sidebarOverlay ? -1 : undefined} role={sidebarOverlay ? "dialog" : undefined} aria-modal={sidebarOverlay || undefined} aria-label="设备与设置">
      <div className="device-sidebar-header">
        <h2 className="device-sidebar-title">设备</h2>
        <div className="sidebar-actions"><button className="icon-button" title="添加设备" aria-label="添加设备" disabled={native && !snapshot} onClick={() => openPair()}><Plus size={17} /></button>
        <button className="icon-button sidebar-toggle" title={sidebarExpanded ? "收起设备栏" : "展开设备栏"} aria-label={sidebarExpanded ? "收起设备栏" : "展开设备栏"} aria-expanded={sidebarExpanded} aria-controls="device-sidebar" onClick={toggleSidebar}>{sidebarExpanded ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}</button></div>
      </div>
      {!android && snapshot?.capabilities.localExecution !== false && <button className={`device-item ${local ? "selected" : ""}`} title={`${snapshot?.settings.identity.name || "这台电脑"} · ${native ? "本机 Codex" : "桌面预览"}`} aria-label={`${snapshot?.settings.identity.name || "这台电脑"}（本机）`} aria-pressed={local} onClick={() => { clearTaskNavigation(); setDeviceId("local"); setSidebarOverlay(false); setError(""); }}><span className="device-icon"><Laptop size={19} /><span className={`status-dot device-status ${native && snapshot ? "connected" : ""}`} aria-hidden="true" /></span><span className="device-copy"><strong>{snapshot?.settings.identity.name || "这台电脑"}</strong></span></button>}
      <div className="paired-devices">
        {snapshot?.devices.map(device => <div className="device-row" key={device.id}><button className={`device-item ${deviceId === device.id ? "selected" : ""}`} title={`${device.peer?.name || "等待设备加入"} · ${deviceStateLabel(device.state)}`} aria-label={`${device.peer?.name || "等待设备加入"} · ${deviceStateLabel(device.state)}`} aria-pressed={deviceId === device.id} onClick={() => { clearTaskNavigation(); setDeviceId(device.id); setMobilePage("list"); setSidebarOverlay(false); setError(""); if (device.state === "pending" && !device.approved) setDetailId(device.id); }}><span className="device-icon"><Monitor size={19} /><span className={`status-dot device-status ${device.state}`} aria-hidden="true" /></span><span className="device-copy"><strong>{device.peer?.name || "等待设备加入"}</strong>{(device.state !== "connected" || !device.peerSharing) && <small>{device.state === "connected" ? "共享已暂停" : deviceStateLabel(device.state)}</small>}</span></button><button className="device-more icon-button" title="设备详情" aria-label={`${device.peer?.name || "设备"}详情`} onClick={() => setDetailId(device.id)}><MoreHorizontal size={16} /></button></div>)}
      </div>
      <div className="sidebar-bottom">{mobile && <button className="sidebar-footer-button" onClick={() => setDialog("help")}><CircleHelp size={18} />使用帮助</button>}{!android && snapshot?.capabilities.hostSharing !== false && <button className={`sidebar-footer-button sharing-toggle ${snapshot?.settings.sharing ? "is-sharing" : ""}`} role="switch" aria-checked={!!snapshot?.settings.sharing} aria-label="共享这台电脑" title={snapshot?.settings.sharing ? "本机共享已开启，点击暂停" : "本机共享已暂停，点击开启"} disabled={!native || !snapshot || sharingBusy} onClick={() => void toggleSharing()}><ShieldCheck size={18} /><span className="sidebar-footer-label">共享这台电脑</span><span className={`switch ${snapshot?.settings.sharing ? "on" : ""}`} aria-hidden="true"><span /></span></button>}<button className="sidebar-footer-button" title={`设置 (${modifier}+,)`} aria-label="设置" onClick={() => setDialog("settings")}><Settings2 size={18} /><span className="sidebar-footer-label">设置</span></button><button className={`sidebar-footer-button ${snapshot?.diagnostics.length ? "has-diagnostics" : ""}`} title={snapshot?.diagnostics.length ? `连接诊断：${snapshot.diagnostics.length} 条记录` : "连接诊断"} aria-label="连接诊断" onClick={() => setDialog("diagnostics")}><Activity size={18} /><span className="sidebar-footer-label">连接诊断</span><span className={`footer-meta ${snapshot?.diagnostics.length ? "diagnostic-count" : ""}`}>{snapshot?.diagnostics.length || ""}</span></button></div>
    </aside>
    </div>
    {sidebarOverlay && <div className="sidebar-backdrop" aria-hidden="true" onMouseDown={() => setSidebarOverlay(false)} />}

    <aside className="thread-sidebar" aria-label="会话列表" inert={modalOpen || sidebarOverlay || inspectorDrawer}>
      {errorInList && errorBanner}
      <div className="thread-sidebar-top">
        {mobile ? <button className="mobile-device-picker" aria-expanded={sidebarOverlay} aria-controls="device-sidebar" onClick={() => setSidebarOverlay(true)}>
          <span className={`status-dot ${available ? "connected" : ""}`} aria-hidden="true" />
          <strong title={device ? deviceName : undefined}>{device ? deviceName : local && snapshot?.capabilities.localExecution ? deviceName : "选择电脑"}</strong>
          <ChevronDown size={16} aria-hidden="true" />
        </button> : <h1>会话</h1>}
        <div className="sidebar-actions">
          {available && <button className="icon-button" aria-label="刷新会话" title="刷新会话" disabled={workbench.loading || workbench.archivedLoading || workbench.opening} onClick={() => workbench.refresh()}><RefreshCw size={16} className={workbench.loading || workbench.archivedLoading ? "spin" : undefined} /></button>}
          {mobile && <button className="icon-button" aria-label="设置" onClick={() => setDialog("settings")}><Settings2 size={20} /></button>}
          {!mobile && available && !blockedState && newThreadButton}
        </div>
      </div>
      {mobile && available && !blockedState && <div className="mobile-thread-action">{newThreadButton}</div>}
      {available && <div className="search-box"><Search size={15} /><input ref={searchInput} onFocus={() => setMobilePage("list")} value={workbench.search} placeholder="搜索会话" aria-label="搜索会话" title={`搜索会话 (${modifier}+K)`} onChange={event => workbench.setSearch(event.target.value)} />
        <button type="button" className="secondary small body-search-trigger" disabled={workbench.environment?.capabilities?.threadSearch !== true} title="搜索对话正文（执行电脑需支持正文搜索）" onClick={() => setDialog("search-body")}>搜正文</button>
      </div>}
      <button className="inbox-nav" onClick={() => setDialog("inbox")}><Inbox size={15} aria-hidden="true" />任务收件箱<ChevronRight size={13} aria-hidden="true" /></button>
      <div className="thread-list">
        {mobile && blockedState}
        {available ? <>
          {workbench.projectsError && <div className="project-sync-error" role="status"><AlertCircle size={14} /><span>{workbench.projectsError}</span></div>}
          {workbench.listError && !missingCodex && !signedOut && <div className="list-feedback" role="alert"><strong>无法读取会话</strong><p>{workbench.listError}</p><button className="secondary small" onClick={() => workbench.nextCursor ? void workbench.loadMore() : void workbench.retryThreads()}><RefreshCw size={14} />重试读取</button></div>}
          {!blockedState && !workbench.threads.length && !workbench.listError && (workbench.loading || workbench.projectsLoading) && <div className="list-loading" role="status"><Loader2 size={17} className="spin" aria-hidden="true" />{workbench.loading ? "正在读取会话…" : "正在同步 Codex 项目…"}</div>}
          {renderProjectGroups(groupProjects, false)}
          {!blockedState && !groupProjects.length && !workbench.loading && !workbench.projectsLoading && !workbench.listError && !workbench.nextCursor && <div className="list-feedback">
            <strong>{searching ? "没有匹配的会话" : "暂无会话"}</strong>
            {searching && <button className="secondary small" onClick={() => { workbench.setSearch(""); searchInput.current?.focus(); }}>清除搜索</button>}
          </div>}
          {workbench.nextCursor && !workbench.listError && <button className="load-older" disabled={workbench.loading} onClick={() => void workbench.loadMore()}>{workbench.loading ? "正在读取更多会话…" : "加载更多会话"}</button>}
        </> : null}
      </div>
      {available && <section className="archive-section" aria-label="已归档会话">
        <button className="archive-toggle" aria-expanded={workbench.archiveExpanded} aria-controls="archived-thread-list" onClick={workbench.toggleArchive}>
          <ChevronRight size={14} className={workbench.archiveExpanded ? "expanded" : ""} /><Archive size={15} /><span>已归档</span>
        </button>
        <div className="archived-thread-list" id="archived-thread-list" hidden={!workbench.archiveExpanded} aria-busy={workbench.archivedLoading}>
          {workbench.archiveExpanded && <>
            {renderProjectGroups(archivedGroups, true)}
            {workbench.archivedLoading && !workbench.archivedThreads.length && <div className="list-loading"><Loader2 size={16} className="spin" />正在读取已归档会话…</div>}
            {workbench.archivedError && <div className="archive-list-error" role="status"><p>{workbench.archivedError}</p><button className="text-button" disabled={!available || workbench.archivedLoading} onClick={() => void workbench.retryArchived()}><RefreshCw size={13} />重试读取</button></div>}
            {!workbench.archivedThreads.length && !workbench.archivedLoading && !workbench.archivedError && <div className="archive-list-empty">{!available ? "连接设备后可查看归档会话。" : searching ? "没有匹配的已归档会话。" : "暂无已归档会话。"}</div>}
            {workbench.archivedNextCursor && <button className="load-older" disabled={!available || workbench.archivedLoading} onClick={() => void workbench.loadMoreArchived()}>加载更多已归档会话</button>}
          </>}
        </div>
      </section>}
    </aside>

    <main className="workspace" onFocus={() => setMobilePage("conversation")} ref={workspace} inert={modalOpen || sidebarOverlay}>
      <header className="workspace-toolbar" data-tauri-drag-region inert={inspectorDrawer}>
        <div className="toolbar-leading">{mobile && <button className="icon-button mobile-back" aria-label="返回会话列表" onClick={() => { clearTaskNavigation(); setMobilePage("list"); }}><ArrowLeft size={22} /></button>}{workbench.thread && <div className="toolbar-title"><strong title={threadTitle(workbench.thread)}>{threadTitle(workbench.thread)}</strong>{workbench.thread.cwd && <button className="toolbar-path" title={`复制项目路径：${workbench.thread.cwd}`} onClick={() => { setCopiedPath(""); void copyText(cwd).then(() => setCopiedPath(cwd)).catch(error => setError(message(error))); }}>{copiedPath === cwd ? "已复制项目路径" : cwd}</button>}</div>}</div>
        <div className="toolbar-trailing">
          {local ? <div className="execution-device" title={`当前执行电脑：${deviceName}（本机）`}><span className={`status-dot ${available ? "connected" : ""}`} /><Laptop size={13} /><span>{deviceName}</span></div> : <button className={`execution-device ${!available ? "is-offline" : ""}`} aria-label={`当前执行电脑：${deviceName} · ${connectionLabel}，查看设备详情`} title={`当前执行电脑：${deviceName} · ${connectionLabel}，查看设备详情`} onClick={() => setDetailId(deviceId)}><span className={`status-dot ${available ? "connected" : ""}`} /><Monitor size={13} /><span>{deviceName}</span>{!available && <span className="execution-connection">{connectionLabel}</span>}<ChevronDown size={12} /></button>}
          {workbench.thread && <button className="icon-button" aria-label="会话状态" title="会话状态" disabled={!available || !!workbench.commandBusy} onClick={() => { void executeSlash(commands.find(command => command.id === "status")!, true); }}><ShieldCheck size={18} /></button>}
          <button className={`icon-button ${inspector ? "active" : ""}`} aria-label="文件变更检查器" title="文件变更" aria-pressed={inspector} aria-expanded={inspector} aria-controls="file-inspector" onClick={() => { setSidebarOverlay(false); setInspector(previous => !previous); }}><FileCode2 size={18} /></button>
          <button className="icon-button" title="使用帮助" aria-label="使用帮助" onClick={() => setDialog("help")}><CircleHelp size={18} /></button>
        </div>
      </header>
      {!errorInList && errorBanner}
      {["available", "downloading", "ready", "installing"].includes(updates.status.phase) && <div className="update-banner" role="status" inert={modalOpen || inspectorDrawer}><RefreshCw size={15} className={updates.status.phase === "downloading" || updates.status.phase === "installing" ? "spin" : ""} /><span>{updates.status.phase === "downloading" ? `正在下载 Relay 更新 · ${updateProgress(updates.status)}` : updates.status.phase === "ready" ? `Relay ${updates.status.version} 已准备好安装` : updates.status.phase === "installing" ? "正在安装 Relay 更新…" : `Relay ${updates.status.version} 可更新`}</span><button className="secondary small" onClick={() => setDialog("settings")}>查看更新</button></div>}
      <div className="workspace-content">
        <div className="conversation-column" inert={inspectorDrawer}>
          {workbench.selected && workbench.thread ? <>
            <div className="conversation-notices">
              {available && (missingCodex || signedOut) && blockedState}
              {!available && <div className="session-banner" role="status"><AlertCircle size={16} /><div><strong>{connectionLabel}</strong>{device?.error && <p>{device.error}</p>}</div>
                {canReconnect && <button className="secondary small" disabled={reconnectingId !== null || reconnecting} onClick={() => void reconnectDevice(device.id)}><RefreshCw size={13} />{reconnecting ? "正在连接…" : "重新连接"}</button>}
              </div>}
              {available && workbench.opening && !workbench.ready && !workbench.resumeError && <div className="session-banner" role="status"><Loader2 size={16} className="spin" aria-hidden="true" /><strong>{workbench.thread.turns?.length ? "正在同步会话…" : "正在读取会话…"}</strong></div>}
              {available && !workbench.thread.relayArchived && !workbench.ready && !workbench.opening && !workbench.resumeError && <div className="session-banner" role="status"><strong>尚未接续</strong></div>}
              {available && workbench.resumeError && <div className="session-banner" role="status"><AlertCircle size={16} /><div><strong>暂时无法接续 · 仅查看历史</strong><p>{workbench.resumeError}</p></div><button className="secondary small" disabled={workbench.opening} onClick={() => { if (workbench.selected) void workbench.open(workbench.selected, false, { preserveHistory: true }); }}><RefreshCw size={13} />重试接续</button></div>}
            {workbench.thread.relayArchived && <div className="session-banner archived-banner" role="status"><Archive size={16} /><div><strong>此会话已归档</strong></div><button className="secondary small" disabled={!available || workbench.opening || workbench.isArchiveBusy(workbench.thread.id)} onClick={() => { setError(""); void workbench.changeArchive(workbench.thread!, false); }}><ArchiveRestore size={14} />{workbench.isArchiveBusy(workbench.thread.id) ? "正在恢复…" : "恢复会话"}</button></div>}
            {workbench.historyError && <div className="session-banner history-warning" role="status"><AlertCircle size={15} /><div><strong>无法读取完整历史</strong><p>{workbench.historyError}</p></div>{!workbench.resumeError && <button className="secondary small" disabled={!available || workbench.opening} onClick={() => { if (workbench.selected) void workbench.open(workbench.selected, !!workbench.thread?.relayArchived, { preserveHistory: true }); }}><RefreshCw size={13} />重试读取</button>}</div>}
            </div>
            {currentDeliverySearch && <div className="session-banner" role="status"><div>
              <strong>{currentDeliverySearch.status === "loading" ? "正在查找回合…" : currentDeliverySearch.status === "more" ? "还有更早的回合" : "无法打开回合交付卡"}</strong>
              {currentDeliverySearch.error && <p>{currentDeliverySearch.error}</p>}
            </div>{currentDeliverySearch.status !== "loading" && !!workbench.olderCursor && <button className="secondary small"
              disabled={!available || workbench.opening} onClick={() => void seekDelivery(currentDeliverySearch)}>继续查找</button>}</div>}
            <Transcript emptyMessage={available && !workbench.historyError && (workbench.thread.relayArchived || workbench.ready)
              ? workbench.thread.relayArchived ? "这个已归档的会话没有消息。" : "暂无消息。输入第一条消息，开始会话。"
              : undefined} conversationKey={key} scrollPositions={transcriptPositions.current} thread={workbench.thread} running={available && workbench.ready && !!workbench.activeTurn} older={() => void workbench.older()} hasOlder={!!workbench.olderCursor} loading={workbench.opening} offline={!available} onReference={openReference} onImplementPlan={canCompose && planPreset ? onImplementPlan : undefined}
              hit={workbench.historyHit} returnToLatest={() => { if (workbench.selected) void workbench.open(workbench.selected, !!workbench.thread?.relayArchived); }}
              loadItems={workbench.loadTurnItems} loadOutput={workbench.loadItemOutput} deliveryTurnId={delivery?.locate ? deliveryTurn?.id : undefined}
              onDelivery={turnId => { clearTaskNavigation(); setDelivery({ scope: approvalScope, turnId }); }} />
            {workbench.ready && !workbench.opening && !!approvalForThread.length && mobile && <button className="mobile-approval-prompt" onClick={() => setApprovalSelection({ scope: approvalScope })}><ShieldCheck size={19} /><span>{approvalForThread.length} 项待处理审批</span><ChevronRight size={18} /></button>}
            {workbench.ready && !workbench.opening && !!approvalForThread.length && <div className="approvals-container" hidden={mobile}>{approvalForThread.map(request => <Approval container={!mobile ? undefined : approvalSheet && sheetRequests.includes(request) ? approvalHost : null} request={request} key={JSON.stringify([approvalScope, request.id])} deviceName={deviceName} resolve={workbench.resolve} />)}</div>}
            {!workbench.thread.relayArchived && <div className="composer-container">{workbench.commandBusy && <div className="composer-command-status" role="status"><Loader2 size={14} className="spin" />{workbench.commandBusy}</div>}{workbench.thread.goal && <div className="composer-goal"><span><strong>目标 · {goalLabel(workbench.thread.goal.status)}</strong><small>{workbench.thread.goal.objective}</small></span><button className="secondary small" disabled={!canCompose} onClick={() => { void executeSlash(commands.find(command => command.id === "goal")!, true); }}>管理目标</button></div>}<MessageQueue sectionRef={queueSection} items={workbench.queue} paused={workbench.queuePaused} connected={available} available={canCompose} canEdit={editingQueue === null && !draft.length} onEdit={id => { void editQueued(id); }} onRemove={id => { void workbench.removeQueued(id); }} onResume={workbench.resumeQueue} /><div className={`composer ${!canCompose ? "disabled" : ""} ${workbench.activeTurn ? "is-running" : ""}`}><MentionComposer key={key} compact={mobile} device={deviceId} threadId={workbench.thread.relayDraft ? "" : workbench.selected || ""} cwd={cwd} deviceName={deviceName} enabled={canCompose && !modalOpen && !sidebarOverlay && !inspectorDrawer} readOnly={editingQueue === key} draft={draftState} onChange={value => { if (editingQueueRef.current !== key) setDrafts(previous => ({ ...previous, [key]: value })); }} inputRef={composer} commands={commands} commandError={promptCatalog.device === deviceId ? promptCatalog.error : undefined} onCommand={command => { void executeSlash(command); }} onTogglePlan={canTogglePlan ? togglePlan : undefined} onSend={() => void send()} placeholder={canCompose ? queueing ? "添加待发消息…" : workbench.mode === "plan" ? "描述计划…" : "发送消息…" : workbench.commandBusy ? workbench.commandBusy : !available ? "离线草稿…" : workbench.opening ? "正在接续，可编辑草稿…" : workbench.resumeError ? "未接续，可编辑草稿…" : "草稿…"} />{(steerTurnId || workbench.steering) && <div className="composer-steering"><button type="button" className="secondary small" disabled={!canSteer} onClick={() => void steerMessage()}>{workbench.steering ? "正在追加…" : "追加到当前回合"}</button></div>}<div className="composer-bottom">{!mobile ? composerSelectors : <button className="composer-option-trigger" aria-label="模型与模式" title={modelLabel} disabled={!canCompose} onClick={() => setComposerOptions(true)}><span aria-live="polite">{serviceTier && serviceTier !== "default" ? "Fast · " : ""}{workbench.mode === "plan" ? "计划 · " : ""}{modelLabel}</span><ChevronDown size={14} /></button>}<div className="composer-actions"><ContextUsage usage={workbench.thread.tokenUsage} />{workbench.activeTurn && <button className="stop-button" aria-label="停止当前回合" onClick={() => void workbench.stop()} disabled={!available || !workbench.ready || workbench.opening}><Square size={12} fill="currentColor" />停止</button>}<button className="send-button" aria-label={queueing ? "排到下一轮" : "发送消息"} title={`${queueing ? "排到下一轮" : "发送消息"} (${android || mobile ? modifier + "+" : ""}Enter)`} disabled={!canCompose || workbench.steering || !draft.trim()} onClick={() => void send()}><ArrowUp size={19} /></button></div></div></div></div>}</> : <div className="workspace-state">
            {blockedState || (workbench.selected && workbench.opening
              ? <div className="view-state" role="status"><Loader2 className="spin" size={22} aria-hidden="true" /><h2>正在读取会话…</h2></div>
              : <div className="view-state"><Monitor size={22} /><h2>选择会话</h2><p>打开已有会话，或从会话列表新建。</p>{mobile && <button className="primary" onClick={() => setMobilePage("list")}>返回会话列表</button>}</div>)}
          </div>}
        </div>
        {inspectorDrawer && <div className="inspector-backdrop" aria-hidden="true" onMouseDown={() => setInspector(false)} />}
        {inspector && <div className={`inspector-panel ${inspectorDrawer ? "is-drawer" : ""}`} ref={inspectorPanel} role={inspectorDrawer ? "dialog" : undefined} aria-modal={inspectorDrawer || undefined} aria-label={inspectorDrawer ? "文件变更检查器" : undefined} tabIndex={inspectorDrawer ? -1 : undefined}><Inspector thread={workbench.thread} close={() => setInspector(false)} /></div>}
      </div>
    </main>
    {composerOptions && <Modal title="模型与模式" close={() => setComposerOptions(false)} footer={<button className="primary full" onClick={() => setComposerOptions(false)}>完成</button>}>{composerSelectors}</Modal>}
    {approvalSheet && <Modal key={approvalScope} title="待处理审批" subtitle={deviceName} wide close={() => setApprovalSelection(null)}><div ref={setApprovalHost} /></Modal>}
    {deliveryTurn && <TurnDeliveryCard key={JSON.stringify([approvalScope, deliveryTurn.id])} turn={deliveryTurn}
      subtitle={`${deviceName} · ${threadTitle(workbench.thread!)}`} offline={!available} busy={workbench.opening}
      loadItems={workbench.loadTurnItems} loadOutput={workbench.loadItemOutput} close={() => setDelivery(null)} />}
    {inboxOpen && <TaskInbox devices={inboxDevices} reachable={availableDevices} approvals={workbench.approvals.devices} queues={workbench.queues}
      catalogs={workbench.projectCatalogs} findThread={workbench.inboxThread} refresh={workbench.approvals.refresh} refreshAll={refreshInbox}
      select={selectInboxTask} close={() => setDialog(null)} />}
    {commandDialog && <CommandDialog key={JSON.stringify([commandDialog.device, commandDialog.threadId, commandDialog.kind])} state={commandDialog} commands={commands} modelOptions={modelOptions} effortOptions={effortOptions} model={model} effort={effort} close={() => setCommandDialog(current => current === commandDialog ? null : current)} apply={applyCommand} />}
    {pairDialog && <PairDialog key={pairDialog.id} initialUri={pairDialog.initialUri} snapshot={snapshot} close={() => setDialog(current => current === pairDialog ? null : current)} changed={refresh} />}
    {dialog === "settings" && native && !snapshot && <Modal title="设置" close={() => setDialog(null)}>
      {startupError ? <><p role="alert" className="error-text">{startupError}</p><button className="primary" onClick={retryStartup}>重试读取</button></> : <p role="status">正在读取设置…</p>}
    </Modal>}
    {dialog === "settings" && (!native || snapshot) && <SettingsDialog snapshot={snapshot} updates={updates} close={() => setDialog(null)} changed={async () => { await refresh(); workbench.refresh(); }} />}
    {dialog === "diagnostics" && <DiagnosticsDialog snapshot={snapshot} codexVersion={workbench.environment?.codexVersion} close={() => setDialog(null)} />}
    {dialog === "search-body" && <ThreadSearch key={deviceId} device={deviceId} deviceName={deviceName} initialTerm={workbench.search} close={() => setDialog(null)} select={(thread, archived, hit) => {
      clearTaskNavigation();
      setDialog(null);
      setError("");
      setMobilePage("conversation");
      if (mobile) requestAnimationFrame(() => workspace.current?.querySelector<HTMLButtonElement>(".mobile-back")?.focus());
      void workbench.open(thread.id, archived, { hit, summary: thread });
    }} />}
    {dialog === "new" && <NewThreadDialog key={deviceId} projects={projects} deviceName={deviceName} close={() => setDialog(null)} create={createThread} />}
    {dialog === "help" && <Modal title="使用帮助" close={() => setDialog(null)}><div className="help-steps"><p><strong>1. 准备 Codex</strong><br />{android ? "在执行电脑上安装 Relay 和 Codex，登录 Codex。手机使用 Relay 加入电脑创建的邀请。" : "两台电脑安装 Relay 和 Codex，并分别完成本机登录。"}</p><p><strong>2. 创建并加入邀请</strong><br />选择“添加设备”。同一网络使用局域网地址，异地连接使用已部署的 Workers 中继。</p><p><strong>3. 双方确认并启用共享</strong><br />核对设备身份，分别确认配对，并打开需要被访问的电脑的共享开关。</p><p><strong>4. 选择执行电脑</strong><br />设备栏切换电脑，选择或新建会话。每次发送前可在工具栏确认执行位置。{mobile && "点按电脑图标查看设备详情。"}</p><p className="muted micro">网络恢复后重新读取会话。Relay 不会自动重发任务或审批，也不接管其他 Codex 进程中的活跃任务。{modifier}+K 搜索，{modifier}+N 新建，{modifier}+, 设置。</p></div></Modal>}
    {reference && <Modal title={reference.label} subtitle={referenceKind(reference.href) === "thread" ? "此引用来自另一台 Codex 主机，当前设备无法直接打开。" : undefined} close={() => setReference(null)} footer={<><button className="secondary full" onClick={() => {
      setReferenceCopy(null);
      void copyText(reference.href).then(() => setReferenceCopy({ target: reference })).catch(error => setReferenceCopy({ target: reference, error: message(error) }));
    }}>{referenceCopy?.target === reference && !referenceCopy.error ? "已复制引用地址" : "复制引用地址"}</button>{referenceCopy?.target === reference && referenceCopy.error && <p className="error-text" role="alert">{referenceCopy.error}</p>}</>}><div className="settings-group"><div className="info-row"><span>类型</span><strong className="info-value">{referenceKind(reference.href) === "thread" ? "会话" : referenceLabels[referenceKind(reference.href) || ""] || "资源"}</strong></div><div className="info-row"><span>地址</span><span className="info-value mono">{reference.href}</span></div></div></Modal>}
    {details && <DeviceDialog key={details.id} device={details} close={() => setDetailId(null)} changed={async () => { await refresh(); }} reportRemovalError={error => { setDetailId(null); setSidebarOverlay(false); setError(error); }} />}
    </div>
  </div>;
}
