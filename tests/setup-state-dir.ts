// Every test run gets its own app state dir, so no test ever writes the
// user's real ~/.claude/web-agent/ (session sidecars, permissions).
import fs from "fs";
import os from "os";
import path from "path";

process.env.WEB_AGENT_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wa-state-"));
