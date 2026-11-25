import { execFile } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, realpathSync } from "fs";
import path from "path";
import { appStateDir } from "@/agent/app-paths";
import { NO_PICKER_MESSAGE, cleanPickedPath, folderPickerCommands } from "@/agent/folder-picker-commands";
import { NextResponse } from "next/server";
import { validateLoopbackRequest } from "@/transport/loopback-auth";

export const dynamic = "force-dynamic";

/**
 * POST /api/system/pick-folder - open the modern native Windows
 * Explorer-style folder picker (the same "Select Folder" dialog Explorer
 * itself uses) instead of the old WinForms tree-view FolderBrowserDialog.
 *
 * Uses the COM IFileOpenDialog (CLSID DC1C5A9C-...) with FOS_PICKFOLDERS.
 * The vtable order below matches the real shobjidl IFileDialog layout.
 *
 * Optional JSON body: { "startPath": "C:\\some\\folder" } - the dialog
 * opens at this location when valid. Passed via env var to the child
 * process (never interpolated into the script) to avoid injection.
 * Loopback-guarded; the picked path is resolved/verified server-side.
 */

// FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR
// See: https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/ne-shobjidl_core-_fileopendialogoptions

const PICKER_SCRIPT = `
$source = @'
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
class FileOpenDialogRCW { }

[ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IFileDialog {
    [PreserveSig] uint Show(IntPtr hwndOwner);
    [PreserveSig] uint SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    [PreserveSig] uint SetFileTypeIndex(uint iFileType);
    [PreserveSig] uint GetFileTypeIndex(out uint piFileType);
    [PreserveSig] uint Advise(IntPtr pfde, out uint pdwCookie);
    [PreserveSig] uint Unadvise(uint dwCookie);
    [PreserveSig] uint SetOptions(uint fos);
    [PreserveSig] uint GetOptions(out uint fos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, uint fdap);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(uint hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
}

[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid rbhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, out IntPtr ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
}

public static class NativeFolderPicker {
    const uint FOS_PICKFOLDERS = 0x20;
    const uint FOS_FORCEFILESYSTEM = 0x40;
    const uint FOS_PATHMUSTEXIST = 0x800;
    const uint FOS_NOCHANGEDIR = 0x8;
    const uint SIGDN_FILESYSPATH = 0x80058000;

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHCreateItemFromParsingName(
        [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
        IntPtr pbc,
        ref Guid riid,
        [MarshalAs(UnmanagedType.Interface)] out IShellItem ppv);

    public static string Pick(string title, string startPath) {
        IFileDialog dialog = (IFileDialog)new FileOpenDialogRCW();
        try {
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR);
            dialog.SetTitle(title);
            if (!string.IsNullOrEmpty(startPath)) {
                try {
                    Guid iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
                    IShellItem startItem;
                    SHCreateItemFromParsingName(startPath, IntPtr.Zero, ref iid, out startItem);
                    dialog.SetFolder(startItem);
                } catch { }
            }
            if (dialog.Show(IntPtr.Zero) != 0) return null;
            IShellItem result;
            dialog.GetResult(out result);
            IntPtr pathPtr;
            result.GetDisplayName(SIGDN_FILESYSPATH, out pathPtr);
            try {
                return Marshal.PtrToStringAuto(pathPtr);
            } finally {
                Marshal.FreeCoTaskMem(pathPtr);
            }
        } catch {
            return null;
        } finally {
            Marshal.ReleaseComObject(dialog);
        }
    }
}
'@
# Compile once into a cached DLL (name = hash of the source); later clicks only load it.
$dll = $env:WA_PICKER_DLL
if (-not (Test-Path $dll)) {
    $tmp = $dll + '.' + $PID + '.tmp'
    Add-Type -TypeDefinition $source -OutputAssembly $tmp -OutputType Library
    Move-Item -Force $tmp $dll
}
Add-Type -Path $dll
$picked = [NativeFolderPicker]::Pick('Select active workspace', $env:WA_PICK_START_PATH)
if ($picked) { Write-Output $picked } else { Write-Output '__CANCELLED__' }
`;

/** Cached picker DLL; a new name whenever the C# source changes. */
function pickerDllPath(): string {
  const dir = appStateDir();
  mkdirSync(dir, { recursive: true });
  const hash = createHash("sha256").update(PICKER_SCRIPT).digest("hex").slice(0, 12);
  return path.join(dir, `picker-${hash}.dll`);
}

function pickedResponse(result: string) {
  if (result === "__CANCELLED__" || result === "") {
    return NextResponse.json({ ok: true, cancelled: true });
  }
  if (!existsSync(result)) {
    return NextResponse.json({ error: `Selected path does not exist: ${result}` }, { status: 404 });
  }
  return NextResponse.json({ ok: true, cancelled: false, folder: realpathSync(result) });
}

/** Linux / macOS: the OS's own folder dialog command (zenity, kdialog, osascript). */
async function pickWithOsCommand(startPath: string) {
  for (const cmd of folderPickerCommands(process.platform, startPath)) {
    const outcome = await new Promise<{ missing: true } | { missing: false; err: Error | null; stdout: string }>(
      (resolve) => {
        execFile(cmd.file, cmd.args, { timeout: 300_000 }, (err, stdout) => {
          if (err && (err as NodeJS.ErrnoException).code === "ENOENT") resolve({ missing: true });
          else resolve({ missing: false, err, stdout: String(stdout) });
        });
      },
    );
    if (outcome.missing) continue;
    // Exit code 1 = the user pressed Cancel (all three tools).
    if (outcome.err && (outcome.err as { code?: unknown }).code === 1) return pickedResponse("__CANCELLED__");
    if (outcome.err) return NextResponse.json({ error: outcome.err.message }, { status: 500 });
    return pickedResponse(cleanPickedPath(outcome.stdout));
  }
  return NextResponse.json(
    { error: NO_PICKER_MESSAGE[process.platform] ?? `No folder dialog on ${process.platform}.` },
    { status: 501 },
  );
}

export async function POST(request: Request) {
  const check = validateLoopbackRequest(request);
  if (!check.authenticated) {
    return NextResponse.json({ error: check.reason }, { status: 403 });
  }

  // Optional start location for the dialog.
  let startPath = "";
  try {
    const body = (await request.json()) as { startPath?: unknown };
    if (typeof body?.startPath === "string" && existsSync(body.startPath)) {
      startPath = body.startPath;
    }
  } catch {
    // empty/absent body is fine
  }

  if (process.platform !== "win32") return pickWithOsCommand(startPath);

  try {
    const result = await new Promise<string>((resolve, reject) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-STA", "-NonInteractive", "-Command", PICKER_SCRIPT],
        {
          timeout: 300_000,
          windowsHide: true,
          env: { ...process.env, WA_PICK_START_PATH: startPath, WA_PICKER_DLL: pickerDllPath() },
        },
        (err, stdout) => {
          if (err) reject(err);
          else resolve(stdout.trim());
        },
      );
    });

    return pickedResponse(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
