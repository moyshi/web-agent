/*
 * Canvas iframe runtime — served same-origin from /canvas/runtime.js.
 *
 *   - vendored, version-pinned libraries load from /canvas/vendor/*.js
 *   - the per-render bootstrap (window.__sessionId, __serverOrigin) is a
 *     short inline <script> emitted by src/renderer/iframe-document.ts
 *   - canvas.submit goes through postMessage to the parent page, which
 *     POSTs /api/canvas/submit — the iframe never fetches directly (no
 *     double-fire, no dedupe hack). Stopping the agent is the header's
 *     job only (Stop / Stop all); the iframe has no interrupt path.
 *   - the iframe renders NO activity UI: no overlay, no blur, no pill.
 *     A submit never covers or blocks the slide; activity and status live
 *     in the parent page (its Activity panel).
 *   - ready handshake (D12): posts {type:"canvas.ready"} once its message
 *     listeners exist; the parent buffers everything until then.
 *   - every save is a FULL RELOAD (the parent remounts the iframe); there
 *     is no update-in-place path.
 *   - run_js (canvas tool): {type:"run_js", id, code[, box, revision],
 *     timeoutMs} runs `code` as an async function body in this page (or, on
 *     the main canvas, relays it to box NAME's nested iframe once that box
 *     shows revision ≥ `revision`) and answers
 *     {type:"canvas.run_js_result", id, result:{ok, result, logs, error}}.
 *     Changes it makes are temporary: they live only in this page, EXCEPT
 *     canvas.setState (below), which is saved to state.json.
 *   - canvas state: window.canvas.state/setState/subscribe + useCanvasState
 *     (see the "canvas state" section). "tasks" (the agent's task list) is
 *     host-owned: setState ignores it, {type:"canvas.host_state", patch}
 *     from the parent applies it; useTasks() reads it.
 */

// --- runtime state ---
window.__lastClickedButtonText = "";
window.__lastClickedBtnEl = null;

// Viewport awareness: report the live canvas viewport size to the host app
// so the agent learns the actual screen size it is rendering into. Trailing
// debounce: a resize drag posts once, with its FINAL size (the server stores
// every report).
var VIEWPORT_REPORT_MS = 150;
var viewportTimer = 0;
window.__reportCanvasViewport = function() {
  clearTimeout(viewportTimer);
  viewportTimer = setTimeout(function () {
    try {
      var de = document.documentElement;
      window.parent.postMessage({
        type: "canvas.viewport",
        sessionId: window.__sessionId,
        width: de.clientWidth,
        height: de.clientHeight
      }, "*");
    } catch (e) { /* cross-origin or detached frame — ignore */ }
  }, VIEWPORT_REPORT_MS);
};
window.addEventListener("load", window.__reportCanvasViewport);
window.addEventListener("resize", window.__reportCanvasViewport);
setTimeout(window.__reportCanvasViewport, 60);
setTimeout(window.__reportCanvasViewport, 600);

// --- pending text (click acknowledged until the agent answers) -------------
//
// Every submit REPLACES the clicked button, in place, with a spinner + the
// "what happens next" text (same box, same look; it never grows: a text
// that does not fit leaves the spinner alone), and locks SENDING (no double sends;
// links and other buttons keep working, see blockWhilePending) until:
//   - the agent saves (every save is a full reload → state is gone), or
//   - the parent posts {type:"canvas.pending_clear"} (the turn ended
//     without a save, or the submit was not accepted).
// The text is authored by the agent with the button:
//   submit('act', { pending: 'Building the form…' })
//   submitForm(form, 'act', { pending: '…' })
//   <button data-action="act" data-pending="…">
// No text → PENDING_FALLBACK. The overlay is appended to <body> (position:
// fixed), never inserted into the slide's own (React-managed) DOM.
var PENDING_FALLBACK = "Sent · working…";
var CLICK_FRESH_MS = 1500;
window.__lastClickedAt = 0;
var pendingState = null; // { el, anchor, raf }
// Controls that are KNOWN to send to the agent (a marker in the markup).
// A plain <button onClick={() => submit(…)}> has none: it is only known as a
// send once clicked, when submit() refuses it and shows the busy hint.
var SEND_CONTROLS = "[data-action],[data-submit],[action]:not(form)," +
  "form button:not([type=button]):not([type=reset]),form input[type=submit],form input[type=image]";
var BUSY_HINT = "The agent is still working on your last action…";
var BUSY_HINT_MS = 2500;

/** A short hint at the bottom when a send is refused while the agent works. */
function showBusyHint() {
  ensurePendingStyle();
  var old = document.getElementById("canvas-busy-hint");
  if (old && old.parentNode) old.parentNode.removeChild(old);
  var el = document.createElement("div");
  el.setAttribute("id", "canvas-busy-hint");
  el.setAttribute("data-canvas-busy-hint", "");
  el.setAttribute("role", "status");
  el.textContent = BUSY_HINT;
  (document.body || document.documentElement).appendChild(el);
  setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, BUSY_HINT_MS);
}

function pendingText(v) {
  var s = typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "";
  return s ? s.slice(0, 160) : PENDING_FALLBACK;
}

function ensurePendingStyle() {
  if (document.getElementById("canvas-pending-style")) return;
  var st = document.createElement("style");
  st.id = "canvas-pending-style";
  st.textContent =
    "@keyframes canvas-pending-spin{to{transform:rotate(360deg)}}" +
    "@keyframes canvas-pending-in{from{opacity:0}to{opacity:1}}" +
    "[data-canvas-pending-anchor]{visibility:hidden!important}" +
    // Only controls KNOWN to send look locked; links, tabs and other buttons stay as they are.
    "html[data-canvas-pending] :is(" + SEND_CONTROLS + "):not([data-canvas-pending-anchor]){cursor:progress!important;opacity:.55}" +
    "[data-canvas-busy-hint]{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483001;max-width:min(560px,calc(100vw - 32px));" +
    "padding:8px 14px;border-radius:8px;background:var(--popover,#1f1f1f);color:var(--popover-foreground,#fff);border:1px solid var(--border,#333);" +
    "font:13px/1.4 Inter,system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.35);pointer-events:none;animation:canvas-pending-in .15s ease-out both}" +
    // Text fields look read-only while locked (typing is blocked, see blockWhilePending).
    "html[data-canvas-pending] :is(textarea,[contenteditable]:not([contenteditable=false])," +
    "input:not([type=button],[type=submit],[type=reset],[type=image],[type=checkbox],[type=radio],[type=range],[type=color],[type=file],[type=hidden]))" +
    "{cursor:not-allowed!important;opacity:.55;caret-color:transparent}" +
    "[data-canvas-pending-el]{position:fixed;z-index:2147483000;display:flex;align-items:center;justify-content:center;gap:8px;box-sizing:border-box;" +
    "overflow:hidden;white-space:nowrap;padding:0 12px;font-family:Inter,system-ui,sans-serif;line-height:1.3;pointer-events:none;" +
    "animation:canvas-pending-in .15s ease-out both}" +
    "[data-canvas-pending-el][data-spinner-only]>span{display:none}" +
    "[data-canvas-pending-el] svg{flex-shrink:0;animation:canvas-pending-spin .8s linear infinite}" +
    "@media (prefers-reduced-motion: reduce){[data-canvas-pending-el],[data-canvas-pending-el] svg{animation:none}}";
  (document.head || document.documentElement).appendChild(st);
}

/** The pending element takes the button's look (colours, radius, font). */
function copyButtonLook(el, anchor) {
  var cs = null;
  try { if (anchor) cs = getComputedStyle(anchor); } catch (e) {}
  if (!cs) {
    el.style.color = "var(--primary-foreground, #111)";
    el.style.background = "var(--primary, #f5b94a)";
    el.style.borderRadius = "999px";
    el.style.fontSize = "13px";
    el.style.fontWeight = "500";
    return;
  }
  var bg = cs.backgroundColor;
  var clear = !bg || bg === "transparent" || /rgba\([^)]*,\s*0\)$/.test(bg);
  // Always opaque: the button's (maybe translucent) colour over the page
  // background, so the hidden button never shows through.
  el.style.background = clear ? "var(--background, #111)" : "linear-gradient(" + bg + "," + bg + "), var(--background, #111)";
  el.style.color = cs.color;
  el.style.borderRadius = cs.borderRadius;
  el.style.border = cs.borderTopWidth + " " + (cs.borderTopStyle || "solid") + " " + cs.borderTopColor;
  el.style.fontSize = cs.fontSize;
  el.style.fontWeight = cs.fontWeight;
  el.style.paddingLeft = cs.paddingLeft;
  el.style.paddingRight = cs.paddingRight;
}

function placePending() {
  if (!pendingState) return;
  var el = pendingState.el, a = pendingState.anchor;
  if (!a || !a.isConnected) {
    // Anchor gone (React re-render): keep the text, bottom-centre.
    el.style.left = "50%"; el.style.top = ""; el.style.bottom = "16px"; el.style.transform = "translateX(-50%)";
    return;
  }
  // Exactly the button's box: it NEVER grows. A text that does not fit is
  // not cut: the button shows the spinner alone (text kept for a11y/title).
  var r = a.getBoundingClientRect();
  el.style.transform = ""; el.style.bottom = "";
  el.style.top = r.top + "px"; el.style.left = r.left + "px";
  el.style.width = r.width + "px"; el.style.height = r.height + "px";
  el.removeAttribute("data-spinner-only");
  if (el.scrollWidth > el.clientWidth + 1) el.setAttribute("data-spinner-only", "");
}

