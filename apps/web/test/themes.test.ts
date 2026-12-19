import { describe, expect, it } from "vitest";
import { BUILTIN_THEMES, TERMINAL_THEME, allThemes, themeVariables } from "../src/lib/themes.js";

describe("built-in themes", () => {
  it("ships at least two themes with unique ids", () => {
    expect(BUILTIN_THEMES.length).toBeGreaterThanOrEqual(2);
    const ids = BUILTIN_THEMES.map((theme) => theme.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("harbor");
    expect(ids).toContain("daylight");
    for (const theme of BUILTIN_THEMES) {
      expect(theme.builtin).toBe(true);
      expect(theme.name.length).toBeGreaterThan(0);
    }
  });
});

describe("themeVariables", () => {
  it("converts valid color keys into CSS custom properties", () => {
    expect(themeVariables({ bg: "#101010", accent: "#ff8800", "accent-2": "rgb(1, 2, 3)" })).toEqual({
      "--bg": "#101010",
      "--accent": "#ff8800",
      "--accent-2": "rgb(1, 2, 3)",
    });
  });

  it("drops keys that are not safe CSS identifiers", () => {
    const vars = themeVariables({
      good: "#fff",
      "has_underscore": "#fff",
      "HasUpper": "#fff",
      "1leading": "#fff",
      "has space": "#fff",
      ["a".repeat(42)]: "#fff",
      "text-color": "#fff",
    });
    expect(Object.keys(vars)).toEqual(["--good", "--text-color"]);
  });

  it("drops values that could break out of a CSS declaration", () => {
    const vars = themeVariables({
      semicolon: "red; background: url(x)",
      braces: "red} body{display:none",
      angle: "red<script>",
      fine: "#abc",
      named: "rebeccapurple",
    });
    expect(vars).toEqual({ "--fine": "#abc", "--named": "rebeccapurple" });
  });

  it("returns an empty object for no colors", () => {
    expect(themeVariables({})).toEqual({});
  });
});

describe("allThemes", () => {
  it("returns built-in themes when no plugins are installed", () => {
    const themes = allThemes([]);
    expect(themes.map((theme) => theme.id)).toEqual(["harbor", "daylight"]);
    expect(themes.every((theme) => theme.builtin)).toBe(true);
  });

  it("appends plugin themes in order and marks them non-builtin", () => {
    const themes = allThemes([
      { id: "sunset", name: "Sunset", colors: { accent: "#ff8800" } },
      { id: "forest", name: "Forest", colors: { accent: "#22aa66" } },
    ]);
    expect(themes.map((theme) => theme.id)).toEqual(["harbor", "daylight", "sunset", "forest"]);
    expect(themes[2]).toEqual({ id: "sunset", name: "Sunset", builtin: false, colors: { accent: "#ff8800" } });
    expect(themes[3]?.builtin).toBe(false);
  });

  it("does not let a plugin override built-in theme ids", () => {
    const themes = allThemes([
      { id: "harbor", name: "Evil Harbor", colors: { bg: "#000" } },
      { id: "daylight", name: "Fake Daylight", colors: { bg: "#fff" } },
      { id: "custom", name: "Custom", colors: { bg: "#123456" } },
    ]);
    expect(themes.map((theme) => theme.id)).toEqual(["harbor", "daylight", "custom"]);
    expect(themes[0]?.name).toBe("Harbor");
    expect(themes[0]?.builtin).toBe(true);
    expect(themes[2]?.id).toBe("custom");
  });

  it("keeps duplicate plugin ids as provided", () => {
    const themes = allThemes([
      { id: "dup", name: "First", colors: {} },
      { id: "dup", name: "Second", colors: {} },
    ]);
    expect(themes).toHaveLength(4);
    expect(themes.map((theme) => theme.id)).toEqual(["harbor", "daylight", "dup", "dup"]);
  });
});

describe("terminal theme", () => {
  it("defines the colors xterm expects", () => {
    expect(TERMINAL_THEME.background).toMatch(/^#[0-9a-f]{6}$/i);
    expect(TERMINAL_THEME.foreground).toMatch(/^#[0-9a-f]{6}$/i);
    expect(TERMINAL_THEME.cursor).toMatch(/^#[0-9a-f]{6}$/i);
    for (const key of ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"]) {
      expect((TERMINAL_THEME as Record<string, string>)[key]).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });
});
