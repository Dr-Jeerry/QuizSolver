Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Foc2 {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
"@
[void][Foc2]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))

$target = [IntPtr][long]$args[0]

# 前台锁：Windows 会拒绝非前台进程的 SetForegroundWindow。
# 标准绕法——先按一下 ALT（系统认为用户在操作，短暂解除锁），立刻 SetForegroundWindow。
[Foc2]::keybd_event(0x12, 0, 0, [IntPtr]::Zero)      # ALT down
Start-Sleep -Milliseconds 60
[Foc2]::keybd_event(0x12, 0, 2, [IntPtr]::Zero)      # ALT up
Start-Sleep -Milliseconds 60

[void][Foc2]::ShowWindow($target, 9)
[void][Foc2]::BringWindowToTop($target)
[void][Foc2]::SetWindowPos($target, [IntPtr](-1), 0,0,0,0, 0x0001 -bor 0x0002)
[void][Foc2]::SetWindowPos($target, [IntPtr](-2), 0,0,0,0, 0x0001 -bor 0x0002)
$ok = [Foc2]::SetForegroundWindow($target)
Start-Sleep -Milliseconds 900

$now = [Foc2]::GetForegroundWindow()
"setfg=$ok foreground=$now target=$target match=$($now -eq $target)"
