import { useEffect, useRef } from "react";
import { android, mobileAction, subscribeEvent } from "./api";
import { message } from "./presentation";

export interface AndroidLaunchTarget {
  uri?: string;
  device?: string;
  threadId?: string;
  turnId?: string;
  requestId?: string | number;
}

export function useAndroidResume(
  refreshSnapshot: () => Promise<unknown>,
  onResume: (target?: AndroidLaunchTarget) => void,
  onError: (error: string) => void,
) {
  const callbacks = useRef({ refreshSnapshot, onResume, onError });
  callbacks.current = { refreshSnapshot, onResume, onError };

  useEffect(() => {
    if (!android) return;
    let stopped = false;
    let signaled = false;
    let draining = false;
    let pendingTarget: AndroidLaunchTarget | undefined;
    let dispose: (() => void) | undefined;

    const report = (error: unknown) => { if (!stopped) callbacks.current.onError(message(error)); };
    const drain = async () => {
      if (stopped || draining) return;
      draining = true;
      try {
        while (!stopped) {
          const foregroundSignal = signaled;
          signaled = false;
          const target = await mobileAction<AndroidLaunchTarget>("launchTarget");
          if (stopped) return;
          if (target.device || target.uri) pendingTarget = target;
          if (signaled) continue;
          if (!foregroundSignal && !pendingTarget) return;

          await callbacks.current.refreshSnapshot();
          if (stopped) return;
          // 刷新期间有新信号时，先读取原生端最新的目标。
          if (signaled) continue;
          const readyTarget = pendingTarget;
          pendingTarget = undefined;
          callbacks.current.onResume(readyTarget);
          return;
        }
      } catch (error) { report(error); }
      finally {
        draining = false;
        if (signaled) void drain();
      }
    };

    void subscribeEvent<void>("relay:resume", () => {
      signaled = true;
      void drain();
    }).then(unlisten => {
      if (stopped) { unlisten(); return; }
      dispose = unlisten;
      void drain();
    }).catch(report);
    return () => { stopped = true; dispose?.(); };
  }, []);
}
