' ============================================================
'  Process Stack Workspace — silent launcher
'  Double-click this (or a shortcut to it) to start the app
'  with NO console window. Equivalent to running "npm start"
'  in this folder, but windowless.
' ============================================================
Option Explicit

Dim fso, sh, appDir, exe

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")

' This script lives in the app folder, so derive the app dir from it.
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
exe    = appDir & "\node_modules\electron\dist\electron.exe"

If Not fso.FileExists(exe) Then
    MsgBox "Electron isn't installed yet." & vbCrLf & vbCrLf & _
           "Open this folder in a terminal and run:" & vbCrLf & _
           "    npm install" & vbCrLf & vbCrLf & _
           "Then use this launcher again.", _
           vbExclamation, "Process Stack Workspace"
    WScript.Quit 1
End If

sh.CurrentDirectory = appDir

' Run the bundled Electron with this folder as the app. No console appears
' because wscript.exe (which runs this) has no console of its own.
'   arg 2 = 1  -> the app window opens normally
'   arg 3 = False -> don't wait for it to close
sh.Run """" & exe & """ """ & appDir & """", 1, False
