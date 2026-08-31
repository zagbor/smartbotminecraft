@echo off
rem Launcher for the Windows scheduled task "MindcraftStack".
rem CD to the project dir so relative paths resolve, then run the stack.
cd /d "%~dp0"
"C:\Program Files\nodejs\node.exe" start_stack.mjs >> "logs\stack-launcher.log" 2>&1