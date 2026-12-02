@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
title Muse Publish - Build Windows Installer
pushd "%~dp0"
if errorlevel 1 goto folder_error
set "MUSE_PROJECT_ROOT=%CD%"
set "MUSE_BUILD_LOG=%CD%\build_all.log"
set "MUSE_STEP=Project files"
> "%MUSE_BUILD_LOG%" echo Muse Publish V7 build started: %DATE% %TIME%
if not exist "package-lock.json" goto failed
if not exist "scripts\prepare-node.ps1" goto failed
if not exist ".tools" mkdir ".tools"
set "ELECTRON_RUN_AS_NODE="
set "ELECTRON_SKIP_BINARY_DOWNLOAD="
set "ELECTRON_INSTALL_PLATFORM=win32"
set "ELECTRON_INSTALL_ARCH=x64"
if not defined CSC_LINK if not defined WIN_CSC_LINK set "CSC_IDENTITY_AUTO_DISCOVERY=false"

set "MUSE_POWERSHELL=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "MUSE_STEP=Node.js preparation"
echo [1/7] Preparing Node.js. Details: build_all.log
"%MUSE_POWERSHELL%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "scripts\prepare-node.ps1" -ProjectRoot "%MUSE_PROJECT_ROOT%" -ResultFile "%MUSE_PROJECT_ROOT%\.tools\node-directory.txt" >> "%MUSE_BUILD_LOG%" 2>&1
if errorlevel 1 goto failed
set "MUSE_NODE_DIRECTORY="
set /p "MUSE_NODE_DIRECTORY=" < ".tools\node-directory.txt"
set "MUSE_NODE=%MUSE_NODE_DIRECTORY%\node.exe"
set "MUSE_NPM=%MUSE_NODE_DIRECTORY%\node_modules\npm\bin\npm-cli.js"
set "PATH=%MUSE_NODE_DIRECTORY%;%PATH%"
if not exist "%MUSE_NODE%" goto failed
if not exist "%MUSE_NPM%" goto failed

set "MUSE_STEP=Locked dependency installation"
echo [2/7] Installing locked dependencies. The first build needs internet.
"%MUSE_NODE%" "%MUSE_NPM%" ci --ignore-scripts --include=dev --include=optional --no-fund --no-audit --progress=false >> "%MUSE_BUILD_LOG%" 2>&1
if errorlevel 1 goto failed

set "MUSE_STEP=Electron and build tools"
echo [3/7] Preparing Electron desktop runtime and build tools.
"%MUSE_NODE%" "scripts\prepare-tools.cjs" >> "%MUSE_BUILD_LOG%" 2>&1
if errorlevel 1 goto failed

set "MUSE_STEP=Offline interface bundle"
echo [4/7] Building the local desktop interface.
"%MUSE_NODE%" "scripts\build-renderer.cjs" >> "%MUSE_BUILD_LOG%" 2>&1
if errorlevel 1 goto failed

set "MUSE_STEP=Build files and SQLite self-check"
echo [5/7] Checking build files and local data persistence.
"%MUSE_NODE%" "scripts\check.cjs" >> "%MUSE_BUILD_LOG%" 2>&1
if errorlevel 1 goto failed
"%MUSE_NODE%" "scripts\selftest.cjs" >> "%MUSE_BUILD_LOG%" 2>&1
if errorlevel 1 goto failed

set "MUSE_STEP=Windows installer packaging"
echo [6/7] Creating the installable EXE. Details: build_all.log
"%MUSE_NODE%" "node_modules\electron-builder\out\cli\cli.js" --win nsis --x64 >> "%MUSE_BUILD_LOG%" 2>&1
if errorlevel 1 goto failed

set "MUSE_STEP=Packaged desktop launch check"
echo [7/7] Opening the packaged app for an isolated desktop self-check.
"%MUSE_NODE%" "scripts\smoke-packaged.cjs" >> "%MUSE_BUILD_LOG%" 2>&1
if errorlevel 1 goto failed

echo.
echo BUILD SUCCEEDED.
echo Installer folder: "%MUSE_PROJECT_ROOT%\release"
echo Install file: MusePublish-Setup-*.exe
echo Build log: "%MUSE_BUILD_LOG%"
echo The full developer tests are separate: test_all.bat
start "" "%SystemRoot%\explorer.exe" "%MUSE_PROJECT_ROOT%\release"
popd
pause
exit /b 0

:failed
echo.
echo BUILD FAILED: %MUSE_STEP%
echo Full log: "%MUSE_BUILD_LOG%"
echo Please send build_all.log if you need help.
echo.
"%MUSE_POWERSHELL%" -NoLogo -NoProfile -Command "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); Get-Content -LiteralPath $env:MUSE_BUILD_LOG -Tail 35 -Encoding UTF8" 2>nul
popd
pause
exit /b 1

:folder_error
echo Could not open the project folder. Extract the complete ZIP to a writable folder first.
pause
exit /b 1
