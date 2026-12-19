import { describe, expect, it } from "vitest";
import { formatDesignPick } from "../src/components/BrowserPanel.js";

describe("formatDesignPick", () => {
  it("formats selector, HTML and styles into prompt text", () => {
    const text = formatDesignPick({
      selector: "main > button.cta",
      html: '<button class="cta">Buy</button>',
      styles: { display: "flex", color: "rgb(1, 2, 3)", "background-color": "#ff8800" },
    });
    expect(text).toContain("Design pick from the browser preview");
    expect(text).toContain("Selector: main > button.cta");
    expect(text).toContain('HTML: <button class="cta">Buy</button>');
    expect(text).toContain("Styles: display: flex; color: rgb(1, 2, 3); background-color: #ff8800;");
  });

  it("puts known style properties first in display order and appends extras", () => {
    const text = formatDesignPick({
      selector: ".card",
      html: "<div></div>",
      styles: { "z-index": "3", color: "red", padding: "8px", display: "grid", "--accent": "blue" },
    });
    const stylesLine = text.split("\n").find((line) => line.startsWith("Styles: ")) ?? "";
    expect(stylesLine).toBe("Styles: display: grid; color: red; padding: 8px; z-index: 3; --accent: blue;");
  });

  it("trims whitespace and handles an empty pick", () => {
    const text = formatDesignPick({});
    expect(text).toBe("Design pick from the browser preview\nSelector: unknown element\nHTML: \nStyles: none reported");
    expect(formatDesignPick({ selector: "  .a  ", html: "  <p>x</p>  ", styles: { color: "  " } })).toBe(
      "Design pick from the browser preview\nSelector: .a\nHTML: <p>x</p>\nStyles: none reported",
    );
  });

  it("truncates huge HTML to 4000 characters", () => {
    const text = formatDesignPick({ selector: "body", html: "a".repeat(5000), styles: {} });
    const htmlLine = text.split("\n").find((line) => line.startsWith("HTML: ")) ?? "";
    expect(htmlLine).toBe(`HTML: ${"a".repeat(4000)}`);
    expect(htmlLine.length).toBe(4006);
  });

  it("limits the number of reported styles to 30", () => {
    const styles: Record<string, string> = {};
    for (let index = 0; index < 40; index += 1) styles[`prop-${index}`] = `${index}px`;
    const text = formatDesignPick({ selector: ".x", html: "<div></div>", styles });
    const stylesLine = text.split("\n").find((line) => line.startsWith("Styles: ")) ?? "";
    expect(stylesLine).toContain("prop-0: 0px;");
    expect(stylesLine).toContain("prop-29: 29px;");
    expect(stylesLine).not.toContain("prop-30");
  });

  it("keeps HTML content literal instead of rewriting it", () => {
    const html = '<div data-x="1">A & B</div>';
    const text = formatDesignPick({ selector: "div", html, styles: { color: "red" } });
    expect(text).toContain(`HTML: ${html}`);
  });
});
