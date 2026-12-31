' يشغّل الجسر في الخلفية من غير نافذة.
Dim fso, sh, dir
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FileExists(dir & "\config.json") Then
  MsgBox "لازم تعمل الإعداد الأول:" & vbCrLf & "افتح start.bat واملأ بيانات الراوترات.", 48, "جسر المايكروتك"
  WScript.Quit
End If
sh.CurrentDirectory = dir
sh.Run "node """ & dir & "\router-bridge.js""", 0, False
