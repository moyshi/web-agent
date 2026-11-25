import { describe, expect, it } from "vitest";
import { cleanPickedPath, folderPickerCommands } from "@/agent/folder-picker-commands";

describe("folderPickerCommands", () => {
  it("linux: zenity first, then kdialog, start path as an argument", () => {
    const cmds = folderPickerCommands("linux", "/home/me/proj");
    expect(cmds.map((c) => c.file)).toEqual(["zenity", "kdialog"]);
    expect(cmds[0].args).toContain("--directory");
    expect(cmds[0].args).toContain("--filename=/home/me/proj/");
    expect(cmds[1].args.slice(-2)).toEqual(["--getexistingdirectory", "/home/me/proj"]);
  });

  it("linux without a start path: no --filename, kdialog starts in .", () => {
    const [zenity, kdialog] = folderPickerCommands("linux", "");
    expect(zenity.args.some((a) => a.startsWith("--filename"))).toBe(false);
    expect(kdialog.args.at(-1)).toBe(".");
  });

  it("mac: osascript choose folder, start path passed as argv (not in the script)", () => {
    const [cmd] = folderPickerCommands("darwin", "/Users/me/it's here");
    expect(cmd.file).toBe("osascript");
    expect(cmd.args.at(-1)).toBe("/Users/me/it's here");
    const script = cmd.args.filter((_, i) => cmd.args[i - 1] === "-e").join("\n");
    expect(script).toContain("choose folder");
    expect(script).not.toContain("it's here");
  });

  it("no commands for windows (handled by the route) or unknown platforms", () => {
    expect(folderPickerCommands("win32", "C:\\x")).toEqual([]);
    expect(folderPickerCommands("aix", "/x")).toEqual([]);
  });
});

describe("cleanPickedPath", () => {
  it("trims output and the trailing slash macOS adds, but keeps /", () => {
    expect(cleanPickedPath("/Users/me/proj/\n")).toBe("/Users/me/proj");
    expect(cleanPickedPath("/home/me\n")).toBe("/home/me");
    expect(cleanPickedPath("/\n")).toBe("/");
  });
});
