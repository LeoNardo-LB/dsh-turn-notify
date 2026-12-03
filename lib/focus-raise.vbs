' dsh-turn-notify: windowless launcher for focus-raise.ps1.
' wscript.exe is a GUI-subsystem host, and Run(..., 0) creates the child's
' console with a hidden show style (STARTF_USESHOWWINDOW), so no black
' console window appears. "powershell.exe -WindowStyle Hidden" cannot do
' this once Windows Terminal is the default terminal: WT opens its own
' window and keeps it visible until the script exits.
Option Explicit
Dim fso, sh, here, ps, url, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
ps = sh.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
url = ""
If WScript.Arguments.Count > 0 Then url = WScript.Arguments(0)
cmd = """" & ps & """ -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & here & "\focus-raise.ps1"" """ & url & """"
sh.Run cmd, 0, False
