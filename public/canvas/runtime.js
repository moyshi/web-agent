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
// that does not fit leaves the spinner alone), and locks the page (no double sends) until:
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
    "html[data-canvas-pending] :is(button,input,textarea,select,a,[role=button],[data-action]){cursor:progress!important}" +
    "html[data-canvas-pending] :is(button,[role=button],[data-action]):not([data-canvas-pending-anchor]){opacity:.55}" +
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
  if (s.raf && window.cancelAnimationFrame) window.cancelAnimationFrame(s.raf);
  if (s.el.parentNode) s.el.parentNode.removeChild(s.el);
  if (s.anchor && s.anchor.removeAttribute) s.anchor.removeAttribute("data-canvas-pending-anchor");
  document.documentElement.removeAttribute("data-canvas-pending");
  window.removeEventListener("scroll", onPendingMove, true);
  window.removeEventListener("resize", onPendingMove);
};

window.__canvasIsPending = function () { return !!pendingState; };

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

// Locked while pending: swallow clicks, form submits and Enter on controls
// before the slide's own handlers see them (capture phase, registered first).
function blockWhilePending(e) {
  if (!pendingState) return;
  if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
  if (e.type === "keydown" && !(e.target && e.target.closest && e.target.closest("button, input, select, [role=button], [data-action], a"))) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}
window.addEventListener("click", blockWhilePending, true);
window.addEventListener("submit", blockWhilePending, true);
window.addEventListener("keydown", blockWhilePending, true);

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

/**
 * submit(action[, opts | event]) or submit({ action, pending?, ...data }).
 * opts = { pending: "what happens next" } (shown under the button).
 * The 2nd argument is an event when it has preventDefault (legacy form).
 */
window.submit = function(actionOrData, eventOrOpts) {
  var event = eventOrOpts && typeof eventOrOpts.preventDefault === "function" ? eventOrOpts : null;
  var opts = !event && eventOrOpts && typeof eventOrOpts === "object" ? eventOrOpts : {};
  if (event) event.preventDefault();
  if (pendingState) return; // locked: one submit per turn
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

  var fullPayload = Object.assign({}, payload);
  if (sid) {
    fullPayload.sessionId = sid;
  }

  // Hand off to the parent page via postMessage — the parent bridge POSTs
  // /api/canvas/submit (same-origin fetch). The iframe itself never
  // fetches, so a submit fires exactly once. Nothing is shown here: the
  // slide shows the pending text under the clicked control and is locked
  // until the agent saves or the turn ends (canvas.pending_clear).
  window.__canvasShowPending(anchor, pending);
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "canvas.submit", payload: fullPayload, pending: pendingText(pending) }, "*");
    }
  } catch (errPost) {}
};
/** submitForm(form, action[, { pending }]); also reads data-pending on the form or its submit button. */
function submitForm(formEl, actionName, opts) {
  if (!formEl) return;
  var formData = new FormData(formEl);
  var dataObj = {};
  formData.forEach(function(val, key) { dataObj[key] = val; });
  var submitBtn = formEl.querySelector('button[type="submit"], input[type="submit"]');
  var label = (submitBtn && (controlLabel(submitBtn) || submitBtn.value)) || actionName || "Submit Form";
  var pending = opts && typeof opts === "object" && opts.pending !== undefined ? opts.pending
    : (formEl.getAttribute && formEl.getAttribute("data-pending")) || (submitBtn && submitBtn.getAttribute("data-pending")) || undefined;
  window.submit(
    { action: actionName || "submit_form", actionType: "agentAction", label: String(label).trim(), form_data: dataObj },
    { pending: pending, anchor: submitBtn || formEl }
  );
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
      try { window.parent.postMessage({ type: "canvas.submit", box: name, payload: data.payload, pending: data.pending }, "*"); } catch (err) {}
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
