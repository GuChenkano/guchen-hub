@echo off
setlocal DisableDelayedExpansion
set "NODE_DEBUG="
set "NODE_OPTIONS="
set "HUB_WRAPPER_NODE=%HUB_NODE_BIN%"
if not defined HUB_WRAPPER_NODE for /f "delims=" %%I in ('node "%~dp0..\..\dist\control-plane\env.js" --node-bin') do set "HUB_WRAPPER_NODE=%%I"
if not defined HUB_WRAPPER_NODE exit /b 10
"%HUB_WRAPPER_NODE%" "%~dp0..\..\dist\tools\lane-launcher.js" foreground %*
exit /b %errorlevel%
