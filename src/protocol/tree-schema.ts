/**
 * Protocol: zod schemas + the single validation gate.
 *
 * The vocabulary is html|tsx: the 20 dead node schemas,
 * ThemeTokensSchema (theme died), and the split/mobileOrder +
 * children/tabs traversal checks are gone (html|tsx have no children).
 */
import { z } from "zod";
import { PROTOCOL_LIMITS } from "@/shared/limits";
import { ProtocolError } from "@/shared/errors";
import type { ComponentNode, ComponentTree } from "./tree";
import { PROTOCOL_VERSION } from "./version";

// --- Token Schemas ---
export const StyleTokensSchema = z.object({
  padding: z.union([z.string(), z.number()]).optional(),
  margin: z.union([z.string(), z.number()]).optional(),
  color: z.string().optional(),
  backgroundColor: z.string().optional(),
  fontSize: z.union([z.string(), z.number()]).optional(),
  fontWeight: z.union([z.string(), z.number()]).optional(),
  border: z.string().optional(),
  borderRadius: z.union([z.string(), z.number()]).optional(),
  width: z.union([z.string(), z.number()]).optional(),
  height: z.union([z.string(), z.number()]).optional(),
  flex: z.union([z.string(), z.number()]).optional(),
  alignItems: z.string().optional(),
  justifyContent: z.string().optional(),
  overflow: z.string().optional(),
  maxWidth: z.union([z.string(), z.number()]).optional(),
  minWidth: z.union([z.string(), z.number()]).optional(),
  alignSelf: z.enum(["auto", "flex-start", "flex-end", "center", "baseline", "stretch"]).optional(),
  display: z.enum(["flex", "grid", "block", "inline", "inline-block", "none"]).optional(),
  flexDirection: z.enum(["row", "row-reverse", "column", "column-reverse"]).optional(),
  boxSizing: z.enum(["border-box", "content-box"]).optional(),
  textAlign: z.enum(["left", "right", "center", "justify", "start", "end"]).optional(),
  lineHeight: z.union([z.string(), z.number()]).optional(),
}).strict();

const NodeBaseSchema = z.object({
  id: z.string().min(1),
  style: StyleTokensSchema.optional(),
  aria: z.object({
    label: z.string().optional(),
    description: z.string().optional(),
  }).optional(),
  visibility: z.object({
    when: z.string().optional(),
  }).optional(),
  state: z.record(z.string(), z.unknown()).optional(),
});

// The two minted kinds
export const ComponentNodeSchema: z.ZodType<ComponentNode> = z.discriminatedUnion("kind", [
  NodeBaseSchema.extend({
    kind: z.literal("html"),
    html: z.string(),
    css: z.string().optional(),
    kitCss: z.string().optional(),
    js: z.string().optional(),
    sandbox: z.string().optional(),
    title: z.string().optional(),
    height: z.union([z.string(), z.number()]).optional(),
  }),
  NodeBaseSchema.extend({
    kind: z.literal("tsx"),
    code: z.string(),
    compiled: z.string().optional(),
    chunks: z.array(z.enum(["charts", "icons"])).optional(),
    kitCss: z.string().optional(),
    props: z.record(z.string(), z.any()).optional(),
    title: z.string().optional(),
    height: z.union([z.string(), z.number()]).optional(),
  }),
]);

export const ComponentTreeSchema = z.object({
  protocol: z.literal(PROTOCOL_VERSION),
  revision: z.number().int().nonnegative(),
  root: ComponentNodeSchema,
  assets: z.record(z.string(), z.string()).optional(),
});

/**
 * The single validation gate: untrusted input becomes a trusted ComponentTree
 * here. html|tsx have no children (a tree is one node), so the size cap is
 * the only limit.
 */
export function validateComponentTree(input: unknown): ComponentTree {
  const json = JSON.stringify(input);
  if (Buffer.byteLength(json, "utf-8") > PROTOCOL_LIMITS.MAX_PAYLOAD_BYTES) {
    throw new ProtocolError("Payload size exceeds 1MB limit", "MAX_PAYLOAD_SIZE_EXCEEDED");
  }
  return ComponentTreeSchema.parse(input);
}