import { messagePreview } from "./message-text";
import type { Json } from "./relay-types";

const stateLabels: Record<string, string> = {
  connected: "已连接", pending: "等待配对确认", connecting: "正在连接", handshaking: "正在验证设备身份", waiting: "等待设备加入",
  offline: "未连接", replaced: "连接已被替换", credentialMissing: "需要重新配对",
};

export function deviceStateLabel(state: string) { return stateLabels[state] || state; }
export function threadTitle(thread: Json) { return thread.name || thread.title || messagePreview(thread.preview || "").slice(0, 64) || "新会话"; }
export function folderName(path = "") { return path.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "未指定项目"; }
export function relativeTime(value: number | string | undefined) {
  if (!value) return "";
  const date = new Date(typeof value === "number" && value < 1e12 ? value * 1000 : value);
  if (Number.isNaN(date.getTime())) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return "刚刚";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}小时前`;
  if (seconds < 2592000) return `${Math.floor(seconds / 86400)}天前`;
  if (seconds < 31536000) return `${Math.floor(seconds / 2592000)}个月前`;
  return `${Math.floor(seconds / 31536000)}年前`;
}

export function message(error: unknown) { return error instanceof Error ? error.message : String(error); }
