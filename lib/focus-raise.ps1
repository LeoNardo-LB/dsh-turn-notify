# dsh-turn-notify: 点击通知后的落点
# 参数（可选）：dshfocus://focus?port=<宿主端口>&session=<会话ID>
#   1) POST /turn-notify/focus → 已开的桌面页面切到目标会话
#   2) 窗口收在托盘时，先让 Electron 自己 show（dsh://open），再只做"抢前台"——
#      直接用 Win32 ShowWindow 拉起，渲染进程不会从 hidden 恢复，窗口会"无响应"。
param([Parameter(Mandatory = $false)][string]$Url = '')

$logFile = Join-Path $env:TEMP 'dsh-focus-raise.log'
function Write-Probe($msg) {
  try {
    if ((Test-Path $logFile) -and (Get-Item $logFile).Length -gt 262144) { Remove-Item $logFile -Force }
    "[$(Get-Date -Format 'HH:mm:ss.fff')] $msg" | Add-Content $logFile
  } catch { }
}
# 宿主由 dsh-desktop-host 启动，环境里带着 ELECTRON_RUN_AS_NODE=1；不清掉它，
# 下面 Start-Process 'dsh://open' 会把 Electron 当成 Node 跑（Cannot find module），
# 窗口永远不会被 Electron show，退化成 Win32 ShowWindow → 渲染进程仍是 hidden（假死）。
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:\ELECTRON_NO_ATTACH_CONSOLE -ErrorAction SilentlyContinue
Write-Probe ('start url=' + $Url)

function Get-Query($u) {
  $q = @{}
  if ([string]::IsNullOrEmpty($u)) { return $q }
  $i = $u.IndexOf('?')
  if ($i -lt 0) { return $q }
  $tail = $u.Substring($i + 1)
  $h = $tail.IndexOf('#')
  if ($h -ge 0) { $tail = $tail.Substring(0, $h) }
  foreach ($pair in $tail.Split('&')) {
    if ([string]::IsNullOrWhiteSpace($pair)) { continue }
    $kv = $pair.Split('=', 2)
    $k = [uri]::UnescapeDataString($kv[0])
    $v = if ($kv.Length -gt 1) { [uri]::UnescapeDataString($kv[1]) } else { '' }
    $q[$k] = $v
  }
  return $q
}

# 点击目标有两种写法：dshfocus://focus?port=<端口>&session=<ID>（query 形式），
# 以及 dshfocus://focus/<端口>/<会话ID>（路径形式，插件当前用它：不含 & 更稳）。
# 两种都要认，否则点击只会置前、不会切到目标会话。
function Resolve-Target($u) {
  $q = Get-Query $u
  if (-not $q.ContainsKey('port')) {
    $bare = ($u -split '[?#]')[0]
    $path = ($bare -replace '^[A-Za-z][A-Za-z0-9+.\-]*://', '')
    $seg = @($path.Split('/') | Where-Object { $_ -ne '' })
    if ($seg.Count -ge 3 -and $seg[0] -ieq 'focus') {
      $q['port'] = $seg[1]
      $q['session'] = $seg[2]
    }
  }
  return $q
}

