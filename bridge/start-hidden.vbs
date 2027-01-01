' Runs the bridge in the background with no window.
Dim fso, sh, dir
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FileExists(dir & "\config.json") Then
  MsgBox "Run start.bat first and fill in your routers.", 48, "NetOne Router Bridge"
  WScript.Quit
End If
sh.CurrentDirectory = dir
sh.Run "node """ & dir & "\router-bridge.js""", 0, False
