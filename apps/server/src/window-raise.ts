import { execFile } from 'node:child_process'

/**
 * Windows only. CDP (`Browser.setWindowBounds`) can place a Chromium window but cannot lift it above the
 * other windows the person is working in, and `Page.bringToFront` is often refused by Windows' foreground
 * lock. So a window can sit on-screen yet hidden behind another application. This finds the top-level
 * windows owned by the browser process(es) started with a given `--user-data-dir` and raises them: restore
 * if minimized, then flip
 * TOPMOST on and off (which puts a window above every other one without needing foreground rights) and
 * ask for foreground. The directory goes in through an environment variable, never into the script text.
 */
const RAISE_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class WsWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static List<IntPtr> All() { var l = new List<IntPtr>(); EnumWindows((h, p) => { l.Add(h); return true; }, IntPtr.Zero); return l; }
}
"@
$dir = $env:WEBSPIDER_RAISE_DIR
if (-not $dir) { exit 0 }
$pattern = [regex]::Escape($dir) + '(?![\\w-])'
$pids = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" |
  Where-Object { $_.CommandLine -and ($_.CommandLine -match $pattern) } |
  ForEach-Object { [uint32]$_.ProcessId })
foreach ($h in [WsWin]::All()) {
  $p = [uint32]0
  [void][WsWin]::GetWindowThreadProcessId($h, [ref]$p)
  if ($pids -notcontains $p) { continue }
  if (-not [WsWin]::IsWindowVisible($h)) { continue }
  $cls = New-Object System.Text.StringBuilder 256
  [void][WsWin]::GetClassName($h, $cls, 256)
  if ($cls.ToString() -ne 'Chrome_WidgetWin_1') { continue }
  if ([WsWin]::GetWindowTextLength($h) -eq 0) { continue }
  $r = New-Object WsWin+RECT
  [void][WsWin]::GetWindowRect($h, [ref]$r)
  # Skip the browser's own small tool popups and anything still parked far off-screen.
  if (($r.R - $r.L) -lt 400 -or ($r.B - $r.T) -lt 300 -or $r.L -lt -20000) { continue }
  if ([WsWin]::IsIconic($h)) { [void][WsWin]::ShowWindow($h, 9) }
  # SWP_NOSIZE | SWP_NOMOVE, HWND_TOPMOST (-1) then HWND_NOTOPMOST (-2).
  [void][WsWin]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 3)
  [void][WsWin]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 3)
  [void][WsWin]::BringWindowToTop($h)
  [void][WsWin]::SetForegroundWindow($h)
}
`

/** Best effort: resolves whether or not anything was raised, and never rejects. No-op off Windows. */
export function raiseWindowsOfProfile(userDataDir: string): Promise<void> {
  if (process.platform !== 'win32') return Promise.resolve()
  const encoded = Buffer.from(RAISE_SCRIPT, 'utf16le').toString('base64')
  return new Promise((done) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { env: { ...process.env, WEBSPIDER_RAISE_DIR: userDataDir }, timeout: 20_000, windowsHide: true },
      () => done(),
    )
  })
}
