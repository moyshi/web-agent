/**
 * File attachments: name sanitizing / de-duplication, the 25 MB limit, the
 * "Attached:" block, saving under <workspace>/.claude/web-agent/uploads/<sid>/,
 * POST /api/sessions/<id>/uploads, and the messages that carry the paths
 * (/api/chat `attachments`, the welcome box's welcome_prompt).
 */

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_REQUEST_BYTES,
  formatAttachedBlock,
  formatBytes,
  markUploaded,
  pastedFileName,
  pendingUploads,
  textAfterSend,
  withoutSent,
  readAttachmentPaths,
  sanitizeFileName,
  uniqueFileName,
  uploadSizeError,
  withAttachments,
} from "@/shared/attachments";
import { saveUploads, sessionUploadsDir } from "@/agent/uploads";
import { slideActionPrompt } from "@/agent/slide-action";
import { defaultEngine } from "@/agent/engine";
import { defaultSessionManager } from "@/agent/session-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { POST as postUploads } from "@/app/api/sessions/[sessionId]/uploads/route";
import { POST as postChat } from "@/app/api/chat/route";

const workspaces: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const ws of workspaces.splice(0)) {
    defaultCanvasWatcherManager.stop(ws);
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

function tempWorkspace(): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "wa-uploads-"));
  workspaces.push(ws);
  return ws;
}

/** A File-like with a declared size (no 25 MB buffer needed). */
const fakeFile = (name: string, size: number) => ({
  name,
  size,
  arrayBuffer: async () => new ArrayBuffer(Math.min(size, 4)),
});

describe("sanitizeFileName", () => {
  it("keeps a normal name", () => {
    expect(sanitizeFileName("report 2026.pdf")).toBe("report 2026.pdf");
  });
  it("keeps only the last path part (no traversal)", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("..\\..\\Windows\\win.ini")).toBe("win.ini");
    expect(sanitizeFileName("..")).toBe("file");
    expect(sanitizeFileName("")).toBe("file");
  });
  it("replaces characters Windows refuses and control characters", () => {
    expect(sanitizeFileName('a<b>c:d"e|f?g*h\u0001.txt')).toBe("a_b_c_d_e_f_g_h_.txt");
  });
  it("trims dots/spaces at the ends and prefixes device names", () => {
    expect(sanitizeFileName("  .hidden. ")).toBe("hidden");
    expect(sanitizeFileName("CON.txt")).toBe("_CON.txt");
    expect(sanitizeFileName("nul")).toBe("_nul");
  });
  it("caps long names and keeps the extension", () => {
    const name = sanitizeFileName(`${"x".repeat(300)}.png`);
    expect(name.length).toBe(120);
    expect(name.endsWith(".png")).toBe(true);
  });
});

describe("uniqueFileName", () => {
  it("adds -1, -2 … before the extension", () => {
    const taken = new Set(["a.png", "a-1.png"]);
    expect(uniqueFileName("a.png", (n) => taken.has(n))).toBe("a-2.png");
    expect(uniqueFileName("b.png", (n) => taken.has(n))).toBe("b.png");
    expect(uniqueFileName("README", () => false)).toBe("README");
    const t2 = new Set(["README"]);
    expect(uniqueFileName("README", (n) => t2.has(n))).toBe("README-1");
  });
});

describe("size limit + formatting", () => {
  it("25 MB per file", () => {
    expect(MAX_UPLOAD_BYTES).toBe(25 * 1024 * 1024);
    expect(uploadSizeError("ok.bin", MAX_UPLOAD_BYTES)).toBeNull();
    expect(uploadSizeError("big.bin", MAX_UPLOAD_BYTES + 1)).toMatch(/"big\.bin" is 25\.0 MB; the limit is 25\.0 MB per file/);
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
  });
  it("pasted images get pasted-<timestamp>.<ext>", () => {
    const d = new Date(2026, 11, 3, 14, 5, 9);
    expect(pastedFileName("image/png", d)).toBe("pasted-20261203-140509.png");
    expect(pastedFileName("image/jpeg", d)).toBe("pasted-20261203-140509.jpg");
    expect(pastedFileName("image/svg+xml", d)).toBe("pasted-20261203-140509.svg");
  });
  it("the Attached: block", () => {
    expect(formatAttachedBlock([])).toBe("");
    expect(withAttachments(" hi ", [])).toBe("hi");
    expect(withAttachments("look", ["/w/a.png", "/w/b.txt"])).toBe("look\n\nAttached:\n- /w/a.png\n- /w/b.txt");
    expect(withAttachments("  ", ["/w/a.png"])).toBe("Attached:\n- /w/a.png");
  });
  it("readAttachmentPaths validates the body field", () => {
    expect(readAttachmentPaths(undefined)).toEqual([]);
    expect(readAttachmentPaths(["/a"])).toEqual(["/a"]);
    expect(readAttachmentPaths("/a")).toHaveProperty("error");
    expect(readAttachmentPaths(["/a", 3])).toHaveProperty("error");
  });
});