# 投递聚焦条目。回执 {"delivered":N} = 被唤醒的页面长轮询个数：0 = 页面当前
# 不在线（桌面窗口收在托盘/被完全遮挡时，页面的长轮询是断开的——条目留在
# 队列里，等窗口恢复可见后页面补发的首轮轮询取走）；-1 = 宿主不可达。
function Send-Focus {
  # 请求体必须经临时文件原样发送：PowerShell 给原生命令拼命令行时不转义参数里的
  # 双引号，`curl.exe -d $json` 到达服务端已成 {sessionId:…}（非法 JSON）——聚焦
  # 条目被静默丢弃，表现即"点了通知只置前窗口、不跳转会话"。
  try {
    if ($null -ne (Get-Command curl.exe -ErrorAction SilentlyContinue)) {
      $tmp = [IO.Path]::GetTempFileName()
      try {
        [IO.File]::WriteAllText($tmp, $script:focusBody)
        $r = [string](& curl.exe -s --max-time 3 -X POST -H 'content-type: application/json' --data-binary ('@' + $tmp) $script:focusUrl)
      } finally {
        Remove-Item $tmp -Force -ErrorAction SilentlyContinue
      }
      if ($r -match '"delivered"\s*:\s*(\d+)') { return [int]$Matches[1] }
      # 旧版宿主回 204 空体（无回执）：条目已入队，按已投递处理，不做无谓补投
      if ([string]::IsNullOrWhiteSpace($r)) { return 1 }
      return -1
    }
    $resp = Invoke-RestMethod -Method Post -Uri $script:focusUrl -ContentType 'application/json' -Body $script:focusBody -TimeoutSec 3
    return [int]$resp.delivered
  } catch { }
  return -1
}
$script:focusUrl = ''
$script:focusBody = ''
$script:delivered = -1
try {
  $q = Resolve-Target $Url
  $port = [string]$q['port']
  $session = [string]$q['session']
  if ($port -match '^[0-9]{1,5}$' -and $session -match '^[A-Za-z0-9_-]{1,80}$') {
    $script:focusUrl = 'http://127.0.0.1:' + $port + '/turn-notify/focus'
    $script:focusBody = '{"sessionId":"' + $session + '"}'
    $script:delivered = Send-Focus
    Write-Probe ('focus posted delivered=' + $script:delivered)
  }
} catch { }

Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DshRaise {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool altTab);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr res);
  public static string Title(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
  public static IntPtr Find(string needle) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      if (sb.ToString().IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static bool Responds(IntPtr h) {
    IntPtr res;
    return SendMessageTimeout(h, 0, IntPtr.Zero, IntPtr.Zero, 0x0002 | 0x0001, 1200, out res) != IntPtr.Zero;
  }
  /** 挂到当前前台线程再抢前台；topmost 抖动用于压过通知中心/开始菜单等 flyout。 */
  public static void Force(IntPtr hwnd) {
    uint pid;
    IntPtr fg = GetForegroundWindow();
    uint fgThread = GetWindowThreadProcessId(fg, out pid);
    uint me = GetCurrentThreadId();
    bool attached = false;
    try {
      if (fgThread != 0 && fgThread != me) attached = AttachThreadInput(me, fgThread, true);
      keybd_event(0x12, 0, 0, UIntPtr.Zero);
      keybd_event(0x12, 0, 2, UIntPtr.Zero);
      SetWindowPos(hwnd, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
      BringWindowToTop(hwnd);
      SetForegroundWindow(hwnd);
      SwitchToThisWindow(hwnd, true);
      SetWindowPos(hwnd, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
    } finally {
      if (attached) AttachThreadInput(me, fgThread, false);
    }
  }
}
'@

$hwnd = [DshRaise]::Find('DeepSeek Harness')
Write-Probe ('hwnd=' + $hwnd + ' visible=' + $(if ($hwnd -ne [IntPtr]::Zero) { [DshRaise]::IsWindowVisible($hwnd) } else { 'n/a' }))

if ($hwnd -eq [IntPtr]::Zero) {
  Write-Probe 'window not found'
  exit 0
}

# 1) 托盘里的窗口：交给 Electron show（渲染进程才会从 hidden 恢复）
if (-not [DshRaise]::IsWindowVisible($hwnd)) {
  try { Start-Process 'dsh://open' } catch { }
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 100
    if ([DshRaise]::IsWindowVisible($hwnd)) { break }
  }
  Write-Probe ('after dsh://open visible=' + [DshRaise]::IsWindowVisible($hwnd))
  # 兜底：Electron 没能 show（少见）才自己显示
  if (-not [DshRaise]::IsWindowVisible($hwnd)) {
    [DshRaise]::ShowWindow($hwnd, 9) | Out-Null
    Start-Sleep -Milliseconds 150
    Write-Probe 'fallback ShowWindow'
  }
}

# 2) 只抢前台，重复到真的成为前台窗口
$ok = $false
for ($i = 0; $i -lt 30; $i++) {
  [DshRaise]::Force($hwnd)
  Start-Sleep -Milliseconds 150
  if ([DshRaise]::GetForegroundWindow() -eq $hwnd) { $ok = $true; break }
}
Write-Probe ('raised ok=' + $ok + ' responds=' + [DshRaise]::Responds($hwnd) + ' fg=[' + [DshRaise]::Title([DshRaise]::GetForegroundWindow()) + ']')

# 3) 投递确认：窗口拉起前页面不在线（delivered=0）时，窗口恢复可见后页面会
#    立即补一轮长轮询取走留队条目；这里再补投几次直到有页面被唤醒（服务端
#    对 3s 内同会话的重复投递只唤醒、不重复入队），超时则留证便于排查。
if ($script:focusUrl -ne '' -and $script:delivered -le 0) {
  for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Milliseconds 250
    $d = Send-Focus
    if ($d -gt 0) { $script:delivered = $d; break }
  }
  Write-Probe ('focus re-post delivered=' + $script:delivered)
}