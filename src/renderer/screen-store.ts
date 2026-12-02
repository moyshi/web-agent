/**
 * Client-side screen cache (data-goto navigation).
 *
 * Every canvas page registers its #slide-root as a named screen
 * (canvas.register_screen); canvas.goto replays a cached screen into the
 * page (restore_screen) — instant, no agent turn, no server round trip.
 */

class ScreenStore {
  private screens = new Map<string, string>();

  /** Registers or replaces a screen's #slide-root markup. */
  register(screenId: string, html: string): void {
    this.screens.set(screenId, html);
  }

  /** The cached markup of a screen, if any. */
  get(screenId: string): string | undefined {
    return this.screens.get(screenId);
  }

  clear(): void {
    this.screens.clear();
  }
}

export const screenStore = new ScreenStore();
