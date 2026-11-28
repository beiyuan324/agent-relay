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
export const call = <T = Json>(device: string, method: string, params: Json = {}) =>
  command<T>("codex_call", { device, method, params });
export const subscribeEvent = <T>(name: string, handler: (payload: T) => void) =>
  listen<T>(name, event => handler(event.payload));
export const mobileAction = <T = Json>(action: string, value: Json = {}) => command<T>("mobile_action", { action, value });
export async function copyText(text: string) {
  if (native) await writeText(text);
  else await navigator.clipboard.writeText(text);
}
