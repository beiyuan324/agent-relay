import { call } from "./api";
import { message } from "./presentation";
import type { Json } from "./relay-types";

function historyCursor(value: unknown, previous: string | null): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || !value) throw new Error("Codex 返回了无效的分页游标");
  if (previous === value) throw new Error("Codex 返回了重复的分页游标");
  return value;
}

export interface SearchHit { turnId: string; itemId: string; turnCursor: string }
type ThreadMatch = { thread: Json; snippet: string };
export type Occurrence = SearchHit & { snippet: string; snippetMatchRange?: { start: number; end: number } };
export type SearchPage<T> = { data: T[]; nextCursor: string | null };

async function readSearchPage<T>(device: string, method: string, params: Json): Promise<SearchPage<T>> {
  const page = await call<{ data?: unknown; nextCursor?: unknown } | null>(device, method, { ...params, limit: 20 });
  if (!Array.isArray(page?.data)) throw new Error("Codex 返回了无效的搜索结果");
  return { data: page.data, nextCursor: historyCursor(page.nextCursor, null) };
}

export function searchThreads(device: string, searchTerm: string, archived: boolean, cursor: string | null) {
  return readSearchPage<ThreadMatch>(device, "thread/search", { searchTerm, archived, cursor });
}

export function searchOccurrences(device: string, threadId: string, searchTerm: string, cursor: string | null) {
  return readSearchPage<Occurrence>(device, "thread/searchOccurrences", { threadId, searchTerm, cursor });
}

export async function readTurnPage(device: string, threadId: string, cursor: string | null, {
  summary = false,
} = {}) {
  const page = await call(device, "thread/turns/list", {
    threadId, limit: 20, sortDirection: "desc", itemsView: summary ? "summary" : "full", ...(cursor ? { cursor } : {}),
  });
  if (!Array.isArray(page.data)) throw new Error("Codex 返回了无效的回合列表");
  const turns = (page.data as Json[]).slice().reverse().map<Json>(turn => summary && turn.itemsView !== "full"
    ? { ...turn, relayHasItemHistory: true } : turn);
  return { turns, nextCursor: historyCursor(page.nextCursor, cursor) };
}

function historyItem(entry: Json, turnId: string): Json {
  if (entry.turnId !== turnId || typeof entry.item?.id !== "string") throw new Error("Codex 返回了无效的历史条目");
  return { ...entry.item, startedAtMs: entry.item.startedAtMs ?? entry.startedAtMs,
    completedAtMs: entry.item.completedAtMs ?? entry.completedAtMs, relayOutputDeferred: entry.outputDeferred === true };
}

export async function readTurnItems(device: string, threadId: string, turnId: string, cursor: string | null, deferOutput: boolean) {
  const page = await call(device, "thread/items/list", {
    threadId, turnId, ...(cursor ? { cursor } : {}), limit: 12, sortDirection: "asc",
    ...(deferOutput ? { deferOutput: { commandExecution: true, mcpToolCall: true } } : {}),
  });
  if (!Array.isArray(page.data)) throw new Error("Codex 返回了无效的历史条目列表");
  return { items: (page.data as Json[]).map(entry => historyItem(entry, turnId)), nextCursor: historyCursor(page.nextCursor, cursor) };
}

export async function readItemOutput(device: string, threadId: string, turnId: string, itemId: string) {
  const result = await call(device, "thread/items/read", { threadId, turnId, itemIds: [itemId] });
  const entry = Array.isArray(result.data) && result.data.find((entry: Json) => entry.item?.id === itemId);
  if (!entry || entry.outputDeferred) throw new Error("Codex 未返回该条目的完整输出");
  return historyItem(entry, turnId);
}

export function mergeHistoryItems(saved: Json[], current: Json[], complete: boolean): Json[] {
  const currentById = new Map(current.map(item => [item.id, item]));
  const merged = saved.map(item => {
    const old = currentById.get(item.id);
    currentById.delete(item.id);
    return item.relayOutputDeferred && old?.relayOutputDeferred === false ? old : item;
  });
  return complete ? merged : [...merged, ...currentById.values()];
}

