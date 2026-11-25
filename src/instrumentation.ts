/**
 * Next.js server start hook: prepares the canvas style compiler (Tailwind v4,
 * see src/agent/canvas-compiler.ts) before the first request, so the first
 * canvas save or bootstrap compiles synchronously.
 */
export async function register(): Promise<void> {
  // This exact shape lets Next drop the import from the edge bundle.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { warmCanvasCompiler } = await import("./agent/canvas-compiler");
    await warmCanvasCompiler();
  }
}