function onPendingMove() {
  if (!pendingState || pendingState.raf) return;
  pendingState.raf = (window.requestAnimationFrame || setTimeout)(function () {
    if (pendingState) { pendingState.raf = 0; placePending(); }
  });
}

/** Replaces `anchor` in place with the pending text and locks the page. */
window.__canvasShowPending = function (anchor, text) {
  window.__canvasClearPending();
  ensurePendingStyle();
  var el = document.createElement("div");
  el.setAttribute("data-canvas-pending-el", "");
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  copyButtonLook(el, anchor);
  el.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg><span></span>';
  el.lastChild.textContent = pendingText(text);
  el.setAttribute("aria-label", pendingText(text));
  el.setAttribute("title", pendingText(text));
  (document.body || document.documentElement).appendChild(el);
  if (anchor && anchor.setAttribute) anchor.setAttribute("data-canvas-pending-anchor", "");
  document.documentElement.setAttribute("data-canvas-pending", "");
  pendingState = { el: el, anchor: anchor || null, raf: 0 };
  placePending();
  window.addEventListener("scroll", onPendingMove, true);
  window.addEventListener("resize", onPendingMove);
};

window.__canvasClearPending = function () {
  if (!pendingState) return;
  var s = pendingState;
  pendingState = null;
  // Unlocked without a save (turn ended, submit refused): the sent text
  // comes back into its box, unless the user typed something new there.
  if (s.emptied) {
    for (var i = 0; i < s.emptied.length; i++) {
      var it = s.emptied[i];
      if (it.el && it.el.isConnected !== false && !it.el.value) setFieldValue(it.el, it.text);
    }
  }
  if (s.raf && window.cancelAnimationFrame) window.cancelAnimationFrame(s.raf);
  if (s.el.parentNode) s.el.parentNode.removeChild(s.el);
  if (s.anchor && s.anchor.removeAttribute) s.anchor.removeAttribute("data-canvas-pending-anchor");
  document.documentElement.removeAttribute("data-canvas-pending");
  window.removeEventListener("scroll", onPendingMove, true);
  window.removeEventListener("resize", onPendingMove);
};

window.__canvasIsPending = function () { return !!pendingState; };

/**
 * Sets a text field's value so React sees it too: the native value setter
 * (React overrides the instance's) + a bubbling input event (onChange).
 */
function setFieldValue(el, value) {
  try {
    var proto = String(el.tagName).toUpperCase() === "TEXTAREA" ? window.HTMLTextAreaElement : window.HTMLInputElement;
    var desc = proto && Object.getOwnPropertyDescriptor(proto.prototype, "value");
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  } catch (e) {
    try { el.value = value; } catch (e2) {}
  }
}

/** The sent text leaves its box (it floats above it as a bubble); kept to restore on unlock. */
function emptySentFields(items) {
  if (!items || !items.length || !pendingState) return;
  var emptied = [];
  for (var i = 0; i < items.length; i++) {
    var el = items[i].el;
    if (!el || el.isConnected === false || !el.value) continue;
    emptied.push({ el: el, text: String(el.value) });
    setFieldValue(el, "");
  }
  if (emptied.length) pendingState.emptied = emptied;
}

/** A control's label: data-label, its visible text, else aria-label / title (icon buttons). */
function controlLabel(el) {
  if (!el || typeof el.getAttribute !== "function") return "";
  var pick = [el.getAttribute("data-label"), el.innerText, el.textContent, el.getAttribute("aria-label"), el.getAttribute("title")];
  for (var i = 0; i < pick.length; i++) {
    var s = pick[i] == null ? "" : String(pick[i]).trim();
    if (s) return s;
  }
  return "";
}

var NOT_TEXT_INPUTS = { button: 1, submit: 1, reset: 1, image: 1, checkbox: 1, radio: 1, range: 1, color: 1, file: 1, hidden: 1 };
/** A field you type into: text-like <input>, <textarea>, contenteditable. */
function isTextField(el) {
  if (!el || el.nodeType !== 1) return false;
  var tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    var type = String((el.getAttribute && el.getAttribute("type")) || "text").toLowerCase();
    return !NOT_TEXT_INPUTS[type];
  }
  return !!el.isContentEditable;
}

// Locked while pending = only SENDING is locked: form submits, clicks on
// controls marked as sends (SEND_CONTROLS), Enter in text fields, and all
// typing in text fields (visibly read-only, see the CSS), before the slide's
// own handlers see them (capture phase, registered first). Links, tabs and
// other buttons keep working; a button that calls submit() is refused by
// submit() itself (one submit per turn). Typing is blocked as a whole, never
// key by key: the agent's next save reloads the page anyway, so text typed
// now would be lost.
function blockWhilePending(e) {
  if (!pendingState) return;
  var t = e.target;
  if (e.type === "beforeinput") {
    if (!isTextField(t)) return;
  } else if (e.type === "keydown") {
    if (e.key !== "Enter" || !isTextField(t)) return;
    if (t.form) showBusyHint(); // Enter would have sent the form
  } else if (e.type === "click") {
    if (!(t && t.closest && t.closest(SEND_CONTROLS))) return;
    showBusyHint();
  } else if (e.type === "submit") {
    showBusyHint();
  }
  e.preventDefault();
  e.stopImmediatePropagation();
}
window.addEventListener("click", blockWhilePending, true);
window.addEventListener("submit", blockWhilePending, true);
window.addEventListener("keydown", blockWhilePending, true);
window.addEventListener("beforeinput", blockWhilePending, true);

/** The control a submit came from: the event's, else a FRESH real click. */
function submitAnchor(event) {
  var t = event && event.target && event.target.closest ? event.target.closest("button, [data-action], [data-action-type], [role=button]") || event.target : null;
  if (t && t.nodeType === 1) return t;
  var last = window.__lastClickedBtnEl;
  if (last && last.isConnected && Date.now() - window.__lastClickedAt < CLICK_FRESH_MS) return last;
  return null;
}

window.addEventListener("message", function (e) {
  if (e.source !== window.parent) return;
  if (!e.data || e.data.type !== "canvas.pending_clear") return;
  if (e.data.box && !window.__canvasBox) {
    // Main canvas: relay to that box's nested iframe.
    var frames = document.querySelectorAll("iframe[data-box-frame]");
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].getAttribute("data-box-frame") === e.data.box && frames[i].contentWindow) {
        try { frames[i].contentWindow.postMessage({ type: "canvas.pending_clear" }, "*"); } catch (err) {}
      }
    }
    return;
  }
  window.__canvasClearPending();
});

// A page opened mid-turn (moved here, reloaded): a submit is still waiting
// for its agent → lock with its pending text (no button to anchor it to).
// A box's lock is held by the main runtime until that box page is ready.
window.addEventListener("message", function (e) {
  if (e.source !== window.parent) return;
  if (!e.data || e.data.type !== "canvas.pending_show") return;
  if (e.data.box && !window.__canvasBox) {
    if (window.__canvasPendingForBox) window.__canvasPendingForBox(e.data.box, e.data.text);
    return;
  }
  if (!pendingState) window.__canvasShowPending(null, e.data.text);
});

document.addEventListener("click", function(e) {
  var btn = e.target && e.target.closest ? e.target.closest("button, [data-action], [data-action-type], [action]:not(form), [data-submit], [data-goto]") : null;
  if (btn) {
    window.__lastClickedBtnEl = btn;
    window.__lastClickedAt = Date.now();
    var lbl = controlLabel(btn);
    window.__lastClickedButtonText = lbl.trim().replace(/\s+/g, " ").slice(0, 120);
  }
}, true);

// Canvas forms reply through submitForm() (postMessage). A NATIVE submit
// would navigate the iframe to itself = a full reload, wiping live state
// (e.g. run_js changes) on every Send. Block it for every form without an
// explicit action="…" (those are real navigations the slide asked for).
document.addEventListener("submit", function(e) {
  var form = e.target;
  if (form && form.getAttribute && !form.getAttribute("action")) e.preventDefault();
}, true);


// Enter sends, Shift+Enter is a new line — in every <textarea> inside a
// form (like the app's own message boxes). Bubble phase on document, so a
// slide's own onKeyDown that calls preventDefault() wins. Opt-out:
// data-enter="newline" on the textarea or the form (plain Enter = new line).
// IME composition (Enter confirms a candidate) is left alone.
window.__canvasEnterSends = function (e) {
  if (!e || e.key !== "Enter" || e.shiftKey || e.altKey || e.defaultPrevented) return false;
  if (e.isComposing || e.keyCode === 229) return false;
  var t = e.target;
  if (!t || t.tagName !== "TEXTAREA" || !t.form) return false;
  if (t.closest && t.closest('[data-enter="newline"]')) return false;
  return true;
};
document.addEventListener("keydown", function (e) {
  if (!window.__canvasEnterSends(e)) return;
  e.preventDefault();
  var form = e.target.form;
  if (typeof form.requestSubmit === "function") form.requestSubmit();
  else form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
});

// App shortcuts: Ctrl/⌘+B (Sessions panel) and Ctrl/⌘+Alt+B (Activity
// panel). Keys typed in this iframe never reach the app window, so they are
// passed up as canvas.shortcut; the app replays them on its own window.
// A box page posts to the main canvas, which relays it (see the box relay).
// `code`: on macOS ⌥B types "∫", so `key` is not "b".
window.__canvasAppShortcut = function (e) {
  if (!e || !(e.ctrlKey || e.metaKey) || e.shiftKey) return null;
  var isB = e.code ? e.code === "KeyB" : String(e.key || "").toLowerCase() === "b";
  if (!isB) return null;
  return { type: "canvas.shortcut", key: "b", code: "KeyB", ctrlKey: !!e.ctrlKey, metaKey: !!e.metaKey, altKey: !!e.altKey };
};
window.addEventListener("keydown", function (e) {
  var msg = window.__canvasAppShortcut(e);
  if (!msg || !window.parent || window.parent === window) return;
  e.preventDefault();
  try { window.parent.postMessage(msg, "*"); } catch (err) {}
}, true);

