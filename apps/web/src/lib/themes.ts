export interface ThemeChoice {
  id: string;
  name: string;
  builtin: boolean;
  colors?: Record<string, string>;
}

export const BUILTIN_THEMES: ThemeChoice[] = [
  { id: "harbor", name: "Harbor", builtin: true },
  { id: "daylight", name: "Daylight", builtin: true },
];

const KEY = /^[a-z][a-z0-9-]{0,40}$/;

/** Convert a plugin theme's color map into CSS custom properties. */
export function themeVariables(colors: Record<string, string>): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(colors)) {
    if (!KEY.test(key)) continue;
    if (typeof value !== "string" || /[;{}<>]/.test(value)) continue;
    vars[`--${key}`] = value;
  }
  return vars;
}

export function allThemes(pluginThemes: { id: string; name: string; colors: Record<string, string> }[]): ThemeChoice[] {
  const extra = pluginThemes
    .filter((theme) => !BUILTIN_THEMES.some((builtin) => builtin.id === theme.id))
    .map((theme) => ({ id: theme.id, name: theme.name, builtin: false, colors: theme.colors }));
  return [...BUILTIN_THEMES, ...extra];
}

export const TERMINAL_THEME = {
  background: "#07131a",
  foreground: "#dbe9ef",
  cursor: "#ff7a59",
  selectionBackground: "#1d4a55",
  black: "#0b1c25",
  red: "#ff7a70",
  green: "#7ee0a8",
  yellow: "#f4d37a",
  blue: "#7cc4ff",
  magenta: "#d9a4ff",
  cyan: "#63d8d0",
  white: "#e7f1f5",
};
