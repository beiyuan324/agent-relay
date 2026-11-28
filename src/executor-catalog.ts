import { call } from "./api";
import type { MentionTarget } from "./mentions";
import type { Json } from "./relay-types";

const pageSize = 100;
const rowTarget = 1000;
const maxPages = 100;

type CatalogRead = {
  params?: Json;
  current?: () => boolean;
  include?: (row: Json) => boolean;
  invalid: string;
  stalled: string;
};

async function readCatalog(device: string, method: string, { params, current, include, invalid, stalled }: CatalogRead) {
  const rows: Json[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let index = 0; index < maxPages; index++) {
    const page: { data?: unknown; nextCursor?: unknown } | null = await call(device, method, { ...params, limit: pageSize, cursor });
    if (current?.() === false) return [];
    const next: unknown = page?.nextCursor;
    if (!Array.isArray(page?.data) || (next != null && typeof next !== "string")) throw new Error(invalid);
    if (next && seen.has(next)) throw new Error(stalled);
    rows.push(...(include ? page.data.filter(include) : page.data));
    if (!next || rows.length >= rowTarget) return rows;
    seen.add(next);
    cursor = next;
  }
  throw new Error(stalled);
}

export function readModelCatalog(device: string, current: () => boolean) {
  return readCatalog(device, "model/list", {
    current,
    invalid: "Codex 返回了无效的模型列表",
    stalled: "模型列表分页未能继续",
  });
}

export async function readAppCatalog(device: string, threadId: string, forceRefetch: boolean, current: () => boolean): Promise<MentionTarget[]> {
  const apps = await readCatalog(device, "app/list", {
    params: { ...(threadId ? { threadId } : {}), forceRefetch },
    current,
    include: app => Boolean(app.isAccessible) && app.isEnabled !== false && typeof app.id === "string" && typeof app.name === "string",
    invalid: "Codex 返回了无效的应用列表",
    stalled: "应用列表分页未能继续，请刷新后重试",
  });
  return apps.map(app => ({
    kind: "app", name: app.name, label: app.name,
    path: app.id.startsWith("app://") ? app.id : "app://" + app.id,
    detail: app.description || "已连接的应用",
  }));
}

export async function readMcpCatalog(device: string, threadId?: string | null) {
  const data = await readCatalog(device, "mcpServerStatus/list", {
    params: threadId ? { threadId } : undefined,
    invalid: "执行电脑返回的 MCP 列表无效",
    stalled: "MCP 分页未能继续",
  });
  return { data };
}