// --- text-box history (one list per session) --------------------------------
//
// Terminal-like ↑/↓ in the canvas's text fields (textarea, input with no
// type / text / search): the logic is public/canvas/input-history.js
// (window.WebAgentInputHistory, loaded before this file). The list is the
// session's, shared with the welcome box, box canvases and the Activity
// composers: GET /api/sessions/<id>/history on load and when a field
// gains focus (so another box's sends show up without a reload); a send
// records its typed text fields (POST, see window.submit).
// Chrome's own form autofill (a drop-down shared by every session) is
// turned off on those fields, unless the slide set autocomplete itself.
var HISTORY_INPUT_TYPES = { "": 1, text: 1, search: 1 };
var HISTORY_REFETCH_MS = 500;
var historyLib = window.WebAgentInputHistory || null;
var historyEntries = [];
var historyNav = typeof WeakMap === "function" ? new WeakMap() : null;
var historyFetchedAt = 0;

/** A field with history: <textarea>, or <input> with no type / text / search. */
function isHistoryField(el) {
  if (!el || el.nodeType !== 1) return false;
  var tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag !== "INPUT") return false;
  var type = String((el.getAttribute && el.getAttribute("type")) || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(HISTORY_INPUT_TYPES, type);
}

/** autocomplete="off" on the history fields in `root` (the author's own value wins). */
function autocompleteOff(root) {
  if (!root || root.nodeType !== 1) return;
  var list = [root];
  if (root.querySelectorAll) {
    var inner = root.querySelectorAll("textarea, input");
    for (var i = 0; i < inner.length; i++) list.push(inner[i]);
  }
  for (var j = 0; j < list.length; j++) {
    var el = list[j];
    if (isHistoryField(el) && el.hasAttribute && !el.hasAttribute("autocomplete")) el.setAttribute("autocomplete", "off");
  }
}
window.__canvasAutocompleteOff = autocompleteOff;

function historyUrl() {
  var sid = canvasSessionId();
  return sid ? "/api/sessions/" + encodeURIComponent(sid) + "/history" : "";
}

function takeHistory(j) {
  if (historyLib && j && Array.isArray(j.entries)) historyEntries = historyLib.normalizeList(j);
}

/** Re-reads the session's list (at most every HISTORY_REFETCH_MS). */
function refreshHistory(force) {
  if (!historyLib || typeof fetch !== "function") return;
  var now = Date.now();
  if (!force && now - historyFetchedAt < HISTORY_REFETCH_MS) return;
  var url = historyUrl();
  if (!url) return;
  historyFetchedAt = now;
  fetch(url, { cache: "no-store" })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(takeHistory)
    .catch(function () {});
}
window.__canvasRefreshHistory = refreshHistory;

/** A send's typed history fields → the session's list (here at once, then saved). */
function recordSentHistory(items) {
  if (!historyLib || !items || !items.length) return;
  var texts = [];
  for (var i = 0; i < items.length; i++) {
    if (isHistoryField(items[i].el) && typeof items[i].text === "string") texts.push(items[i].text);
  }
  var next = historyLib.addEntries(historyEntries, texts);
  if (next === historyEntries) return;
  historyEntries = next;
  var url = historyUrl();
  if (!url || typeof fetch !== "function") return;
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ texts: texts }) })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(takeHistory)
    .catch(function () {});
}
window.__canvasHistory = function () { return historyEntries.slice(); };

/**
 * ↑ / ↓ in a history field (see input-history.js navigate). Bubble phase
 * on document like the Enter handler, so a slide's own preventDefault
 * wins; never with a modifier, during IME composition, or while the page
 * is locked (pending: its fields are read-only).
 */
window.__canvasHistoryKey = function (e) {
  if (!historyLib || !e || e.defaultPrevented || !historyLib.isNavigationKey(e)) return false;
  if (pendingState) return false;
  var t = e.target;
  if (!isHistoryField(t) || t.readOnly || t.disabled) return false;
  var r = historyLib.navigate(
    (historyNav && historyNav.get(t)) || historyLib.initialState(),
    historyEntries,
    e.key === "ArrowUp" ? "up" : "down",
    {
      value: t.value == null ? "" : String(t.value),
      selectionStart: t.selectionStart,
      selectionEnd: t.selectionEnd,
      multiline: String(t.tagName).toUpperCase() === "TEXTAREA"
    }
  );
  if (historyNav) historyNav.set(t, r.state);
  if (!r.handled) return false;
  e.preventDefault();
  if (String(t.value) !== r.value) setFieldValue(t, r.value);
  try { t.setSelectionRange(r.value.length, r.value.length); } catch (err) {}
  return true;
};
document.addEventListener("keydown", window.__canvasHistoryKey);

document.addEventListener("focusin", function (e) {
  if (!isHistoryField(e.target)) return;
  autocompleteOff(e.target);
  refreshHistory(false);
}, true);
window.addEventListener("focus", function () { refreshHistory(false); });
if (typeof MutationObserver !== "undefined") {
  new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var added = records[i].addedNodes || [];
      for (var j = 0; j < added.length; j++) autocompleteOff(added[j]);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
}
window.addEventListener("DOMContentLoaded", function () {
  autocompleteOff(document.body);
  refreshHistory(true);
});

/** This canvas's session id: window / parent __sessionId, else the page URL. */
function canvasSessionId() {
  var sid = window.__sessionId || "";
  if (!sid) {
    try {
      if (window.parent && window.parent.__sessionId) sid = window.parent.__sessionId;
    } catch(e0) {}
  }
  if (!sid) {
    try {
      var pathStr = window.parent ? window.parent.location.pathname : window.location.pathname;
      var parts = pathStr.split("/");
      var sIdx = parts.indexOf("session");
      if (sIdx !== -1 && parts[sIdx + 1]) sid = parts[sIdx + 1];
    } catch(e) {}
  }
  if (!sid) {
    try {
      var searchParams = new URLSearchParams(window.parent ? window.parent.location.search : window.location.search);
      sid = searchParams.get("sessionId") || "";
    } catch(e) {}
  }
  if (!sid) {
    try {
      var searchParams2 = new URLSearchParams(window.location.search);
      sid = searchParams2.get("sessionId") || "";
    } catch(e) {}
  }
  return sid;
}


// Sent text bubbles: the text boxes the user TYPED in (input event) and
// sent are reported with the submit (text + rect in this page's viewport);
// the HOST draws each one floating above its box for 5 s — outside this
// iframe, which the agent's next save reloads.
var typedFields = typeof WeakSet === "function" ? new WeakSet() : null;
var SENT_TEXT_TYPES = { "": 1, text: 1, search: 1, email: 1, url: 1, number: 1 };
var SENT_MAX = 10;
var SENT_TEXT_MAX = 2000;
function isSentTextField(el) {
  if (!el || el.nodeType !== 1) return false;
  var tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag !== "INPUT") return false;
  var type = String((el.getAttribute && el.getAttribute("type")) || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(SENT_TEXT_TYPES, type);
}
document.addEventListener("input", function (e) {
  if (typedFields && isSentTextField(e.target)) typedFields.add(e.target);
}, true);

/** [{ text, key, rect }] for the typed, non-empty text fields among `fields` that `accept` takes. */
function sentTexts(fields, accept) {
  var out = [];
  var els = [];
  if (sentElsOf) sentElsOf.set(out, els);
  if (!typedFields || !fields) return out;
  for (var i = 0; i < fields.length && out.length < SENT_MAX; i++) {
    var el = fields[i];
    if (!isSentTextField(el) || !typedFields.has(el) || el.isConnected === false) continue;
    var text = el.value == null ? "" : String(el.value);
    if (!text.trim() || (accept && !accept(el, text))) continue;
    var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!r || !(r.width > 0) || !(r.height > 0)) continue;
    var key = el.name || el.id || "@" + Math.round(r.left) + "," + Math.round(r.top);
    out.push({
      text: text.slice(0, SENT_TEXT_MAX),
      // Same box across reloads (stacking): its name, else id, else position.
      key: key,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    });
    els.push({ el: el, key: key, text: text });
  }
  return out;
}

// The boxes just sent are followed for the bubble's 5 s: when this page
// resizes (the Activity panel opens, a centred box shifts) their new rects
// go to the host as canvas.sent_move so the bubbles stay above them.
var sentElsOf = typeof WeakMap === "function" ? new WeakMap() : null;
var SENT_FOLLOW_MS = 5000;
var followed = null; // { items: [{ el, key }], until }
var followRaf = 0;
function followSent(sent) {
  var items = sentElsOf && sent ? sentElsOf.get(sent) : null;
  if (!items || !items.length) return;
  followed = { items: items, until: Date.now() + SENT_FOLLOW_MS };
}
function reportSentMove() {
  followRaf = 0;
  if (!followed) return;
  if (Date.now() > followed.until) { followed = null; return; }
  var moves = [];
  for (var i = 0; i < followed.items.length; i++) {
    var it = followed.items[i];
    if (!it.el || it.el.isConnected === false || !it.el.getBoundingClientRect) continue;
    var r = it.el.getBoundingClientRect();
    if (!(r.width > 0) || !(r.height > 0)) continue;
    moves.push({ text: "", key: it.key, rect: { left: r.left, top: r.top, width: r.width, height: r.height } });
  }
  if (!moves.length) return;
  try {
    if (window.parent && window.parent !== window) window.parent.postMessage({ type: "canvas.sent_move", sent: moves }, "*");
  } catch (err) {}
}
window.addEventListener("resize", function () {
  if (!followed || followRaf) return;
  followRaf = (window.requestAnimationFrame || setTimeout)(reportSentMove);
});
window.__canvasReportSentMove = reportSentMove;

