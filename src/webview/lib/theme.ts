/** Kip's theme resolution, shared by the main view and plugin pages. */
import type { ThemeMode } from "../../shared/types";

export const THEME_STORAGE_KEY = "kip.theme";

export function resolvedTheme(theme: ThemeMode): "light" | "dark" {
  if (theme !== "system") return theme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function applyTheme(theme: ThemeMode): void {
  const resolved = resolvedTheme(theme);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

/** Re-applies a `system` theme when the OS preference flips. Idempotent. */
export function watchSystemTheme(current: () => ThemeMode): void {
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => {
      if (current() === "system") applyTheme("system");
    });
}
