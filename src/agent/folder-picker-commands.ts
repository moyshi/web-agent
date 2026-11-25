/**
 * Native folder dialogs on Linux and macOS: the OS ships a ready-made
 * command, so nothing is compiled (Windows lives in the pick-folder route).
 * Each candidate is tried in order; a missing program (ENOENT) moves on to
 * the next. All of them exit 1 on Cancel and print the chosen path on stdout.
 * The start path is an argv entry (execFile, no shell): never interpolated.
 */

export interface PickerCommand {
  file: string;
  args: string[];
}

const MAC_SCRIPT = [
  "on run argv",
  "if (count of argv) > 0 then",
  'return POSIX path of (choose folder with prompt "Select active workspace" default location (POSIX file (item 1 of argv)))',
  "end if",
  'return POSIX path of (choose folder with prompt "Select active workspace")',
  "end run",
];

/** Candidate dialog commands for this platform, in preference order. [] = none. */
export function folderPickerCommands(platform: NodeJS.Platform, startPath: string): PickerCommand[] {
  if (platform === "darwin") {
    return [
      {
        file: "osascript",
        args: [...MAC_SCRIPT.flatMap((line) => ["-e", line]), ...(startPath ? [startPath] : [])],
      },
    ];
  }
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    const dir = startPath ? (startPath.endsWith("/") ? startPath : `${startPath}/`) : "";
    return [
      {
        file: "zenity",
        args: ["--file-selection", "--directory", "--title=Select active workspace", ...(dir ? [`--filename=${dir}`] : [])],
      },
      {
        file: "kdialog",
        args: ["--title", "Select active workspace", "--getexistingdirectory", startPath || "."],
      },
    ];
  }
  return [];
}

export const NO_PICKER_MESSAGE: Partial<Record<NodeJS.Platform, string>> = {
  linux: "No folder dialog found: install zenity (GNOME) or kdialog (KDE). A server without a desktop can't show one.",
};

/** Picked path from a dialog's stdout (macOS adds a trailing slash). */
export function cleanPickedPath(stdout: string): string {
  const p = stdout.trim();
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}