/** The fields of a form (submitForm) that were typed in and are sent (named). */
function sentTextsOfForm(formEl) {
  var fields = formEl.elements || (formEl.querySelectorAll ? formEl.querySelectorAll("input, textarea") : null);
  return sentTexts(fields, function (el) { return !!el.name; });
}

/** submit(data): the page's typed fields whose text is one of the sent values. */
function sentTextsOfPayload(payload) {
  var values = {};
  (function walk(v, depth) {
    if (typeof v === "string") { values[v] = 1; return; }
    if (!v || typeof v !== "object" || depth > 3) return;
    for (var k in v) if (Object.prototype.hasOwnProperty.call(v, k)) walk(v[k], depth + 1);
  })(payload, 0);
  var fields = document.querySelectorAll ? document.querySelectorAll("input, textarea") : null;
  // Trimmed too: a box that trims its text before sending (the welcome box).
  return sentTexts(fields, function (_el, text) { return values[text] === 1 || values[text.trim()] === 1; });
}
window.__canvasSentTexts = sentTextsOfPayload;

/** Rects reported by a nested frame → this page's viewport (frame rect + its border). */
window.__canvasOffsetSent = function (sent, frameRect, border) {
  var dx = (frameRect ? Number(frameRect.left) || 0 : 0) + (border ? Number(border.left) || 0 : 0);
  var dy = (frameRect ? Number(frameRect.top) || 0 : 0) + (border ? Number(border.top) || 0 : 0);
  var out = [];
  for (var i = 0; i < sent.length && out.length < SENT_MAX; i++) {
    var s = sent[i];
    if (!s || typeof s.text !== "string" || !s.rect) continue;
    out.push({
      text: s.text.slice(0, SENT_TEXT_MAX),
      key: String(s.key || ""),
      rect: { left: Number(s.rect.left) + dx, top: Number(s.rect.top) + dy, width: Number(s.rect.width), height: Number(s.rect.height) },
    });
  }
  return out;
};

/**
 * submit(action[, opts | event]) or submit({ action, pending?, ...data }).
 * opts = { pending: "what happens next" } (shown under the button).
 * The 2nd argument is an event when it has preventDefault (legacy form).
 */
window.submit = function(actionOrData, eventOrOpts) {
  var event = eventOrOpts && typeof eventOrOpts.preventDefault === "function" ? eventOrOpts : null;
  var opts = !event && eventOrOpts && typeof eventOrOpts === "object" ? eventOrOpts : {};
  if (event) event.preventDefault();
  if (pendingState) { showBusyHint(); return; } // locked: one submit per turn
  var payload;
  if (typeof actionOrData === 'object' && actionOrData !== null) {
    payload = Object.assign({}, actionOrData);
  } else {
    payload = { action: actionOrData };
  }
  var pending = opts.pending !== undefined ? opts.pending : payload.pending;
  var anchor = opts.anchor || submitAnchor(event);
  delete payload.pending;
  var btn = (event && event.target && event.target.closest ? event.target.closest("button, [data-action], [data-action-type]") : null) || window.__lastClickedBtnEl;
  if (btn && typeof btn.getAttribute !== "function") btn = null;
  var btnLabel = (btn && controlLabel(btn)) || window.__lastClickedButtonText || payload.label || payload.action || "Agent Action";
  btnLabel = String(btnLabel).trim().replace(/\s+/g, " ").slice(0, 120);

  if (!payload.actionType) {
    payload.actionType = "agentAction";
  }
  if (!payload.label && btnLabel) {
    payload.label = btnLabel;
  }

  var sid = canvasSessionId();

  var fullPayload = Object.assign({}, payload);
  if (sid) {
    fullPayload.sessionId = sid;
  }

  // Hand off to the parent page via postMessage — the parent bridge POSTs
  // /api/canvas/submit (same-origin fetch). The iframe itself never
  // fetches, so a submit fires exactly once. Nothing is shown here: the
  // slide shows the pending text under the clicked control and is locked
  // until the agent saves or the turn ends (canvas.pending_clear).
  var sent = Array.isArray(opts.sent) ? opts.sent : sentTextsOfPayload(payload);
  window.__canvasShowPending(anchor, pending);
  try {
    if (window.parent && window.parent !== window) {
      var msg = { type: "canvas.submit", payload: fullPayload, pending: pendingText(pending) };
      if (sent.length) msg.sent = sent;
      window.parent.postMessage(msg, "*");
      if (sent.length) {
        recordSentHistory(sentElsOf ? sentElsOf.get(sent) : null);
        followSent(sent);
        emptySentFields(sentElsOf ? sentElsOf.get(sent) : null);
      }
    }
  } catch (errPost) {}
};
/** A small red toast at the bottom of the slide (upload errors); replaces the previous one. */
function showCanvasError(text) {
  var old = document.getElementById("canvas-error-toast");
  if (old && old.parentNode) old.parentNode.removeChild(old);
  var el = document.createElement("div");
  el.setAttribute("id", "canvas-error-toast");
  el.setAttribute("role", "alert");
  el.setAttribute("style", "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483001;max-width:min(560px,calc(100vw - 32px));" +
    "padding:8px 14px;border-radius:8px;background:#b91c1c;color:#fff;font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.35);cursor:pointer");
  el.textContent = String(text || "Upload failed");
  el.addEventListener && el.addEventListener("click", function () { if (el.parentNode) el.parentNode.removeChild(el); });
  (document.body || document.documentElement).appendChild(el);
  setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 8000);
}
window.__canvasShowError = showCanvasError;

/** A FormData value that is a chosen file (empty file inputs give a nameless 0-byte File). */
function isFileValue(v) { return !!v && typeof v === "object" && typeof v.size === "number"; }
function isEmptyFile(v) { return isFileValue(v) && !v.size && !v.name; }

/**
 * submitForm(form, action[, { pending }]); also reads data-pending on the form or its submit button.
 * A name repeated (checkbox group, multi-select) → array; once → string.
 * Files (<input type=file>, <Attach />) are uploaded first (page already
 * locked with the pending text); the action then carries the saved absolute
 * paths in place of each file field, plus form_data.attachments = all paths.
 * An upload error unlocks the page, shows a red toast and sends nothing.
 */
function submitForm(formEl, actionName, opts) {
  if (!formEl) return;
  if (pendingState) { showBusyHint(); return; } // locked: one submit per turn
  var formData = new FormData(formEl);
  var dataObj = {};
  var counts = {};
  var files = []; // [{ key, file }]
  formData.forEach(function(val, key) {
    if (isFileValue(val)) {
      if (isEmptyFile(val)) return;
      files.push({ key: key, file: val });
      return;
    }
    counts[key] = (counts[key] || 0) + 1;
    if (counts[key] === 1) dataObj[key] = val;
    else if (counts[key] === 2) dataObj[key] = [dataObj[key], val];
    else dataObj[key].push(val);
  });
  var submitBtn = formEl.querySelector('button[type="submit"], input[type="submit"]');
  var label = (submitBtn && (controlLabel(submitBtn) || submitBtn.value)) || actionName || "Submit Form";
  var pending = opts && typeof opts === "object" && opts.pending !== undefined ? opts.pending
    : (formEl.getAttribute && formEl.getAttribute("data-pending")) || (submitBtn && submitBtn.getAttribute("data-pending")) || undefined;
  var anchor = submitBtn || formEl;
  // Read now: after an upload the slide may already have cleared its fields.
  var sent = sentTextsOfForm(formEl);
  function send() {
    window.submit(
      { action: actionName || "submit_form", actionType: "agentAction", label: String(label).trim(), form_data: dataObj },
      { pending: pending, anchor: anchor, sent: sent }
    );
  }
  if (files.length === 0) return send();

  // Lock now (spinner + text) while the files upload, then hand over to submit().
  window.__canvasShowPending(anchor, pending);
  var sid = canvasSessionId();
  var fd = new FormData();
  files.forEach(function (f) { fd.append(f.key, f.file, f.file.name); });
  var fail = function (msg) {
    window.__canvasClearPending();
    showCanvasError("Upload failed: " + msg);
  };
  if (!sid) return fail("no session id");
  fetch("/api/sessions/" + encodeURIComponent(sid) + "/uploads", { method: "POST", body: fd })
    .then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error((j && j.error) || ("HTTP " + r.status));
        var saved = j && j.files;
        if (!saved || saved.length !== files.length) throw new Error("unexpected response");
        return saved;
      });
    })
    .then(function (saved) {
      var byKey = {};
      var all = [];
      files.forEach(function (f, i) {
        var p = saved[i].path;
        all.push(p);
        (byKey[f.key] = byKey[f.key] || []).push(p);
      });
      Object.keys(byKey).forEach(function (k) {
        var multi = byKey[k].length > 1 || isMultipleFileInput(formEl, k);
        dataObj[k] = multi ? byKey[k] : byKey[k][0];
      });
      dataObj.attachments = all;
      window.__canvasClearPending();
      send();
      // <Attach /> clears its chips once its files are sent.
      try { formEl.dispatchEvent(new CustomEvent("canvas:files-sent")); } catch (e) {}
    })
    .catch(function (err) { fail(err && err.message ? err.message : String(err)); });
}

