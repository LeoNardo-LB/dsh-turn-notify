' dsh-turn-notify: windowless first hop after a toast click.
'
' wscript.exe is a GUI-subsystem host (no console window) and gets going in
' ~100-150ms, so everything the user actually waits for happens here rather than
' in PowerShell (whose startup + Add-Type compile costs 0.6-0.9s per click):
'   1) POST /turn-notify/focus in-process (MSXML) -> the open desktop page
'      switches to the target session within ~0.2s of the click;
'   2) one light-weight raise: ALT unlock + WshShell.AppActivate (a visible but
'      fully covered window reaches the foreground in ~100ms);
'   3) AppActivate cannot see a hidden window (it returns False): the window sits
'      in the tray -> let Electron show it itself (dsh://open), then raise as soon
'      as it becomes activatable. dsh://open is only used while the app process
'      exists, so a stale toast never launches the app;
'   4) finally start focus-raise.ps1 (robust raise + delivery confirmation): the
'      safety net for foreground-lock / notification-center flyout cases. When
'      step 2 already succeeded it just idempotently raises once more.
' Every step runs under On Error Resume Next: nothing may ever pop up a WSH
' error dialog (the registered command also passes //B).
' Log: %TEMP%\dsh-focus-raise.log (same file and format as focus-raise.ps1).
' Test hooks (environment): DSH_FOCUS_TITLE=title fragment,
' DSH_FOCUS_IMAGE=process image name, DSH_FOCUS_LOG=log path,
' DSH_FOCUS_SKIP_PS=1 (do not start the script chain).
Option Explicit
Dim sh, fso, url, here, port, session, delivered, needle, image, logPath, activated, psUrl
Dim t, ms, tail, parts, pair, k, v, p, bare, i, ps, cmd, tries
On Error Resume Next
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
url = ""
If WScript.Arguments.Count > 0 Then url = WScript.Arguments(0)
here = fso.GetParentFolderName(WScript.ScriptFullName)
logPath = sh.Environment("PROCESS")("DSH_FOCUS_LOG")
If logPath = "" Then logPath = sh.ExpandEnvironmentStrings("%TEMP%") & "\dsh-focus-raise.log"
Log "vbs start url=" & url

' Target: dshfocus://focus?port=<port>&session=<id> (query form) or
' dshfocus://focus/<port>/<session> (path form, what the plugin uses today).
port = ""
session = ""
p = InStr(url, "?")
If p > 0 Then
  tail = Mid(url, p + 1)
  p = InStr(tail, "#")
  If p > 0 Then tail = Left(tail, p - 1)
  parts = Split(tail, "&")
  For Each pair In parts
    k = pair
    v = ""
    p = InStr(pair, "=")
    If p > 0 Then
      k = Left(pair, p - 1)
      v = Mid(pair, p + 1)
    End If
    If LCase(k) = "port" Then port = v
    If LCase(k) = "session" Then session = v
  Next
End If
If port = "" Then
  bare = url
  p = InStr(bare, "?")
  If p > 0 Then bare = Left(bare, p - 1)
  p = InStr(bare, "#")
  If p > 0 Then bare = Left(bare, p - 1)
  p = InStr(bare, "://")
  If p > 0 Then bare = Mid(bare, p + 3)
  Do While Left(bare, 1) = "/"
    bare = Mid(bare, 2)
  Loop
  parts = Split(bare, "/")
  If UBound(parts) >= 2 Then
    If LCase(parts(0)) = "focus" Then
      port = parts(1)
      session = parts(2)
    End If
  End If
End If

' 1) deliver the focus entry right away
delivered = -1
If IsTarget(port, session) Then delivered = PostFocus(port, session)
Log "vbs focus posted delivered=" & delivered

needle = sh.Environment("PROCESS")("DSH_FOCUS_TITLE")
If needle = "" Then needle = "DeepSeek Harness"
image = sh.Environment("PROCESS")("DSH_FOCUS_IMAGE")
If image = "" Then image = "DeepSeek Harness.exe"

' 2) light-weight raise: ALT press+release unlocks the foreground lock (same
'    trick as keybd_event in the ps1), then activate by window title.
sh.SendKeys "%"
activated = False
activated = Activate(needle)
Log "vbs activate=" & activated

