@echo off
rem `mori ls` etc. from a Mori terminal. The server puts this folder first on PATH and sets
rem MORI_NODE to the program that runs it: node, or Mori.exe in the desktop app
rem (ELECTRON_RUN_AS_NODE makes Electron run as plain node; plain node ignores it).
setlocal
set ELECTRON_RUN_AS_NODE=1
"%MORI_NODE%" "%~dp0..\mori.js" %*
exit /b %ERRORLEVEL%