/** The form's file input `name` has `multiple` (its paths stay an array even for one file). */
function isMultipleFileInput(formEl, name) {
  try {
    var inputs = formEl.querySelectorAll ? formEl.querySelectorAll('input[type="file"]') : [];
    for (var i = 0; i < inputs.length; i++) {
      if (inputs[i].name === name && inputs[i].multiple) return true;
    }
  } catch (e) {}
  return false;
}
window.agentAction = window.submit;
window.submitAction = window.submit;
document.submit = window.submit;
document.submitAction = window.submit;
window.submitForm = submitForm;
document.submitForm = submitForm;
window.clientGoTo = function(screenId) {
  window.parent.postMessage({ type: "canvas.goto", screenId: screenId }, "*");
};
document.addEventListener("click", function(e) {
  var gotoTarget = e.target.closest("[data-goto]");
  if (gotoTarget) {
    e.preventDefault();
    window.clientGoTo(gotoTarget.getAttribute("data-goto"));
    return;
  }
  var target = e.target.closest("[data-action], [action]:not(form), [data-submit]");
  if (target && !target.closest("form")) {
    e.preventDefault();
    var act = target.getAttribute("data-action") || target.getAttribute("action") || target.getAttribute("data-submit");
    e.preventDefault();
    window.submit(act, { pending: target.getAttribute("data-pending") || undefined, anchor: target });
  }
});

function registerScreen() {
  var root = document.getElementById("slide-root");
  if (root) {
    var sId = root.getAttribute("data-screen-id") || (root.id === "slide-root" ? "main" : root.id);
    window.parent.postMessage({ type: "canvas.register_screen", screenId: sId, html: root.outerHTML }, "*");
  }
}

// --- canvas state (state.json) ----------------------------------------------
//
// window.canvas.state / setState / subscribe + the useCanvasState hook.
// The page starts with the saved state (window.__canvasInitialState, from
// state.json). setState applies a patch here at once (re-renders, no reload)
// and posts it to the parent ({type:"canvas.state_patch", patch}); the
// parent bridge POSTs /api/canvas/state, which saves state.json WITHOUT
// reloading the page. A key set to null/undefined is removed.
(function () {
  var data = {};
  var init = window.__canvasInitialState;
  if (init && typeof init === "object" && !Array.isArray(init)) data = Object.assign({}, init);
  var listeners = [];
  var pending = null;
  var HOST_KEY = "tasks";

  function notify() {
    listeners.slice().forEach(function (fn) {
      try { fn(data); } catch (err) { console.error(err); }
    });
    try { window.dispatchEvent(new CustomEvent("canvasstate", { detail: data })); } catch (e) {}
  }

  function subscribe(fn) {
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  function flush() {
    if (!pending) return;
    var patch = pending;
    pending = null;
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: "canvas.state_patch", patch: patch }, "*");
      }
    } catch (e) {}
  }

  function setState(patchOrFn) {
    var patch = typeof patchOrFn === "function" ? patchOrFn(data) : patchOrFn;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new TypeError("canvas.setState expects an object, e.g. canvas.setState({ count: 3 })");
    }
    if (Object.prototype.hasOwnProperty.call(patch, HOST_KEY)) {
      // "tasks" is the agent's task list, written by the host only.
      console.warn('canvas.setState: "tasks" is read-only (the agent\'s task list, kept by the host); ignored.');
      patch = Object.assign({}, patch);
      delete patch[HOST_KEY];
      if (Object.keys(patch).length === 0) return data;
    }
    var json;
    try {
      json = JSON.parse(JSON.stringify(patch));
    } catch (err) {
      throw new TypeError("canvas.setState: values must be JSON (" + (err && err.message ? err.message : err) + ")");
    }
    var next = Object.assign({}, data);
    var wire = {};
    Object.keys(patch).forEach(function (key) {
      var v = json[key];
      if (v === undefined || v === null) {
        delete next[key];
        wire[key] = null;
      } else {
        next[key] = v;
        wire[key] = v;
      }
    });
    data = next;
    // One post per tick: several setState calls in a row travel together.
    if (!pending) {
      pending = {};
      Promise.resolve().then(flush);
    }
    Object.assign(pending, wire);
    notify();
    return data;
  }

  window.canvas = window.canvas || {};
  Object.defineProperty(window.canvas, "state", { get: function () { return data; }, configurable: true });
  window.canvas.getState = function (key) { return key === undefined ? data : data[key]; };
  window.canvas.setState = setState;
  window.canvas.subscribe = subscribe;

  /** const [value, setValue] = useCanvasState("key", initial) — saved in state.json. */
  window.useCanvasState = function (key, initial) {
    var React = window.React;
    var value = React.useSyncExternalStore(subscribe, function () { return data[key]; });
    var setValue = React.useCallback(function (v) {
      var current = data[key] === undefined ? initial : data[key];
      var patch = {};
      patch[key] = typeof v === "function" ? v(current) : v;
      setState(patch);
    }, [key]);
    return [value === undefined ? initial : value, setValue];
  };

  // Host writes (the agent's task list): {type:"canvas.host_state", patch[, box]}
  // from the parent. Applied here like setState, but never posted back.
  // On the main canvas a message for a box is relayed to that box's frame.
  function applyHostPatch(patch) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) return;
    var next = Object.assign({}, data);
    Object.keys(patch).forEach(function (key) {
      var v = patch[key];
      if (v === undefined || v === null) delete next[key];
      else next[key] = v;
    });
    data = next;
    notify();
  }

  window.addEventListener("message", function (e) {
    if (e.source && e.source !== window.parent) return;
    if (!e.data || e.data.type !== "canvas.host_state") return;
    if (e.data.box && !window.__canvasBox) {
      var frames = document.querySelectorAll("iframe[data-box-frame]");
      for (var i = 0; i < frames.length; i++) {
        if (frames[i].getAttribute("data-box-frame") === e.data.box && frames[i].contentWindow) {
          try { frames[i].contentWindow.postMessage({ type: "canvas.host_state", patch: e.data.patch }, "*"); } catch (err) {}
        }
      }
      return;
    }
    applyHostPatch(e.data.patch);
  });

  var EMPTY_TASKS = [];
  function tasksOf(d) {
    return Array.isArray(d.tasks) ? d.tasks : EMPTY_TASKS;
  }
  /** const tasks = useTasks() — the agent's task list (read-only, kept live by the host). */
  window.useTasks = function () {
    return window.React.useSyncExternalStore(subscribe, function () { return tasksOf(data); });
  };
})();

// Ready handshake (D12): registered before the portal-box hello below, so
// the parent opens its channel first. A box iframe tells ITS parent (the
// main runtime) instead, so run_js can wait for the box's newest page.
window.addEventListener("DOMContentLoaded", function() {
  try {
    if (window.__canvasBox) window.parent.postMessage({ type: "canvas.box_ready", box: window.__canvasBox }, "*");
    else window.parent.postMessage({ type: "canvas.ready", sessionId: window.__sessionId }, "*");
  } catch (e) {}
  registerScreen();
});

// --- tsx: one React root ----------------------------------------------------

var TSX_ERROR_STYLE = "margin: 16px; padding: 16px; white-space: pre-wrap; font: 13px/1.6 var(--font-mono-stack, monospace); color: var(--destructive); background: color-mix(in oklch, var(--destructive) 10%, transparent); border: 1px solid color-mix(in oklch, var(--destructive) 40%, transparent); border-radius: var(--radius, 8px);";

function escapeHtmlStr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showTsxMessage(html) {
  var el = document.getElementById("root");
  if (!el) return;
  if (window.__canvasReactRoot) {
    try { window.__canvasReactRoot.unmount(); } catch (e) {}
    window.__canvasReactRoot = null;
  }
  el.innerHTML = html;
}

function showTsxError(err) {
  showTsxMessage('<div style="' + TSX_ERROR_STYLE + '"><b>main.tsx runtime error</b>\n' + escapeHtmlStr(err && err.message ? err.message : err) + '</div>');
}

/** `require` of server-compiled canvas modules (src/agent/canvas-compiler.ts). */
function canvasRequire(name) {
  if (name === "react") return window.React;
  if (name === "react-dom" || name === "react-dom/client") return window.ReactDOM;
  return window.UIKit; // "ui", "@/components/ui", "lucide-react", "recharts"
}

/**
 * Runs window.__canvasModule (the server-compiled main.tsx) and renders its
 * default export (else App) into the iframe's ONE React root.
 */
window.__canvasMountTsx = function() {
  var el = document.getElementById("root");
  if (!el || typeof window.__canvasModule !== "function") return;
  var mod = { exports: {} };
  try {
    window.__canvasModule(mod, mod.exports, canvasRequire);
  } catch (err) {
    showTsxError(err);
    return;
  }
  var Target = mod.exports.default || mod.exports.__canvasApp;
  if (typeof Target !== "function" && !(Target && typeof Target === "object" && Target.$$typeof)) {
    showTsxError("main.tsx has no component to render: export default function App() { … }");
    return;
  }
  try {
    if (!window.__canvasReactRoot) {
      window.__canvasReactRoot = window.ReactDOM.createRoot(el, {
        onUncaughtError: function (error) { setTimeout(function () { showTsxError(error); }, 0); }
      });
    }
    window.__canvasReactRoot.render(window.React.createElement(Target));
  } catch (err2) {
    showTsxError(err2);
  }
};

// --- run_js (canvas tool) ---------------------------------------------------

