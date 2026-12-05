import { useCallback, useEffect, useRef, useState } from "react";
import { command, native, subscribeEvent } from "./api";
import { message } from "./presentation";
import type { Device, RelayEvent, Snapshot } from "./relay-types";

export type RelayDisplayError = string | { device: string; message: string };

export function useNativeSnapshot(onCodexEvent: (event: Extract<RelayEvent, { type: "codex" }>) => void, onError: (error: RelayDisplayError) => void,
  onDeviceEvent?: (event: Extract<RelayEvent, { type: "device" | "deviceRemoved" }>) => void,
) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [startup, setStartup] = useState<"loading" | "ready" | { error: string }>(native ? "loading" : "ready");
  const start = useRef<(() => Promise<void>) | null>(null);
  const callbacks = useRef({ onCodexEvent, onError, onDeviceEvent });
  callbacks.current = { onCodexEvent, onError, onDeviceEvent };
  const position = useRef(0);
  const current = useRef<Snapshot | null>(null);
  const lastRead = useRef(0);
  const deviceEvents = useRef(new Map<string, { position: number; device: Device | null }>());
  const pendingDiagnostics = useRef<Pick<Snapshot, "diagnostics" | "diagnosticsRevision"> | null>(null);

  const publish = useCallback((next: Snapshot) => {
    current.current = next;
    setSnapshot(next);
  }, []);

  const readSnapshot = useCallback(async (stopped?: () => boolean) => {
    if (!native) return null;
    const started = ++position.current;
    const response = await command<Snapshot>("snapshot");
    if (stopped?.()) return null;

    const previous = current.current;
    const latest = previous ?? pendingDiagnostics.current;
    const { diagnostics, diagnosticsRevision } = latest && latest.diagnosticsRevision >= response.diagnosticsRevision ? latest : response;
    if (previous && lastRead.current > started) {
      if (diagnosticsRevision === previous.diagnosticsRevision) return previous;
      const next = { ...previous, diagnostics, diagnosticsRevision };
      publish(next);
      return next;
    }

    const devices = new Map(response.devices.map(device => [device.id, device]));
    for (const [id, update] of deviceEvents.current) {
      if (update.position <= started) deviceEvents.current.delete(id);
      else if (update.device) devices.set(id, update.device);
      else devices.delete(id);
    }
    const next = { ...response, devices: [...devices.values()], diagnostics, diagnosticsRevision };
    pendingDiagnostics.current = null;
    lastRead.current = started;
    publish(next);
    return next;
  }, [publish]);

  useEffect(() => {
    if (!native) return;
    let stopped = false;
    let reading = false;
    let dispose: (() => void) | undefined;
    const receive = (event: RelayEvent) => {
      if (stopped) return;
      if (event.type === "device" || event.type === "deviceRemoved") {
        const id = event.type === "device" ? event.device.id : event.id;
        const device = event.type === "device" ? event.device : null;
        deviceEvents.current.set(id, { position: ++position.current, device });
        callbacks.current.onDeviceEvent?.(event);
        const previous = current.current;
        if (previous) {
          const devices = previous.devices.filter(row => row.id !== id);
          if (device) devices.push(device);
          publish({ ...previous, devices });
        }
      } else if (event.type === "diagnostic") {
        const { device, message: text, diagnostics, diagnosticsRevision } = event;
        const previous = current.current;
        const latest = previous ?? pendingDiagnostics.current;
        if (!latest || diagnosticsRevision > latest.diagnosticsRevision) {
          const next = { diagnostics, diagnosticsRevision };
          if (previous) publish({ ...previous, ...next });
          else pendingDiagnostics.current = next;
        }
        callbacks.current.onError(device === undefined ? text : { device, message: text });
      } else {
        callbacks.current.onCodexEvent(event);
      }
    };
    start.current = async () => {
      if (reading) return;
      reading = true;
      setStartup("loading");
      try {
        if (!dispose) {
          dispose = await subscribeEvent<RelayEvent>("relay:event", receive);
          if (stopped) { dispose(); return; }
        }
        await readSnapshot(() => stopped);
        if (!stopped) setStartup("ready");
      } catch (error) {
        if (!stopped) setStartup({ error: message(error) });
      } finally {
        reading = false;
      }
    };
    void start.current();
    return () => {
      stopped = true;
      start.current = null;
      dispose?.();
    };
  }, [publish, readSnapshot]);

  const retryStartup = useCallback(() => { void start.current?.(); }, []);
  const refresh = useCallback(() => readSnapshot(), [readSnapshot]);
  return { snapshot, booting: startup === "loading", startupError: typeof startup === "object" ? startup.error : "", retryStartup, refresh };
}
