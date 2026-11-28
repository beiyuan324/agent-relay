import { afterEach, expect, it, vi } from "vitest";
import { applyTheme } from "../src/theme";

afterEach(() => { vi.unstubAllGlobals(); delete document.documentElement.dataset.theme; });

it("shares the resolved system theme with CSS and the native window", () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  const matchMedia = vi.fn(() => media);
  vi.stubGlobal("matchMedia", matchMedia);
  const native = vi.fn();
  const dispose = applyTheme("system", native);
  expect(matchMedia).toHaveBeenCalledWith("(prefers-color-scheme: dark)");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(native).toHaveBeenLastCalledWith(true);
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(native).toHaveBeenLastCalledWith(false);
  dispose();
  media.matches = true;
  media.dispatchEvent(new Event("change"));
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(native).toHaveBeenCalledTimes(2);
});

it("pins an explicit theme regardless of system appearance", () => {
  const matchMedia = vi.fn();
  vi.stubGlobal("matchMedia", matchMedia);
  const native = vi.fn();
  applyTheme("dark", native)();
  expect(document.documentElement.dataset.theme).toBe("dark");
  applyTheme("light", native)();
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(native.mock.calls).toEqual([[true], [false]]);
  expect(matchMedia).not.toHaveBeenCalled();
});
