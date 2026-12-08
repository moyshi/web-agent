/**
 * The dev launcher's instance name (scripts/start-app.mjs → WEB_AGENT_NAME,
 * read by src/cli/instance.ts): "web-agent", or "<label>.web-agent" in a
 * linked git worktree, where the label is the branch's last "/" segment
 * (the worktree folder's name when HEAD is detached), made a DNS label.
 * Same idea as `portless run`'s worktree naming:
 * branch test/fix-ui → http://fix-ui.web-agent.localhost.
 */
export function instanceNameFor({ isLinkedWorktree, branch, folder }) {
  if (!isLinkedWorktree) return "web-agent";
  const raw = branch && branch !== "HEAD" ? branch.split("/").pop() : folder;
  const label = (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  return label ? `${label}.web-agent` : "web-agent";
}
