@echo off
REM scripts/wao-cli.cmd
REM Worker-side WAO CLI entry point (TD-90 fix).
REM Points WAO_CLI at this .cmd so workers get a supported node automatically,
REM instead of bare src/cli.js which the Node version guard rejects when the
REM machine default node is unsupported (dogfood r7).
REM Node resolution mirrors scripts/wao-node.cjs: WAO_NODE env, then the
REM nodejs-v22 / nodejs-v24 conventional installs (v22 first).
REM Version support is decided in src/nodeVersionGuard.js only - no rule copies here.

setlocal
if defined WAO_NODE (
  set "NODE_EXE=%WAO_NODE%"
) else if exist "%LOCALAPPDATA%\Programs\nodejs-v22\node.exe" (
  set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs-v22\node.exe"
) else (
  set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs-v24\node.exe"
)
if not exist "%NODE_EXE%" (
  echo WAO requires Node 22 or Node 24 ^>=24.23.0, not found: %NODE_EXE% 1>&2
  echo Install a supported Node or set WAO_NODE env to that node.exe path 1>&2
  exit /b 127
)
"%NODE_EXE%" "%~dp0..\src\cli.js" %*
