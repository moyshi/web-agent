import { describe, it, expect } from "vitest";
import { validateComponentTree, validateTreeLimits } from "@/protocol";
import { ProtocolError } from "@/shared/errors";
import type { ComponentTree, ComponentNode } from "@/protocol";

describe("Protocol Layer", () => {
  it("validates a standard canvas tree successfully", () => {
    const validTree: ComponentTree = {
      protocol: "1.0",
      revision: 1,
      root: {
        id: "canvas-slide",
        kind: "html",
        html: "<div id='slide-root'>Hello Claude Code</div>",
        style: { height: "100%", width: "100%" },
      },
    };

    const result = validateComponentTree(validTree);
    expect(result.protocol).toBe("1.0");
    expect(result.revision).toBe(1);
    expect(result.root.kind).toBe("html");
    expect(result.root.id).toBe("canvas-slide");
  });

  it("tree.root IS the canvas node — no split wrapper, no theme", () => {
    const tree: ComponentTree = {
      protocol: "1.0",
      revision: 1,
      root: {
        id: "canvas-slide",
        kind: "html",
        html: "<div id='slide-root'>Interactive Slide</div>",
      },
    };

    const validated = validateComponentTree(tree);
    expect(validated.root.kind).toBe("html");
    expect(validated.root.id).toBe("canvas-slide");
    // no theme field in the tree shape anymore
    expect(Object.keys(validated).sort()).toEqual(["protocol", "revision", "root"]);
  });

  it("rejects retired node kinds (the 20 dead kinds no longer parse)", () => {
    const retiredKinds = [
      "stack",
      "split",
      "grid",
      "tabs",
      "overlay",
      "text",
      "markdown",
      "code",
      "status",
      "button",
      "composer",
      "question",
      "permission",
      "taskList",
      "progress",
      "file",
      "agentView",
      "activityLedger",
      "error",
      "unknown",
    ];
    for (const kind of retiredKinds) {
      const badTree = {
        protocol: "1.0",
        revision: 1,
        root: { id: "x", kind, children: [] },
      };
      expect(() => validateComponentTree(badTree), `kind=${kind}`).toThrowError();
    }
  });

  it("validateTreeLimits is a constant depth/count check (html|tsx have no children)", () => {
    const htmlRoot: ComponentNode = {
      id: "root",
      kind: "html",
      html: "<div>hi</div>",
    };
    const tsxRoot: ComponentNode = {
      id: "root",
      kind: "tsx",
      code: "export default function App() { return <div>hi</div>; }",
    };

    expect(validateTreeLimits(htmlRoot)).toEqual({ depth: 1, count: 1 });
    expect(validateTreeLimits(tsxRoot)).toEqual({ depth: 1, count: 1 });
  });

  it("enforces payload byte size <= 1MB", () => {
    const hugeContent = "x".repeat(1024 * 1024 + 100);
    const hugeTree = {
      protocol: "1.0",
      revision: 1,
      root: {
        id: "root",
        kind: "html",
        html: hugeContent,
      },
    };

    expect(() => validateComponentTree(hugeTree)).toThrowError(ProtocolError);
    expect(() => validateComponentTree(hugeTree)).toThrow(/MAX_PAYLOAD_SIZE_EXCEEDED/);
  });

  describe("Interactive UI Nodes (HTML & TSX)", () => {
    it("validates HtmlNode with full markup, css, and js", () => {
      const tree: ComponentTree = {
        protocol: "1.0",
        revision: 1,
        root: {
          id: "canvas-html",
          kind: "html",
          title: "Interactive Counter",
          html: "<div class='p-4 text-center'><button id='btn'>Click</button></div>",
          css: "button { background: blue; color: white; }",
          js: "document.getElementById('btn').onclick = () => alert('Clicked');",
          sandbox: "allow-scripts allow-forms allow-same-origin",
        },
      };

      const validated = validateComponentTree(tree);
      expect(validated.root.kind).toBe("html");
      const root = validated.root as any;
      expect(root.html).toContain("<button id='btn'>");
      expect(root.css).toContain("background: blue");
      expect(root.title).toBe("Interactive Counter");
    });

    it("validates TsxNode with React component code", () => {
      const tree: ComponentTree = {
        protocol: "1.0",
        revision: 1,
        root: {
          id: "canvas-tsx",
          kind: "tsx",
          title: "React Calculator App",
          code: `
            import React, { useState } from 'react';
            export default function Calculator() {
              const [count, setCount] = useState(0);
              return <div className="p-4"><button onClick={() => setCount(c => c + 1)}>{count}</button></div>;
            }
          `,
        },
      };

      const validated = validateComponentTree(tree);
      expect(validated.root.kind).toBe("tsx");
      const root = validated.root as any;
      expect(root.code).toContain("export default function Calculator");
      expect(root.title).toBe("React Calculator App");
    });
  });
});