var RUN_JS_RESULT_CAP = 10240; // ~10 KB of JSON
var RUN_JS_LOG_CAP = 10240;    // ~10 KB of console output

/** console output of the runs in flight (each run gets its own list). */
var runJsCaptures = [];
(function () {
  var levels = ["log", "info", "warn", "error", "debug"];
  levels.forEach(function (level) {
    var original = console[level];
    if (typeof original !== "function") return;
    console[level] = function () {
      if (runJsCaptures.length) {
        var parts = [];
        for (var i = 0; i < arguments.length; i++) parts.push(formatLogArg(arguments[i]));
        var line = (level === "log" ? "" : "[" + level + "] ") + parts.join(" ");
        runJsCaptures.forEach(function (cap) { pushLog(cap, line); });
      }
      return original.apply(console, arguments);
    };
  });
})();

function pushLog(cap, line) {
  if (cap.size >= RUN_JS_LOG_CAP) {
    if (!cap.truncated) { cap.truncated = true; cap.lines.push("… [console output truncated]"); }
    return;
  }
  var room = RUN_JS_LOG_CAP - cap.size;
  if (line.length > room) line = line.slice(0, room) + "…";
  cap.size += line.length;
  cap.lines.push(line);
}

function formatLogArg(v) {
  if (typeof v === "string") return v;
  var json = toJsonText(v);
  return json === undefined ? String(v) : json;
}

/**
 * JSON text of a run_js value: DOM elements → outerHTML, other nodes →
 * textContent, NodeList/HTMLCollection/Set → arrays, Map → object, Error →
 * {name,message,stack}, functions → "[Function name]", cycles →
 * "[Circular]". undefined → undefined (caller maps it to null).
 */
function toJsonText(value) {
  var seen = typeof WeakSet !== "undefined" ? new WeakSet() : null;
  function convert(v) {
    if (v === undefined) return undefined;
    if (typeof v === "function") return "[Function " + (v.name || "anonymous") + "]";
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "symbol") return v.toString();
    if (!v || typeof v !== "object") return v;
    if (typeof Node !== "undefined" && v instanceof Node) {
      return v.nodeType === 1 ? v.outerHTML : v.textContent;
    }
    if ((typeof NodeList !== "undefined" && v instanceof NodeList) ||
        (typeof HTMLCollection !== "undefined" && v instanceof HTMLCollection)) {
      return Array.prototype.slice.call(v);
    }
    if (v === window) return "[Window]";
    if (seen) {
      if (seen.has(v)) return "[Circular]";
      seen.add(v);
    }
    if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
    if (typeof Map !== "undefined" && v instanceof Map) {
      var obj = {};
      v.forEach(function (val, key) { obj[String(key)] = val; });
      return obj;
    }
    if (typeof Set !== "undefined" && v instanceof Set) return Array.from(v);
    return v;
  }
  return JSON.stringify(value, function (key, v) {
    // `this[key]` is the raw value (before toJSON), so Dates still serialize.
    return convert(v);
  });
}

/** {ok:true, result} with the ~10 KB cap applied (over the cap → truncated JSON text). */
function packResult(value) {
  var json;
  try {
    json = toJsonText(value);
  } catch (err) {
    return { result: "[unserializable: " + (err && err.message ? err.message : String(err)) + "] " + String(value) };
  }
  if (json === undefined) return { result: null };
  if (json.length > RUN_JS_RESULT_CAP) {
    return { result: json.slice(0, RUN_JS_RESULT_CAP) + "… [truncated: " + json.length + " chars of JSON]" };
  }
  return { result: JSON.parse(json) };
}

function errorText(err) {
  if (err && typeof err === "object" && typeof err.message === "string") {
    var head = (err.name ? err.name + ": " : "") + err.message;
    var stack = typeof err.stack === "string" ? err.stack : "";
    if (!stack) return head;
    return stack.indexOf(err.message) >= 0 ? stack : head + "\n" + stack;
  }
  return String(err);
}

var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/** Runs `code` (async function body) in THIS page → {ok, result, logs, error}. */
window.__canvasRunJs = async function (code) {
  var cap = { lines: [], size: 0, truncated: false };
  runJsCaptures.push(cap);
  try {
    var fn;
    try {
      fn = new AsyncFunction(String(code));
    } catch (syntaxErr) {
      return { ok: false, result: null, logs: cap.lines, error: errorText(syntaxErr) };
    }
    var value = await fn.call(window);
    var packed = packResult(value);
    return { ok: true, result: packed.result, logs: cap.lines };
  } catch (err) {
    return { ok: false, result: null, logs: cap.lines, error: errorText(err) };
  } finally {
    var i = runJsCaptures.indexOf(cap);
    if (i >= 0) runJsCaptures.splice(i, 1);
  }
};

function replyRunJs(id, result) {
  try { window.parent.postMessage({ type: "canvas.run_js_result", id: id, result: result }, "*"); } catch (e) {}
}

window.addEventListener("message", function(e) {
  var data = e.data;
  if (!data || typeof data !== "object") return;
  // Only the parent page drives this runtime (box iframes post to us too).
  if (e.source !== window.parent) return;
  if (data.type === "run_js" && data.id) {
    // A box target is relayed by the portal host below (main canvas only).
    if (data.box && !window.__canvasBox) {
      if (window.__canvasRunJsInBox) window.__canvasRunJsInBox(data);
      else replyRunJs(data.id, { ok: false, result: null, logs: [], error: "box host unavailable" });
      return;
    }
    window.__canvasRunJs(data.code).then(function (result) { replyRunJs(data.id, result); });
    return;
  }
  if (data.type === "restore_screen" && typeof data.html === "string" && data.html) {
    // canvas.goto → the parent replays a cached screen's #slide-root.
    var root = document.getElementById("slide-root");
    if (!root) return;
    root.outerHTML = data.html;
  }
});
/*
 * Portal boxes — MAIN canvas only.
 *
 * The main agent authors `<div data-canvas-box="NAME">fallback</div>`.
 * The parent page pushes `box.state {boxes}`; for every live box with a
 * saved canvas (revision > 0) this mounts ONE nested iframe
 * (/api/canvas/frame/<sid>/<NAME>?r=<rev>) over the box and hides the
 * fallback children. Ended boxes restore the fallback + a tiny ✖ badge
 * (the only system-authored pixel). Submits from a box iframe are relayed
 * up tagged `box: NAME`; box sizes are measured HERE (ResizeObserver) so a
 * hidden box reports `hidden: true` with its last-known size.
 */
