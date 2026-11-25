// Mirrors src/instrumentation.ts: the canvas style compiler is warmed before
// anything reads a canvas entry (the server does this at start).
import { warmCanvasCompiler } from "@/agent/canvas-compiler";

await warmCanvasCompiler();
