/**
 * Client-Side Screen Registry & Zero-Think Navigation Store
 *
 * Caches rendered screens/views (such as 'main' / command center) in browser memory.
 * Allows instant, zero-latency navigation back to previous screens without triggering
 * an LLM turn, model "Thinking..." cycle, or server re-rendering.
 */

import type { ComponentNode } from "@/protocol";

export interface CachedScreen {
  screenId: string;
  title?: string;
  html?: string;
  node?: ComponentNode;
  timestamp: number;
}

class ScreenStore {
  private screens = new Map<string, CachedScreen>();
  private activeScreenId: string | null = null;
  private listeners = new Set<(screenId: string, screen: CachedScreen) => void>();

  /**
   * Registers or updates a named screen in the client cache.
   */
  register(screenId: string, content: { title?: string; html?: string; node?: ComponentNode }): CachedScreen {
    const cached: CachedScreen = {
      screenId,
      title: content.title,
      html: content.html,
      node: content.node,
      timestamp: Date.now(),
    };
    this.screens.set(screenId, cached);

    // If first screen registered, set as active
    if (!this.activeScreenId) {
      this.activeScreenId = screenId;
    }

    return cached;
  }

  /**
   * Gets a cached screen by its ID.
   */
  get(screenId: string): CachedScreen | undefined {
    return this.screens.get(screenId);
  }

  /**
   * Checks if a screen ID exists in cache.
   */
  has(screenId: string): boolean {
    return this.screens.has(screenId);
  }

  /**
   * Gets the active screen ID.
   */
  getActiveScreenId(): string | null {
    return this.activeScreenId;
  }

  /**
   * Performs an instant client-side switch to a cached screen.
   * Runs in 0ms without server dispatch or LLM thinking cycle.
   */
  goTo(screenId: string): boolean {
    const target = this.screens.get(screenId);
    if (!target) return false;

    this.activeScreenId = screenId;
    for (const listener of this.listeners) {
      try {
        listener(screenId, target);
      } catch (err) {
        console.error("Screen switch listener failed:", err);
      }
    }
    return true;
  }

  /**
   * Subscribes a listener to client-side screen transitions.
   */
  subscribe(listener: (screenId: string, screen: CachedScreen) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Clears the screen cache.
   */
  clear(): void {
    this.screens.clear();
    this.activeScreenId = null;
  }
}

export const screenStore = new ScreenStore();

// Attach global client navigation helper in browser environment
if (typeof window !== "undefined") {
  (window as any).screenStore = screenStore;
  (window as any).clientGoTo = (screenId: string) => screenStore.goTo(screenId);
}