(function () {
  if (window.__canvasBox) return; // inside a box: plain runtime only
  var states = {};
  var observed = typeof WeakSet !== "undefined" ? new WeakSet() : null;
  var lastReport = {};
  var scheduled = false;

  function frameUrl(name, rev) {
    return (window.__serverOrigin || "") + "/api/canvas/frame/" +
      encodeURIComponent(window.__sessionId || "") + "/" + encodeURIComponent(name) + "?r=" + rev;
  }

  function directFrame(el) {
    for (var i = 0; i < el.children.length; i++) {
      if (el.children[i].hasAttribute("data-box-frame")) return el.children[i];
    }
    return null;
  }

  function directBadge(el) {
    for (var i = 0; i < el.children.length; i++) {
      if (el.children[i].hasAttribute("data-box-badge")) return el.children[i];
    }
    return null;
  }

  function setFallbackHidden(el, hidden) {
    for (var i = 0; i < el.children.length; i++) {
      var c = el.children[i];
      if (c.hasAttribute("data-box-frame") || c.hasAttribute("data-box-badge")) continue;
      if (hidden) {
        if (!c.hasAttribute("data-box-fallback")) {
          c.setAttribute("data-box-fallback", c.style.visibility || "");
          c.style.visibility = "hidden";
        }
      } else if (c.hasAttribute("data-box-fallback")) {
        c.style.visibility = c.getAttribute("data-box-fallback");
        c.removeAttribute("data-box-fallback");
      }
    }
  }

  // Same trailing debounce as the main viewport, per box.
  var reportTimers = {};
  function reportSize(el, name) {
    clearTimeout(reportTimers[name]);
    reportTimers[name] = setTimeout(function () { sendSize(el, name); }, VIEWPORT_REPORT_MS);
  }

  function sendSize(el, name) {
    var st = states[name];
    if (!st || st.ended) return;
    var rect = el.getBoundingClientRect();
    var hidden = el.offsetParent === null || rect.width === 0 || rect.height === 0;
    var w = Math.round(rect.width), h = Math.round(rect.height);
    var key = w + "x" + h + (hidden ? "h" : "");
    if (lastReport[name] === key) return;
    lastReport[name] = key;
    try {
      window.parent.postMessage({
        type: "canvas.viewport", sessionId: window.__sessionId, box: name,
        width: hidden ? 0 : w, height: hidden ? 0 : h, hidden: hidden
      }, "*");
    } catch (e) {}
  }

  var resizeObserver = typeof ResizeObserver !== "undefined"
    ? new ResizeObserver(function (entries) {
        entries.forEach(function (entry) {
          var name = entry.target.getAttribute("data-canvas-box");
          if (name) reportSize(entry.target, name);
        });
      })
    : null;

  function syncBox(el) {
    var name = el.getAttribute("data-canvas-box");
    if (!name) return;
    var st = states[name];
    var frame = directFrame(el);
    var badge = directBadge(el);
    var live = !!st && !st.ended && st.revision > 0;

    if (live) {
      if (window.getComputedStyle(el).position === "static") el.style.position = "relative";
      el.setAttribute("data-box-live", "true");
      el.removeAttribute("data-box-ended");
      if (badge) badge.remove();
      if (!frame) {
        frame = document.createElement("iframe");
        frame.setAttribute("data-box-frame", name);
        frame.setAttribute("title", "box: " + name);
        frame.setAttribute("sandbox", "allow-scripts allow-forms allow-same-origin allow-modals allow-popups");
        frame.style.cssText = "position:absolute;inset:0;width:100%;height:100%;border:0;display:block;background:transparent;";
        el.appendChild(frame);
      }
      if (frame.getAttribute("data-rev") !== String(st.revision)) {
        frame.setAttribute("data-rev", String(st.revision));
        // Not ready until the NEW document says canvas.box_ready (run_js waits).
        frame.removeAttribute("data-ready-rev");
        frame.src = frameUrl(name, st.revision);
      }
      setFallbackHidden(el, true);
    } else {
      if (frame) frame.remove();
      setFallbackHidden(el, false);
      el.removeAttribute("data-box-live");
      if (st && st.ended) {
        el.setAttribute("data-box-ended", st.ended);
        if (window.getComputedStyle(el).position === "static") el.style.position = "relative";
        if (!badge) {
          badge = document.createElement("span");
          badge.setAttribute("data-box-badge", "ended");
          badge.setAttribute("title", "agent " + st.ended);
          badge.textContent = "✖";
          badge.style.cssText = "position:absolute;top:4px;right:6px;font-size:10px;line-height:1;color:#f87171;opacity:.85;pointer-events:none;z-index:5;";
          el.appendChild(badge);
        }
      } else {
        el.removeAttribute("data-box-ended");
        if (badge) badge.remove();
      }
    }

    if (resizeObserver && observed && !observed.has(el)) {
      observed.add(el);
      resizeObserver.observe(el);
    }
    if (st && !st.ended) reportSize(el, name);
  }

  function syncAll() {
    scheduled = false;
    var els = document.querySelectorAll("[data-canvas-box]");
    for (var i = 0; i < els.length; i++) syncBox(els[i]);
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    (window.requestAnimationFrame || setTimeout)(syncAll);
  }
  window.__syncCanvasBoxes = syncAll;

  function frameForSource(source) {
    var frames = document.querySelectorAll("iframe[data-box-frame]");
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].contentWindow === source) return frames[i];
    }
    return null;
  }

  function boxNameForSource(source) {
    var frame = frameForSource(source);
    return frame ? frame.getAttribute("data-box-frame") : null;
  }

  // A box submit still waiting for its agent (page opened mid-turn): the
  // box page is locked with its text as soon as it is ready.
  var boxPending = {};
  function sendBoxPending(frame, name) {
    if (boxPending[name] === undefined || !frame || !frame.contentWindow) return;
    try { frame.contentWindow.postMessage({ type: "canvas.pending_show", text: boxPending[name] }, "*"); } catch (err) {}
    delete boxPending[name];
  }
  window.__canvasPendingForBox = function (name, text) {
    boxPending[name] = text;
    var els = document.querySelectorAll("[data-canvas-box]");
    for (var i = 0; i < els.length; i++) {
      if (els[i].getAttribute("data-canvas-box") !== name) continue;
      var frame = directFrame(els[i]);
      if (frame && frame.getAttribute("data-ready-rev") === frame.getAttribute("data-rev")) sendBoxPending(frame, name);
    }
  };

  // run_js into a box: id → {timer}. Waits (polling) until the box's
  // nested iframe shows revision ≥ data.revision and said box_ready, then
  // posts the code to it; its reply is relayed up (message listener below).
  var boxRuns = {};
  var BOX_POLL_MS = 50;

  window.__canvasRunJsInBox = function (data) {
    var id = data.id;
    var deadline = Date.now() + Math.max(0, Number(data.timeoutMs) || 0);
    var minRev = Number(data.revision) || 0;
    var fail = function (msg) { replyRunJs(id, { ok: false, result: null, logs: [], error: msg }); };
    function findBox() {
      var els = document.querySelectorAll("[data-canvas-box]");
      for (var i = 0; i < els.length; i++) {
        if (els[i].getAttribute("data-canvas-box") === data.box) return els[i];
      }
      return null;
    }
    if (!findBox()) {
      fail('box "' + data.box + '" is not on the main canvas (no <div data-canvas-box="' + data.box + '">), so its page is not open');
      return;
    }
    (function attempt() {
      var el = findBox();
      var frame = el ? directFrame(el) : null;
      var readyRev = frame ? Number(frame.getAttribute("data-ready-rev")) : NaN;
      if (frame && frame.contentWindow && readyRev >= minRev) {
        boxRuns[id] = {
          timer: setTimeout(function () { delete boxRuns[id]; }, Math.max(0, deadline - Date.now()))
        };
        try {
          frame.contentWindow.postMessage({ type: "run_js", id: id, code: data.code }, "*");
        } catch (err) {
          clearTimeout(boxRuns[id].timer);
          delete boxRuns[id];
          fail("could not reach the box page: " + (err && err.message ? err.message : String(err)));
        }
        return;
      }
      if (Date.now() >= deadline) {
        fail('timed out waiting for box "' + data.box + '" to show its newest saved page');
        return;
      }
      setTimeout(attempt, BOX_POLL_MS);
    })();
  };

  window.addEventListener("message", function (e) {
    var data = e.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "box.state") {
      // Only the page bridge says which boxes are live — never a box
      // iframe or this page's own (agent-authored) code.
      if (e.source !== window.parent || !Array.isArray(data.boxes)) return;
      states = {};
      data.boxes.forEach(function (b) { if (b && b.box) states[b.box] = b; });
      schedule();
      return;
    }
    // Relay from a nested box iframe → page bridge, tagged with the box.
    var name = boxNameForSource(e.source);
    if (!name) return;
    if (data.type === "canvas.submit") {
      var relayed = { type: "canvas.submit", box: name, payload: data.payload, pending: data.pending };
      if (Array.isArray(data.sent)) {
        // Box-page rects → this page's viewport: add the box frame's offset.
        var boxFrame = frameForSource(e.source);
        var fr = boxFrame && boxFrame.getBoundingClientRect ? boxFrame.getBoundingClientRect() : null;
        relayed.sent = window.__canvasOffsetSent(data.sent, fr, boxFrame ? { left: boxFrame.clientLeft, top: boxFrame.clientTop } : null);
      }
      try { window.parent.postMessage(relayed, "*"); } catch (err) {}
      return;
    }
    if (data.type === "canvas.sent_move" && Array.isArray(data.sent)) {
      var moveFrame = frameForSource(e.source);
      var mfr = moveFrame && moveFrame.getBoundingClientRect ? moveFrame.getBoundingClientRect() : null;
      var moved = window.__canvasOffsetSent(data.sent, mfr, moveFrame ? { left: moveFrame.clientLeft, top: moveFrame.clientTop } : null);
      try { window.parent.postMessage({ type: "canvas.sent_move", box: name, sent: moved }, "*"); } catch (err) {}
      return;
    }
    if (data.type === "canvas.shortcut") {
      // Ctrl+B / Ctrl+Alt+B typed in a box: the app's shortcut, not the box's.
      try {
        window.parent.postMessage({ type: "canvas.shortcut", key: "b", code: "KeyB", ctrlKey: !!data.ctrlKey, metaKey: !!data.metaKey, altKey: !!data.altKey }, "*");
      } catch (err) {}
      return;
    }
    if (data.type === "canvas.state_patch") {
      try {
        window.parent.postMessage({ type: "canvas.state_patch", box: name, patch: data.patch }, "*");
      } catch (err) {}
      return;
    }
    if (data.type === "canvas.box_ready") {
      var readyFrame = frameForSource(e.source);
      if (readyFrame) {
        readyFrame.setAttribute("data-ready-rev", readyFrame.getAttribute("data-rev") || "0");
        sendBoxPending(readyFrame, name);
      }
      return;
    }
    if (data.type === "canvas.run_js_result" && data.id && boxRuns[data.id]) {
      var run = boxRuns[data.id];
      delete boxRuns[data.id];
      clearTimeout(run.timer);
      replyRunJs(data.id, data.result);
    }
    // Box viewport/screen messages are NOT relayed: the main runtime
    // measures boxes itself (and only the header can stop agents).
  });

  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  }
  function hello() {
    try { window.parent.postMessage({ type: "canvas.boxes_request" }, "*"); } catch (e) {}
    schedule();
  }
  if (document.readyState === "loading") window.addEventListener("DOMContentLoaded", hello);
  else hello();
})();

/*
 * Terminal boxes — MAIN canvas only.
 *
 * The main agent authors `<div data-canvas-shell="<task id>">fallback</div>`
 * for a shell it started with run_in_background, and designs everything
 * around it itself (frame, title, badge, Stop button). The runtime only
 * fills the INSIDE of that element with xterm.js (vendor/terminal.js +
 * terminal.css, loaded only when such a box exists): transparent
 * background, text in the element's own CSS `color`, font from the CSS
 * variables --shell-font / --shell-font-size, inside the element's padding.
 * While the shell runs it polls GET /api/canvas/shell/<sid>/<task id>?from=N.
 *
 * For the agent's own controls:
 *   useShell(taskId) → { status, exitCode?, description }   (React, live)
 *   canvas.shell(taskId) / canvas.onShell(fn) / canvas.stopShell(taskId)
 *   attributes on the element: data-shell-status, data-shell-exit
 * status: "loading" | "running" | "completed" | "failed" | "stopped" |
 * "ended" (known only from the file, after a server restart) | "missing"
 * (no such shell: asked MISSING_TRIES times, then no more) | "error" (the
 * server could not be reached or did not answer JSON; asked again).
 * stopShell posts canvas.shell_stop → the Activity panel's stop route.
 */
