/**
 * Protocol: component tree & node vocabulary.
 *
 * The vocabulary is the two kinds actually minted: `html` slides and
 * `tsx` components. The 20 layout/content/sensitive/operational node
 * kinds, `ThemeTokens`, and the tree `bindings` field are all gone —
 * no producer mints them and the canvas is a single full-bleed
 * surface (tree.root IS the canvas node).
 */
import type { ProtocolVersion } from "./version";

export interface StyleTokens {
  padding?: string | number;
  margin?: string | number;
  color?: string;
  backgroundColor?: string;
  fontSize?: string | number;
  fontWeight?: string | number;
  border?: string;
  borderRadius?: string | number;
  width?: string | number;
  height?: string | number;
  flex?: string | number;
  alignItems?: string;
  justifyContent?: string;
  overflow?: string;
  maxWidth?: string | number;
  minWidth?: string | number;
  alignSelf?: "auto" | "flex-start" | "flex-end" | "center" | "baseline" | "stretch";
  display?: "flex" | "grid" | "block" | "inline" | "inline-block" | "none";
  flexDirection?: "row" | "row-reverse" | "column" | "column-reverse";
  boxSizing?: "border-box" | "content-box";
  textAlign?: "left" | "right" | "center" | "justify" | "start" | "end";
  lineHeight?: string | number;
}

export interface NodeBase<K extends string> {
  id: string;
  kind: K;
  style?: StyleTokens;
  aria?: {
    label?: string;
    description?: string;
  };
  visibility?: {
    when?: string;
  };
  /**
   * The canvas's saved live data (state.json): the page starts with it
   * (canvas.state / useCanvasState). Absent = empty.
   */
  state?: Record<string, unknown>;
}

export interface HtmlNode extends NodeBase<"html"> {
  html: string;
  css?: string;
  /** Server-generated Tailwind utilities for the classes this canvas uses. */
  kitCss?: string;
  js?: string;
  sandbox?: string;
  title?: string;
  height?: string | number;
}

export interface TsxNode extends NodeBase<"tsx"> {
  /** The agent's main.tsx source. */
  code: string;
  /** Server-compiled JS (src/agent/canvas-compiler.ts) the iframe runs. */
  compiled?: string;
  /** On-demand kit bundles the compiled code needs. */
  chunks?: ("charts" | "icons")[];
  /** Server-generated Tailwind utilities for the classes this canvas uses. */
  kitCss?: string;
  props?: Record<string, any>;
  title?: string;
  height?: string | number;
}

export type ComponentNode = HtmlNode | TsxNode;

export interface ComponentTree {
  protocol: ProtocolVersion;
  revision: number;
  root: ComponentNode;
  /**
   * Sibling files of the canvas entry (styles.css, app.js, data.json …):
   * path relative to the agent canvas dir → "size:mtimeMs" stamp. Lets the
   * client tell a stylesheet-only save (re-fetch that <link>) from one that
   * needs a full iframe reload.
   */
  assets?: Record<string, string>;
}