describe("saveUploads", () => {
  it("saves under .claude/web-agent/uploads/<sid>/ and never overwrites", async () => {
    const ws = tempWorkspace();
    const dir = sessionUploadsDir(ws, "sess-1");
    expect(dir).toBe(path.resolve(ws, ".claude", "web-agent", "uploads", "sess-1"));
    const enc = (s: string) => ({ name: "notes.txt", size: s.length, arrayBuffer: async () => new TextEncoder().encode(s).buffer as ArrayBuffer });
    const first = await saveUploads(ws, "sess-1", [enc("one"), enc("two")]);
    const second = await saveUploads(ws, "sess-1", [enc("three")]);
    expect(first.map((f) => f.name)).toEqual(["notes.txt", "notes-1.txt"]);
    expect(second[0].name).toBe("notes-2.txt");
    expect(first[0].path).toBe(path.join(dir, "notes.txt"));
    expect(fs.readFileSync(first[1].path, "utf8")).toBe("two");
    expect(fs.readFileSync(second[0].path, "utf8")).toBe("three");
  });
  it("refuses the whole batch when one file is over 25 MB", async () => {
    const ws = tempWorkspace();
    await expect(saveUploads(ws, "s", [fakeFile("a.txt", 3), fakeFile("huge.iso", MAX_UPLOAD_BYTES + 1)])).rejects.toMatchObject({
      statusCode: 413,
    });
    expect(fs.existsSync(sessionUploadsDir(ws, "s"))).toBe(false);
  });
  it("a traversal name stays inside the uploads dir", async () => {
    const ws = tempWorkspace();
    const [saved] = await saveUploads(ws, "s", [fakeFile("../../evil.sh", 4)]);
    expect(saved.path).toBe(path.join(sessionUploadsDir(ws, "s"), "evil.sh"));
  });
});

describe("message box send bookkeeping (Activity composer)", () => {
  it("a file and text added while a send ran stay after it succeeds", () => {
    const sentIds = [0];
    const now = [
      { id: 0, file: "big.zip", path: "/u/big.zip" },
      { id: 1, file: "screenshot.png" }, // pasted during the upload
    ];
    expect(withoutSent(now, sentIds)).toEqual([{ id: 1, file: "screenshot.png" }]);
    expect(textAfterSend("look at this", "look at this")).toBe("");
    expect(textAfterSend("look at this and this", "look at this")).toBe("look at this and this");
  });

  it("a retry after a failed send uploads only what was not uploaded yet", () => {
    const items = [
      { id: 0, file: "a" },
      { id: 1, file: "b" },
    ];
    const uploaded = markUploaded(items, [0, 1], ["/u/a", "/u/b"]);
    expect(pendingUploads(uploaded)).toEqual([]);
    const withNew = [...uploaded, { id: 2, file: "c" }];
    expect(pendingUploads(withNew).map((a) => a.id)).toEqual([2]);
    // An item added after the upload started is not marked.
    expect(markUploaded(withNew, [0], ["/u/a2"])[2]).toEqual({ id: 2, file: "c" });
  });
});

// ------------------------------------------------------------------ routes

const loopback = (url: string, init: RequestInit = {}) =>
  new Request(`http://127.0.0.1:3000${url}`, { ...init, headers: { host: "127.0.0.1:3000", ...(init.headers ?? {}) } });

function newSession() {
  return defaultSessionManager.createSession({ workspacePath: tempWorkspace() });
}