export async function readSearchHit(device: string, threadId: string, hit: SearchHit, readById: boolean, current: () => boolean) {
  const page = await readTurnPage(device, threadId, hit.turnCursor, { summary: true });
  if (!current()) return null;
  const turn = page.turns.find(turn => turn.id === hit.turnId);
  if (!turn) throw new Error("搜索命中的回合已变化，请重新搜索");
  const summaryItems: Json[] = turn.items;
  if (!summaryItems.some(item => item.id === hit.itemId)) {
    const item = readById ? await readItemOutput(device, threadId, hit.turnId, hit.itemId) : await findItem();
    if (!current()) return null;
    if (!item) throw new Error("搜索命中的消息已变化，请重新搜索");
    turn.items = mergeHistoryItems(summaryItems, [item], false);
  }
  return { kind: "paged" as const, ...page };

  async function findItem() {
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page = await readTurnItems(device, threadId, hit.turnId, cursor, false);
      if (!current()) return;
      const item = page.items.find(item => item.id === hit.itemId);
      if (item) return item;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("Codex 返回了重复的条目分页游标");
      if (cursor) seen.add(cursor);
    } while (cursor);
  }
}

type ThreadHistory =
  | { kind: "paged"; turns: Json[]; nextCursor?: string | null }
  | { kind: "full"; thread: Json };

export async function readThreadHistory(device: string, threadId: string, retainedTurns: Json[], current: () => boolean,
  { summary = false, paged = true } = {}): Promise<ThreadHistory | null> {
  const retained = new Map(retainedTurns.map(turn => [turn.id, turn]));
  if (!paged) return readFullHistory();
  try {
    const pages: Json[][] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      if (cursor) {
        if (seen.has(cursor)) throw new Error("Codex 返回了重复的历史分页游标");
        seen.add(cursor);
      }
      const page = await readTurnPage(device, threadId, cursor, { summary });
      if (!current()) return null;
      pages.push(page.turns);
      cursor = page.nextCursor;
      if (!retained.size || page.turns.some(turn => retained.has(turn.id))) break;
    } while (cursor);
    const turns = pages.reverse().flat().map<Json>(turn => {
      const old = retained.get(turn.id);
      if (!turn.relayHasItemHistory || !old?.relayLoadedItemCount || old.status !== turn.status || turn.status === "inProgress") return turn;
      return { ...turn, items: old.items, itemsView: old.itemsView,
        relayItemCursor: old.relayItemCursor, relayLoadedItemCount: old.relayLoadedItemCount };
    });
    if (cursor && retainedTurns.length) {
      const refreshedIds = new Set(turns.map(turn => turn.id));
      const overlap = retainedTurns.findIndex(turn => refreshedIds.has(turn.id));
      // 游标仍指向缓存前缀之前的位置，继续沿用。
      if (overlap > 0) return { kind: "paged", turns: [...retainedTurns.slice(0, overlap), ...turns] };
    }
    return { kind: "paged", turns, nextCursor: cursor };
  } catch (pageError) {
    if (!current()) return null;
    // 旧版 Relay 对端只透传错误文字。这里仅识别明确的方法缺失。
    const structured = typeof pageError === "object" && pageError !== null && "code" in pageError;
    const detail = structured && "detail" in pageError && typeof pageError.detail === "string"
      ? pageError.detail : message(pageError);
    const missingMethod = (structured ? pageError.code === -32601 : /（错误码：-32601）(?:；详情：.*)?$/.test(detail))
      || detail.includes("unknown variant `thread/turns/list`") || detail.startsWith("Unknown method: thread/turns/list");
    if (!missingMethod) throw pageError;
    return readFullHistory(pageError);
  }

  async function readFullHistory(pageError?: unknown): Promise<ThreadHistory | null> {
    try {
      const history = await call(device, "thread/read", { threadId, includeTurns: true });
      if (!current()) return null;
      if (!Array.isArray(history.thread?.turns)) throw new Error("Codex 未返回会话历史");
      return { kind: "full", thread: history.thread };
    } catch (error) {
      if (!pageError) throw error;
      throw new Error(`无法更新历史：${message(pageError)}；完整历史读取：${message(error)}。当前内容可能不完整。`);
    }
  }
}
