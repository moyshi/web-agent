/*
 * Per-session text-box history — the pure half, shared by the canvas
 * runtime (loaded before /canvas/runtime.js as window.WebAgentInputHistory)
 * and the app (src/shared/input-history.ts imports this file). No DOM, no
 * fetch: list operations + the ↑/↓ navigator, terminal-like.
 *
 * The list is oldest first, newest last; ONE list per session
 * (.claude/web-agent/canvas/<sessionId>/history.json), shared by canvas
 * reply fields, the welcome box and every Activity composer.
 */
(function (root, factory) {
  // Always a global (the canvas; the app's side-effect import), plus
  // module.exports where a CommonJS loader runs it.
  var api = factory();
  if (root) root.WebAgentInputHistory = api;
  if (typeof module === "object" && module && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /** Entries kept per session (the oldest go first). */
  var MAX_ENTRIES = 100;
  /** Longest entry kept (a bigger paste is not worth recalling whole). */
  var MAX_ENTRY_CHARS = 20000;

  /** The text as it is recorded: trimmed; "" = nothing to record. */
  function normalizeEntry(text) {
    if (typeof text !== "string") return "";
    var t = text.trim();
    return t.length > MAX_ENTRY_CHARS ? "" : t;
  }

  /**
   * `list` + `text` → a NEW list: empty text, or text identical to the
   * newest entry, changes nothing; capped to the last `max` entries.
   */
  function addEntry(list, text, max) {
    var cap = typeof max === "number" && max > 0 ? max : MAX_ENTRIES;
    var t = normalizeEntry(text);
    var base = Array.isArray(list) ? list : [];
    if (!t || base[base.length - 1] === t) return base.length > cap ? base.slice(-cap) : base;
    var next = base.concat([t]);
    return next.length > cap ? next.slice(next.length - cap) : next;
  }

  /** Several texts in send order (one send may carry several fields). */
  function addEntries(list, texts, max) {
    var next = Array.isArray(list) ? list : [];
    if (!Array.isArray(texts)) return next;
    for (var i = 0; i < texts.length; i++) next = addEntry(next, texts[i], max);
    return next;
  }

  /** Untrusted JSON (history.json, a response) → a clean list. */
  function normalizeList(raw) {
    var src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.entries : raw;
    return addEntries([], Array.isArray(src) ? src : []);
  }

  // ------------------------------------------------------------- navigator
  //
  // State per text field: { index, draft, entries }.
  //   index -1   = not navigating (the field shows the user's own text)
  //   index ≥ 0  = showing entries[index] (a snapshot taken when ↑ started)
  //   draft      = the unsent text the field had when ↑ started; ↓ past the
  //                newest entry brings it back.

  function initialState() {
    return { index: -1, draft: "", entries: [] };
  }

  /** A plain ↑ / ↓ (no modifier, not an IME composition). */
  function isNavigationKey(e) {
    if (!e || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return false;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
    if (e.isComposing || e.keyCode === 229) return false;
    return true;
  }

  function caretOnFirstLine(field) {
    var start = typeof field.selectionStart === "number" ? field.selectionStart : 0;
    return String(field.value).slice(0, start).indexOf("\n") === -1;
  }

  /**
   * One ↑ ("up") or ↓ ("down") in a text field.
   *   state   — this field's navigator state (initialState() at first)
   *   entries — the session's list now (used when ↑ starts navigating)
   *   field   — { value, selectionStart, selectionEnd, multiline }
   * → { handled, state, value }: when handled, the caller prevents the
   * key's default and puts `value` in the field (caret at the end).
   *
   * ↑ goes older when the field is empty, OR still shows an unedited
   * recalled entry, OR the caret is on the first line (a single-line
   * field: anywhere). ↓ goes newer while an unedited entry is shown; past
   * the newest the draft comes back (otherwise ↓ is a normal caret move).
   * A recalled entry the user edited is their own text again: the edit
   * becomes the draft and navigation starts over.
   */
  function navigate(state, entries, direction, field) {
    var st = state && typeof state.index === "number" ? state : initialState();
    var value = field && field.value != null ? String(field.value) : "";
    var multiline = !!(field && field.multiline);
    var none = { handled: false, state: st, value: value };

    // Edited (or replaced by the page) since we put an entry in: start over.
    if (st.index >= 0 && value !== st.entries[st.index]) {
      st = { index: -1, draft: value, entries: [] };
      none = { handled: false, state: st, value: value };
    }
    var showing = st.index >= 0;

    if (direction === "up") {
      var list = showing ? st.entries : Array.isArray(entries) ? entries : [];
      if (!list.length) return none;
      var canGo = value === "" || showing || !multiline || caretOnFirstLine(field);
      if (!canGo) return none;
      if (!showing) {
        var newest = list.length - 1;
        return { handled: true, state: { index: newest, draft: value, entries: list.slice() }, value: list[newest] };
      }
      // Already at the oldest: stay there (the key is still ours).
      var older = Math.max(0, st.index - 1);
      return { handled: true, state: { index: older, draft: st.draft, entries: st.entries }, value: st.entries[older] };
    }

    if (direction === "down") {
      if (!showing) return none;
      if (st.index + 1 >= st.entries.length) {
        return { handled: true, state: { index: -1, draft: "", entries: [] }, value: st.draft };
      }
      var newer = st.index + 1;
      return { handled: true, state: { index: newer, draft: st.draft, entries: st.entries }, value: st.entries[newer] };
    }
    return none;
  }

  return {
    MAX_ENTRIES: MAX_ENTRIES,
    MAX_ENTRY_CHARS: MAX_ENTRY_CHARS,
    normalizeEntry: normalizeEntry,
    addEntry: addEntry,
    addEntries: addEntries,
    normalizeList: normalizeList,
    initialState: initialState,
    isNavigationKey: isNavigationKey,
    caretOnFirstLine: caretOnFirstLine,
    navigate: navigate,
  };
});
