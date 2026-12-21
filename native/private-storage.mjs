import { execFileSync } from "node:child_process";
import path from "node:path";

// Windows stat(2) reports synthesized POSIX bits. Check the actual ACL before
// loading any existing relay state, including files with inheritance disabled.
export function verifyWindowsStorage(dir) {
  if (process.platform !== "win32") return;
  const script = [
    "$ErrorActionPreference='Stop'",
    "$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$sid=[Security.Principal.SecurityIdentifier]",
    "$allowed=@($me,'S-1-5-18','S-1-5-32-544')",
    "$root=Get-Item -Force -LiteralPath $env:PAGELENS_ACL_ROOT",
    "if ($root.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }",
    "$items=@($root)+@(Get-ChildItem -LiteralPath $root.FullName -Force)",
    "foreach ($item in $items) {",
    " if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }",
    " $acl=Get-Acl -LiteralPath $item.FullName",
    " if ($acl.GetOwner($sid).Value -notin $allowed) { throw 'owner' }",
    " $rules=$acl.GetAccessRules($true,$true,$sid)",
    " if (!$rules.Count) { throw 'empty ACL' }",
    " foreach ($rule in $rules) {",
    "  if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { throw 'shared' }",
    " }",
    "}",
  ].join("\n");
  execFileSync(path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, PAGELENS_ACL_ROOT: dir }, windowsHide: true, stdio: "ignore", timeout: 10000,
    });
}

export function privateMode(stat, mode) {
  if (process.platform === "win32") return !stat.isSymbolicLink();
  return (stat.mode & 0o777) === mode && (!process.getuid || stat.uid === process.getuid());
}
