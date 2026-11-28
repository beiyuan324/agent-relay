import { call } from "./api";
import { message } from "./presentation";
import type { Json } from "./relay-types";

export async function readTurnPage(device: string, threadId: string, cursor: string | null) {
  const page = await call(device, "thread/turns/list", {
    threadId, limit: 20, sortDirection: "desc", itemsView: "full", ...(cursor ? { cursor } : {}),
  });
  if (!Array.isArray(page.data)) throw new Error("Codex 返回了无效的回合列表");
  const nextCursor = page.nextCursor ?? null;
  if (nextCursor !== null && typeof nextCursor !== "string") throw new Error("Codex 返回了无效的历史分页游标");
  if (cursor && cursor === nextCursor) throw new Error("Codex 返回了重复的历史分页游标");
  return { turns: (page.data as Json[]).slice().reverse(), nextCursor: nextCursor || null };
}

type ThreadHistory =
  | { kind: "paged"; turns: Json[]; nextCursor?: string | null }
  | { kind: "full"; thread: Json };

export async function readThreadHistory(device: string, threadId: string, retainedTurns: Json[], current: () => boolean): Promise<ThreadHistory | null> {
  const retainedIds = new Set(retainedTurns.map(turn => turn.id));
  try {
    const pages: Json[][] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      if (cursor) {
        if (seen.has(cursor)) throw new Error("Codex 返回了重复的历史分页游标");
        seen.add(cursor);
      }
      const page = await readTurnPage(device, threadId, cursor);
      if (!current()) return null;
      pages.push(page.turns);
      cursor = page.nextCursor;
      if (!retainedIds.size || page.turns.some(turn => retainedIds.has(turn.id))) break;
    } while (cursor);
    const turns = pages.reverse().flat();
    if (cursor && retainedTurns.length) {
      const refreshedIds = new Set(turns.map(turn => turn.id));
      const overlap = retainedTurns.findIndex(turn => refreshedIds.has(turn.id));
      // 游标仍指向缓存前缀之前的位置，继续沿用。
      if (overlap > 0) return { kind: "paged", turns: [...retainedTurns.slice(0, overlap), ...turns] };
    }
    return { kind: "paged", turns, nextCursor: cursor };
  } catch (pageError) {
    if (!current()) return null;
    try {
      const history = await call(device, "thread/read", { threadId, includeTurns: true });
      if (!current()) return null;
      if (!Array.isArray(history.thread?.turns)) throw new Error("Codex 未返回会话历史");
      return { kind: "full", thread: history.thread };
    } catch (error) {
      throw new Error(`无法更新历史：${message(pageError)}；完整历史读取：${message(error)}。当前内容可能不完整。`);
    }
  }
}
