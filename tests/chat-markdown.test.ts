import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatMarkdown } from "@/app/session/[id]/components/chat-markdown";

const html = (text: string) => renderToStaticMarkup(createElement(ChatMarkdown, { text }));

describe("ChatMarkdown", () => {
  it("renders a GFM table with alignment", () => {
    const out = html("Result:\n\n| Name | Count |\n|:-----|------:|\n| a | `1` |\n| b | **2** |");
    expect(out).toContain("<table");
    expect(out).toMatch(/<th[^>]*>Name<\/th>/);
    expect(out).toMatch(/<td style="text-align:right"[^>]*><code[^>]*>1<\/code><\/td>/);
    expect(out).toContain("<strong");
    expect(out).not.toContain("| a |");
  });

  it("renders a table directly after a paragraph line", () => {
    expect(html("Summary\n| a | b |\n|---|---|\n| 1 | 2 |")).toContain("<table");
  });

  it("keeps a half-streamed table (no separator yet) as text", () => {
    const out = html("| a | b |");
    expect(out).not.toContain("<table");
    expect(out).toContain("| a | b |");
  });

  it("renders task lists, strikethrough and code fences", () => {
    const out = html("- [x] done\n- [ ] next\n\n~~old~~\n\n```ts\nconst x = 1;\n```");
    expect(out).toContain('type="checkbox"');
    expect(out).toContain("<del>old</del>");
    expect(out).toContain("<pre");
    expect(out).toContain("const x = 1;");
  });

  it("opens http(s) links in a new tab and drops unsafe ones", () => {
    const out = html("[ok](https://example.com) [bad](javascript:alert(1))");
    expect(out).toContain('href="https://example.com" target="_blank" rel="noreferrer"');
    expect(out).not.toContain("javascript:");
    expect(out).toContain("bad");
  });

  it("does not render raw HTML or load images", () => {
    const out = html('<img src="x" onerror="alert(1)">\n\n![logo](https://example.com/a.png)');
    expect(out).not.toContain("<img");
    expect(out).toContain("[logo]");
  });
});
