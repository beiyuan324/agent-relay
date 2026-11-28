import type { Settings } from "./relay-types";

export function applyTheme(preference: Settings["theme"], onChange?: (dark: boolean) => void) {
  const system = preference === "system" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const apply = () => {
    const dark = system?.matches ?? (preference === "dark");
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    onChange?.(dark);
  };
  apply();
  system?.addEventListener("change", apply);
  return () => system?.removeEventListener("change", apply);
}
