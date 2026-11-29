import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { Json } from "./relay-types";

export const native = isTauri();
export const android = native && /Android/i.test(navigator.userAgent);
export const desktop = native && !android;

export async function command<T>(name: string, args: Json = {}): Promise<T> {
  if (!native) throw new Error("请在 Relay 应用中使用此功能。浏览器预览不连接本机或远端 Codex。");
  return invoke<T>(name, args);
}
export class CodexRpcError extends Error {
  constructor(readonly code: number, readonly detail: string, readonly data: unknown) {
    super(`${detail}（错误码：${code}）${data == null ? "" : `；详情：${JSON.stringify(data)}`}`);
  }
}

export async function call<T = Json>(device: string, method: string, params: Json = {}): Promise<T> {
  try {
    return await command<T>("codex_call", { device, method, params });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && typeof error.code === "number"
      && "message" in error && typeof error.message === "string") {
      throw new CodexRpcError(error.code, error.message, "data" in error ? error.data : undefined);
    }
    throw error;
  }
}

export const subscribeEvent = <T>(name: string, handler: (payload: T) => void) =>
  listen<T>(name, event => handler(event.payload));
export const mobileAction = <T = Json>(action: string, value: Json = {}) => command<T>("mobile_action", { action, value });
export async function copyText(text: string) {
  if (native) await writeText(text);
  else await navigator.clipboard.writeText(text);
}