(function () {
  if (window.__canvasBox) return;
  var POLL_MS = 400;
  var RETRY_MS = 2000;
  /** 404s in a row before a terminal box stops asking for a shell that does not exist. */
  var MISSING_TRIES = 5;
  var views = typeof WeakMap !== "undefined" ? new WeakMap() : null;
  var scriptSrc = (document.currentScript && document.currentScript.src) || "";
  var versionMatch = /[?&]v=([^&#]+)/.exec(scriptSrc);
  var assetQuery = versionMatch ? "?v=" + versionMatch[1] : "";
  var assets = null;

  // --- shell info store (read by useShell / canvas.shell) ---
  var infos = {};
  var listeners = [];
  var LOADING = { status: "loading", description: "" };
  function setInfo(taskId, next) {
    var cur = infos[taskId];
    if (cur && cur.status === next.status && cur.exitCode === next.exitCode && cur.description === next.description) return;
    infos[taskId] = next;
    listeners.slice().forEach(function (fn) { try { fn(taskId, next); } catch (e) {} });
  }
  function subscribe(fn) {
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }
  function infoOf(taskId) { return infos[taskId] || LOADING; }
  function stopShell(taskId) {
    if (!taskId) return;
    try { window.parent.postMessage({ type: "canvas.shell_stop", taskId: String(taskId) }, "*"); } catch (e) {}
  }
  window.canvas = window.canvas || {};
  window.canvas.shell = infoOf;
  window.canvas.onShell = subscribe;
  window.canvas.stopShell = stopShell;
  /** const { status, exitCode, description } = useShell(taskId) — live info of a terminal box's shell. */
  window.useShell = function (taskId) {
    return window.React.useSyncExternalStore(
      function (cb) { return subscribe(function (id) { if (id === taskId) cb(); }); },
      function () { return infoOf(taskId); }
    );
  };
  if (!views) return;

  function assetUrl(name) {
    return (window.__serverOrigin || "") + "/canvas/vendor/" + name + assetQuery;
  }

  function loadAssets() {
    if (assets) return assets;
    assets = new Promise(function (resolve, reject) {
      if (window.CanvasTerminal) return resolve(window.CanvasTerminal);
      var link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = assetUrl("terminal.css");
      document.head.appendChild(link);
      var script = document.createElement("script");
      script.src = assetUrl("terminal.js");
      script.onload = function () {
        if (window.CanvasTerminal) resolve(window.CanvasTerminal);
        else reject(new Error("terminal.js did not load"));
      };
      script.onerror = function () { reject(new Error("terminal.js did not load")); };
      document.head.appendChild(script);
    });
    assets.catch(function () { assets = null; });
    return assets;
  }

  // CSS colour → rgb() (xterm cannot read oklch / var()).
  function toRgb(css, fallback) {
    try {
      var c = document.createElement("canvas");
      c.width = c.height = 1;
      var ctx = c.getContext("2d");
      ctx.fillStyle = fallback;
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      var d = ctx.getImageData(0, 0, 1, 1).data;
      return "rgb(" + d[0] + "," + d[1] + "," + d[2] + ")";
    } catch (e) {
      return fallback;
    }
  }

  function base64Bytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function setFallbackHidden(el, view) {
    for (var i = 0; i < el.children.length; i++) {
      var c = el.children[i];
      if (c === view || c.hasAttribute("data-shell-fallback")) continue;
      c.setAttribute("data-shell-fallback", c.style.visibility || "");
      c.style.visibility = "hidden";
    }
  }

  function restoreFallback(el) {
    for (var i = 0; i < el.children.length; i++) {
      var c = el.children[i];
      if (!c.hasAttribute("data-shell-fallback")) continue;
      c.style.visibility = c.getAttribute("data-shell-fallback");
      c.removeAttribute("data-shell-fallback");
    }
  }

  function mount(el, taskId) {
    var cs = getComputedStyle(el);
    if (cs.position === "static") el.style.position = "relative";
    // Only the inside: the element's padding stays, nothing is drawn around it.
    var view = document.createElement("div");
    view.setAttribute("data-shell-view", taskId);
    view.style.cssText = "position:absolute;overflow:hidden;" +
      "top:" + cs.paddingTop + ";right:" + cs.paddingRight + ";bottom:" + cs.paddingBottom + ";left:" + cs.paddingLeft + ";";
    el.appendChild(view);
    setFallbackHidden(el, view);

    var st = { taskId: taskId, view: view, next: 0, timer: 0, term: null, fit: null, ro: null };
    views.set(el, st);

    function report(status, exitCode, description) {
      el.setAttribute("data-shell-status", status);
      if (typeof exitCode === "number") el.setAttribute("data-shell-exit", String(exitCode));
      else el.removeAttribute("data-shell-exit");
      var info = { status: status, description: description || "" };
      if (typeof exitCode === "number") info.exitCode = exitCode;
      setInfo(taskId, info);
    }
    report("loading");

    loadAssets().then(function (T) {
      if (views.get(el) !== st) return;
      var fontSize = parseFloat(cs.getPropertyValue("--shell-font-size")) || 13;
      var font = cs.getPropertyValue("--shell-font").trim() || '"JetBrains Mono", ui-monospace, Consolas, monospace';
      st.term = new T.Terminal({
        disableStdin: true,
        convertEol: true,
        scrollback: 10000,
        fontSize: fontSize,
        fontFamily: font,
        allowTransparency: true,
        theme: {
          background: "rgba(0,0,0,0)",
          foreground: toRgb(cs.color, "rgb(228,228,231)"),
          cursor: "rgba(0,0,0,0)",
          selectionBackground: "rgba(120,150,255,.35)"
        }
      });
      st.fit = new T.FitAddon();
      st.term.loadAddon(st.fit);
      st.term.open(view);
      st.term.write("\x1b[?25l");
      try { st.fit.fit(); } catch (e) {}
      if (typeof ResizeObserver !== "undefined") {
        st.ro = new ResizeObserver(function () { try { st.fit.fit(); } catch (e) {} });
        st.ro.observe(view);
      }
      poll();
    }, function (err) {
      view.textContent = "Terminal could not load: " + (err && err.message ? err.message : String(err));
    });

    function poll() {
      st.timer = 0;
      if (views.get(el) !== st) return;
      if (!el.isConnected) return unmount(el);
      var url = (window.__serverOrigin || "") + "/api/canvas/shell/" + encodeURIComponent(window.__sessionId || "") +
        "/" + encodeURIComponent(taskId) + "?from=" + st.next;
      fetch(url, { cache: "no-store" }).then(function (res) {
        return res.text().then(function (text) {
          var body = null;
          try { body = JSON.parse(text); } catch (e) {}
          return { ok: res.ok, status: res.status, body: body && typeof body === "object" ? body : null };
        });
      }).then(function (r) {
        if (views.get(el) !== st) return;
        if (!r.body) {
          // Not our JSON (a proxy / HTML error page): show it, try again.
          report("error", undefined, "HTTP " + r.status);
          st.timer = setTimeout(poll, RETRY_MS);
          return;
        }
        if (!r.ok) {
          // No such shell: give it a few tries (just started), then stop asking.
          st.misses = (st.misses || 0) + 1;
          report("missing", undefined, r.body.error || "");
          if (st.misses < MISSING_TRIES) st.timer = setTimeout(poll, RETRY_MS);
          return;
        }
        st.misses = 0;
        var b = r.body;
        if (b.data) st.term.write(base64Bytes(b.data));
        st.next = b.next;
        report(b.status, b.exitCode, b.description);
        var more = b.next < b.size;
        if (b.status === "running" || more) st.timer = setTimeout(poll, more ? 0 : POLL_MS);
      }).catch(function (err) {
        if (views.get(el) !== st) return;
        report("error", undefined, err && err.message ? err.message : String(err));
        st.timer = setTimeout(poll, RETRY_MS);
      });
    }
  }

  function unmount(el) {
    var st = views.get(el);
    if (!st) return;
    views.delete(el);
    clearTimeout(st.timer);
    if (st.ro) st.ro.disconnect();
    if (st.term) st.term.dispose();
    if (st.view.parentNode) st.view.parentNode.removeChild(st.view);
    restoreFallback(el);
    el.removeAttribute("data-shell-status");
    el.removeAttribute("data-shell-exit");
  }

  var mounted = [];
  var scheduled = false;
  function scan() {
    scheduled = false;
    var els = document.querySelectorAll("[data-canvas-shell]");
    var seen = [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var id = el.getAttribute("data-canvas-shell") || "";
      var st = views.get(el);
      if (st && st.taskId !== id) { unmount(el); st = null; }
      if (!st && id) mount(el, id);
      if (id) {
        // A re-render may add fallback children after the mount.
        if (views.get(el)) setFallbackHidden(el, views.get(el).view);
        seen.push(el);
      }
    }
    for (var j = 0; j < mounted.length; j++) {
      if (seen.indexOf(mounted[j]) < 0) unmount(mounted[j]);
    }
    mounted = seen;
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    (window.requestAnimationFrame || setTimeout)(scan);
  }
  window.__syncCanvasShells = scan;

  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var t = records[i].target;
        // xterm redraws inside the view all the time: not a slide change.
        if (t && t.closest && t.closest("[data-shell-view]")) continue;
        schedule();
        return;
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-canvas-shell"] });
  }
  if (document.readyState === "loading") window.addEventListener("DOMContentLoaded", schedule);
  else schedule();
})();
