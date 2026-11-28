import { useCallback, useEffect, useRef, useState } from "react";
import { call } from "./api";
import { message } from "./presentation";
import { EMPTY_PROJECT_CATALOG, projectCatalog, type ProjectCatalog } from "./projects";

export function useProjectCatalog(device: string, available: boolean) {
  const [snapshot, setSnapshot] = useState<{ device: string; value: ProjectCatalog }>({ device, value: EMPTY_PROJECT_CATALOG });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const invalidate = useRef<((device: string) => void) | null>(null);

  useEffect(() => {
    if (!available) { setLoading(false); setError(""); return; }
    let stopped = false;
    let fetching = false;
    let invalidated = false;
    const load = async () => {
      if (fetching || stopped) return;
      fetching = true;
      setLoading(true);
      do {
        invalidated = false;
        try {
          const value = projectCatalog(await call(device, "relay/projects"));
          if (!stopped && !invalidated) {
            setSnapshot(previous => previous.device === device && JSON.stringify(previous.value) === JSON.stringify(value)
              ? previous : { device, value });
            setError("");
          }
        } catch (error) {
          if (!stopped && !invalidated) setError("无法同步 Codex 项目：" + message(error));
        }
      } while (!stopped && invalidated);
      fetching = false;
      if (!stopped) setLoading(false);
    };
    invalidate.current = target => {
      if (target !== device) return;
      if (fetching) invalidated = true;
      else void load();
    };
    const whenVisible = () => { if (document.visibilityState === "visible") void load(); };
    const timer = window.setInterval(whenVisible, 30_000);
    window.addEventListener("focus", whenVisible);
    void load();
    return () => {
      stopped = true;
      invalidate.current = null;
      window.clearInterval(timer);
      window.removeEventListener("focus", whenVisible);
    };
  }, [device, available]);

  const refresh = useCallback((target: string) => invalidate.current?.(target), []);
  return { catalog: snapshot.device === device ? snapshot.value : EMPTY_PROJECT_CATALOG, loading, error, refresh };
}
