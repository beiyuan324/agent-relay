import { useCallback, useEffect, useRef, useState } from "react";
import { command, native, subscribeEvent } from "./api";
import { message } from "./presentation";
import type { Device, RelayEvent, Snapshot } from "./relay-types";

export type RelayDisplayError = string | { device: string; message: string };

export function useNativeSnapshot(onCodexEvent: (event: Extract<RelayEvent, { type: "codex" }>) => void, onError: (error: RelayDisplayError) => void) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [booting, setBooting] = useState(native);
  const [startupError, setStartupError] = useState("");
  const [startupAttempt, setStartupAttempt] = useState(0);
  const callbacks = useRef({ onCodexEvent, onError });
  callbacks.current = { onCodexEvent, onError };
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
    let dispose: (() => void) | undefined;
    void (async () => {
      dispose = await subscribeEvent<RelayEvent>("relay:event", event => {
        if (stopped) return;
        if (event.type === "device" || event.type === "deviceRemoved") {
          const id = event.type === "device" ? event.device.id : event.id;
          const device = event.type === "device" ? event.device : null;
          deviceEvents.current.set(id, { position: ++position.current, device });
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
      });
      if (stopped) { dispose(); return; }
      await readSnapshot(() => stopped);
      if (!stopped) setBooting(false);
    })().catch(error => {
      if (!stopped) {
        setStartupError(message(error));
        setBooting(false);
      }
    });
    return () => { stopped = true; dispose?.(); };
  }, [publish, readSnapshot, startupAttempt]);

  const retryStartup = () => {
    setStartupError("");
    setBooting(true);
    setStartupAttempt(previous => previous + 1);
  };
  const refresh = useCallback(() => readSnapshot(), [readSnapshot]);
  return { snapshot, booting, startupError, retryStartup, refresh };
}