describe("POST /api/sessions/<id>/uploads", () => {
  const upload = (sid: string, form: FormData | string, headers: Record<string, string> = {}) =>
    postUploads(loopback(`/api/sessions/${sid}/uploads`, { method: "POST", body: form, headers }), {
      params: Promise.resolve({ sessionId: sid }),
    });

  it("saves every file and answers { files: [{ name, path, size }] }", async () => {
    const s = newSession();
    const form = new FormData();
    form.append("files", new File(["hello"], "a b.txt"));
    form.append("other", new File([new Uint8Array([1, 2, 3])], "a b.txt", { type: "image/png" }));
    form.append("note", "ignored text field");
    const res = await upload(s.sessionId, form);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: { name: string; path: string; size: number }[] };
    const dir = sessionUploadsDir(s.workspacePath, s.sessionId);
    expect(body.files).toEqual([
      { name: "a b.txt", path: path.join(dir, "a b.txt"), size: 5 },
      { name: "a b-1.txt", path: path.join(dir, "a b-1.txt"), size: 3 },
    ]);
    expect(fs.readFileSync(body.files[0].path, "utf8")).toBe("hello");
  });

  it("unknown session 404, no file 400, not multipart 400, other origin 403", async () => {
    const empty = new FormData();
    empty.append("x", new File(["1"], "x.txt"));
    expect((await upload("nope-unknown", empty)).status).toBe(404);
    const s = newSession();
    expect((await upload(s.sessionId, new FormData())).status).toBe(400);
    expect(await (await upload(s.sessionId, new FormData())).json()).toEqual({ error: "No files to upload" });
    expect((await upload(s.sessionId, "plain", { "content-type": "text/plain" })).status).toBe(400);
    expect((await upload(s.sessionId, empty, { origin: "http://evil.example" })).status).toBe(403);
  });

  it("a body declared over the request limit → 413 without reading it", async () => {
    const s = newSession();
    const body = new ReadableStream({
      pull() {
        throw new Error("the body must not be read");
      },
    });
    const res = await postUploads(
      loopback(`/api/sessions/${s.sessionId}/uploads`, {
        method: "POST",
        body,
        headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(10 * 1024 ** 3) },
        duplex: "half",
      } as RequestInit),
      { params: Promise.resolve({ sessionId: s.sessionId }) }
    );
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toContain("at most 500.0 MB");
    expect(MAX_UPLOAD_REQUEST_BYTES).toBe(20 * MAX_UPLOAD_BYTES);
  });

  it("a file over 25 MB → 413 with the reason", async () => {
    const s = newSession();
    const form = new FormData();
    form.append("files", new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "big.bin"));
    const res = await upload(s.sessionId, form);
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toContain("limit is 25.0 MB");
  });
});

describe("messages carry the paths", () => {
  const chat = (body: unknown) =>
    postChat(
      loopback("/api/chat", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } })
    );

  it("/api/chat appends the Attached: block; files only is allowed; bad attachments 400", async () => {
    const s = newSession();
    const send = vi
      .spyOn(defaultEngine, "sendAgentMessage")
      .mockReturnValue({ mode: "turn", turn: Promise.resolve() });
    expect((await chat({ sessionId: s.sessionId, text: "see this", attachments: ["/w/a.png"] })).status).toBe(200);
    expect(send).toHaveBeenLastCalledWith(s.sessionId, "main", "see this\n\nAttached:\n- /w/a.png");
    expect((await chat({ sessionId: s.sessionId, text: "", attachments: ["/w/a.png"] })).status).toBe(200);
    expect(send).toHaveBeenLastCalledWith(s.sessionId, "main", "Attached:\n- /w/a.png");
    expect((await chat({ sessionId: s.sessionId, text: "x", attachments: "/w/a.png" })).status).toBe(400);
    expect((await chat({ sessionId: s.sessionId, text: " " })).status).toBe(400);
  });

  it("welcome_prompt with form_data.attachments", () => {
    expect(slideActionPrompt({ action: "welcome_prompt", form_data: { prompt: "fix it", attachments: ["/w/log.txt"] } })).toBe(
      "fix it\n\nAttached:\n- /w/log.txt"
    );
    expect(slideActionPrompt({ action: "welcome_prompt", form_data: { prompt: "", attachments: ["/w/log.txt"] } })).toBe(
      "Attached:\n- /w/log.txt"
    );
    expect(slideActionPrompt({ action: "welcome_prompt", form_data: { prompt: "hi" } })).toBe("hi");
  });

  it("a generic slide action (main or box) with uploaded files ends with the Attached: block", () => {
    const form = { text: "see log", files: ["/w/a.txt", "/w/b.png"], attachments: ["/w/a.txt", "/w/b.png"] };
    const msg = slideActionPrompt({ action: "reply", form_data: form }, { width: 800, height: 600 }, { box: true });
    expect(msg).toBe(
      `[Slide Action: reply] (box 800x600) ${JSON.stringify(form)}\n\nAttached:\n- /w/a.txt\n- /w/b.png`
    );
    expect(slideActionPrompt({ action: "reply", form_data: { prompt: "go", attachments: ["/w/a.txt"] } })).toBe(
      "[Slide Action: reply] go\n\nAttached:\n- /w/a.txt"
    );
    // No files / invalid attachments → no block.
    expect(slideActionPrompt({ action: "reply", form_data: { text: "x" } })).toBe('[Slide Action: reply] {"text":"x"}');
    expect(slideActionPrompt({ action: "reply", form_data: { attachments: "nope" } })).toBe(
      '[Slide Action: reply] {"attachments":"nope"}'
    );
  });

  it("the welcome box has the attach button, the script and no required prompt", () => {
    const html = (defaultEngine.createBootstrapEnvelope(newSession().sessionId).payload.tree.root as { html: string }).html;
    expect(html).toContain('id="welcome-attach"');
    expect(html).toContain("/uploads");
    expect(html).toContain(`var MAX = ${MAX_UPLOAD_BYTES};`);
    expect(html).not.toMatch(/name="prompt"[^>]*required/);
  });
});