' 3) hidden in the tray: AppActivate cannot see it. Only Electron can show the
'    window properly (a raw Win32 ShowWindow leaves the renderer "hidden" =
'    frozen window), so hand it over to dsh://open and raise as soon as possible.
If Not activated Then
  tries = 12
  If ProcessRunning(image) Then
    ' the host spawns us with ELECTRON_RUN_AS_NODE=1; without clearing it the
    ' protocol launch would run Electron as plain Node and no window would show
    sh.Environment("PROCESS").Remove "ELECTRON_RUN_AS_NODE"
    sh.Environment("PROCESS").Remove "ELECTRON_NO_ATTACH_CONSOLE"
    sh.Run "dsh://open", 0, False
    tries = 40
  End If
  ' raise as soon as the window becomes activatable (Electron shows it in a
  ' few hundred ms); bounded, so the script chain below is never held back long
  For i = 1 To tries
    WScript.Sleep 50
    If Activate(needle) Then
      activated = True
      Exit For
    End If
  Next
  Log "vbs after tray path activate=" & activated
End If

' 4) robust raise + delivery confirmation (also the fallback if step 2 failed)
If sh.Environment("PROCESS")("DSH_FOCUS_SKIP_PS") <> "1" Then
  psUrl = url
  If delivered >= 0 Then
    If InStr(url, "?") > 0 Then
      psUrl = url & "&vbs=" & delivered
    Else
      psUrl = url & "?vbs=" & delivered
    End If
  End If
  ps = sh.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
  cmd = """" & ps & """ -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & here & "\focus-raise.ps1"" """ & psUrl & """"
  ' Run(..., 0) creates the child console with a hidden show style: no window
  sh.Run cmd, 0, False
  Log "vbs ps url=" & psUrl
End If

Function IsTarget(p2, s2)
  Dim re
  IsTarget = False
  On Error Resume Next
  Set re = New RegExp
  re.Pattern = "^[0-9]{1,5}$"
  If Not re.Test(p2) Then Exit Function
  re.Pattern = "^[A-Za-z0-9_-]{1,80}$"
  IsTarget = re.Test(s2)
End Function

' delivered = number of page long-polls woken (0 = page offline, entry queued);
' 1 = legacy host answering 204 without a receipt; -1 = host unreachable.
Function PostFocus(p2, s2)
  Dim http, r, re, m
  PostFocus = -1
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  If Err.Number <> 0 Then
    Err.Clear
    Set http = CreateObject("MSXML2.XMLHTTP.6.0")
  End If
  If Err.Number <> 0 Then
    Err.Clear
    Exit Function
  End If
  http.setTimeouts 1000, 1000, 2000, 2000
  If Err.Number <> 0 Then Err.Clear
  http.open "POST", "http://127.0.0.1:" & p2 & "/turn-notify/focus", False
  If Err.Number <> 0 Then
    Err.Clear
    Exit Function
  End If
  http.setRequestHeader "content-type", "application/json"
  http.send "{""sessionId"":""" & s2 & """}"
  If Err.Number <> 0 Then
    Err.Clear
    Exit Function
  End If
  r = ""
  r = CStr(http.responseText)
  If Err.Number <> 0 Then Err.Clear
  Set re = New RegExp
  re.Pattern = """delivered""\s*:\s*(\d+)"
  Set m = re.Execute(r)
  If m.Count > 0 Then
    PostFocus = CInt(m(0).SubMatches(0))
  ElseIf http.status >= 200 And http.status < 300 Then
    PostFocus = 1
  End If
End Function

Function Activate(title)
  Activate = False
  On Error Resume Next
  Activate = sh.AppActivate(title)
End Function

' In-process WMI query: spawning tasklist would cost ~1s (and WshShell.Exec
' would flash a console window).
Function ProcessRunning(imageName)
  Dim wmi, procs
  ProcessRunning = False
  On Error Resume Next
  Set wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\.\root\cimv2")
  If Err.Number <> 0 Then
    Err.Clear
    Exit Function
  End If
  Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name = '" & imageName & "'")
  If Err.Number <> 0 Then
    Err.Clear
    Exit Function
  End If
  ProcessRunning = (procs.Count > 0)
End Function

Sub Log(msg)
  Dim ts, s
  On Error Resume Next
  s = Now
  If Timer < 0 Then
    ms = Int(((Timer + 86400) - Int(Timer + 86400)) * 1000)
  Else
    ms = Int((Timer - Int(Timer)) * 1000)
  End If
  t = Right("0" & Hour(s), 2) & ":" & Right("0" & Minute(s), 2) & ":" & Right("0" & Second(s), 2) & "." & Right("00" & ms, 3)
  Set ts = fso.OpenTextFile(logPath, 8, True)
  ts.WriteLine "[" & t & "] " & msg
  ts.Close
End Sub
