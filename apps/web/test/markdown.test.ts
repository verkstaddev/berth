import { describe, expect, it } from "vitest";
import { escapeHtml, plainText, renderMarkdown } from "../src/lib/markdown.js";

describe("escapeHtml", () => {
  it("escapes all five HTML-sensitive characters", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  });

  it("leaves plain text untouched", () => {
    expect(escapeHtml("plain text 123")).toBe("plain text 123");
    expect(escapeHtml("")).toBe("");
  });
});

describe("renderMarkdown block elements", () => {
  it("renders an empty string as empty output", () => {
    expect(renderMarkdown("")).toBe("");
    expect(renderMarkdown("\n\n")).toBe("");
  });

  it("renders paragraphs, line breaks and blank-line separation", () => {
    expect(renderMarkdown("hello")).toBe("<p>hello</p>");
    expect(renderMarkdown("one\ntwo")).toBe("<p>one<br>two</p>");
    expect(renderMarkdown("one\n\ntwo")).toBe("<p>one</p><p>two</p>");
    expect(renderMarkdown("one\r\ntwo\r\n\r\nthree")).toBe("<p>one<br>two</p><p>three</p>");
  });

  it("renders headings from # to ### only", () => {
    expect(renderMarkdown("# One")).toBe("<h2>One</h2>");
    expect(renderMarkdown("## Two")).toBe("<h3>Two</h3>");
    expect(renderMarkdown("### Three")).toBe("<h4>Three</h4>");
    expect(renderMarkdown("#### Four")).toBe("<p>#### Four</p>");
    expect(renderMarkdown("#NoSpace")).toBe("<p>#NoSpace</p>");
  });

  it("renders dash and star lists as one list until a non-list line", () => {
    expect(renderMarkdown("- first\n- second")).toBe("<ul><li>first</li><li>second</li></ul>");
    expect(renderMarkdown("* a\n* b\n\nafter")).toBe("<ul><li>a</li><li>b</li></ul><p>after</p>");
    expect(renderMarkdown("  - indented")).toBe("<ul><li>indented</li></ul>");
  });

  it("renders blockquotes separately from paragraphs", () => {
    expect(renderMarkdown("> quoted")).toBe("<blockquote>quoted</blockquote>");
    expect(renderMarkdown("> **loud**\n\nafter")).toBe("<blockquote><strong>loud</strong></blockquote><p>after</p>");
  });

  it("renders fenced code blocks without inline formatting", () => {
    const html = renderMarkdown("before\n```\nconst x = 1 < 2;\n**not bold**\n```\nafter");
    expect(html).toBe("<p>before</p><pre><code>const x = 1 &lt; 2;\n**not bold**</code></pre><p>after</p>");
  });

  it("closes an unclosed code fence at the end of the message", () => {
    expect(renderMarkdown("```\nx < y")).toBe("<pre><code>x &lt; y</code></pre>");
  });
});

describe("renderMarkdown inline formatting", () => {
  it("renders bold, italic and inline code", () => {
    expect(renderMarkdown("**bold** and *thin*")).toBe("<p><strong>bold</strong> and <em>thin</em></p>");
    expect(renderMarkdown("run `npm test` now")).toBe("<p>run <code>npm test</code> now</p>");
  });

  it("does not format markdown characters inside inline code", () => {
    expect(renderMarkdown("`**not bold** *not italic*`")).toBe("<p><code>**not bold** *not italic*</code></p>");
  });

  it("formats inline code and emphasis inside list items and quotes", () => {
    expect(renderMarkdown("- **one** `two`\n> *three*")).toBe("<ul><li><strong>one</strong> <code>two</code></li></ul><blockquote><em>three</em></blockquote>");
  });

  it("does not italicise asterisks inside words", () => {
    expect(renderMarkdown("a*b*c")).toBe("<p>a*b*c</p>");
    expect(renderMarkdown("snake_case_name")).toBe("<p>snake_case_name</p>");
  });
});

describe("renderMarkdown links and safety", () => {
  it("escapes raw HTML tags and attributes", () => {
    const html = renderMarkdown('<script>alert("x")</script> and <img src=x onerror=alert(1)>');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("escapes HTML inside code blocks, headings and quotes", () => {
    expect(renderMarkdown("```\n<script>x</script>\n```")).toBe("<pre><code>&lt;script&gt;x&lt;/script&gt;</code></pre>");
    expect(renderMarkdown("# <b>Title</b>")).toBe("<h2>&lt;b&gt;Title&lt;/b&gt;</h2>");
    expect(renderMarkdown("> <i>quote</i>")).toBe("<blockquote>&lt;i&gt;quote&lt;/i&gt;</blockquote>");
  });

  it("turns http and https links into safe anchor tags", () => {
    const html = renderMarkdown("[docs](https://example.com/a?b=1&c=2)");
    expect(html).toBe('<p><a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">docs</a></p>');
    expect(renderMarkdown("[plain](http://example.com)")).toContain('href="http://example.com"');
  });

  it("does not create anchors for javascript, data or other schemes", () => {
    const js = renderMarkdown("[click](javascript:alert(1))");
    expect(js).not.toContain("<a");
    const data = renderMarkdown("[click](data:text/html,<script>alert(1)</script>)");
    expect(data).not.toContain("<a");
    expect(data).not.toContain("<script>");
    const file = renderMarkdown("[click](file:///etc/passwd)");
    expect(file).not.toContain("<a");
    const relative = renderMarkdown("[click](/local/path)");
    expect(relative).not.toContain("<a");
  });

  it("cannot break out of an anchor href with quotes", () => {
    const html = renderMarkdown('[x](https://example.com/"onmouseover="alert(1))');
    expect(html).not.toContain('"onmouseover="');
    expect(html).not.toContain("<a href=\"https://example.com/\"onmouseover");
  });

  it("only formats bold and italic around simple content", () => {
    expect(renderMarkdown("**a**b")).toBe("<p><strong>a</strong>b</p>");
    expect(renderMarkdown("****")).toBe("<p>****</p>");
    expect(renderMarkdown("**unclosed")).toBe("<p>**unclosed</p>");
  });
});

describe("plainText", () => {
  it("strips markdown markers, code fences and extra whitespace", () => {
    const text = plainText("# Title\n\nSome **bold** text\n\n```\ncode here\n```\n\n> quote");
    expect(text).not.toContain("#");
    expect(text).not.toContain("**");
    expect(text).not.toContain("```");
    expect(text).not.toContain("code here");
    expect(text).toContain("Title");
    expect(text).toContain("Some bold text");
    expect(text).toContain("quote");
    expect(text).not.toMatch(/\s{2,}/);
  });

  it("truncates to the requested maximum with an ellipsis", () => {
    const out = plainText("x".repeat(20), 10);
    expect(out).toHaveLength(10);
    expect(out.endsWith("…")).toBe(true);
    expect(plainText("short", 200)).toBe("short");
  });

  it("handles empty input", () => {
    expect(plainText("")).toBe("");
  });
});
