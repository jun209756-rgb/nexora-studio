@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
title Muse Publish V7 - Full Developer Tests
pushd "%~dp0"
if errorlevel 1 goto folder_error
set "MUSE_PROJECT_ROOT=%CD%"
set "MUSE_TEST_LOG=%CD%\test_all.log"
> "%MUSE_TEST_LOG%" echo Muse Publish V7 full tests started: %DATE% %TIME%
if not exist ".tools" mkdir ".tools"
set "MUSE_POWERSHELL=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
"%MUSE_POWERSHELL%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "scripts\prepare-node.ps1" -ProjectRoot "%MUSE_PROJECT_ROOT%" -ResultFile "%MUSE_PROJECT_ROOT%\.tools\node-directory.txt" >> "%MUSE_TEST_LOG%" 2>&1
if errorlevel 1 goto failed
set "MUSE_NODE_DIRECTORY="
set /p "MUSE_NODE_DIRECTORY=" < ".tools\node-directory.txt"
set "MUSE_NODE=%MUSE_NODE_DIRECTORY%\node.exe"
set "MUSE_NPM=%MUSE_NODE_DIRECTORY%\node_modules\npm\bin\npm-cli.js"
set "PATH=%MUSE_NODE_DIRECTORY%;%PATH%"
if exist "node_modules\sql.js\package.json" goto run_tests
echo Installing locked dependencies for the developer tests...
"%MUSE_NODE%" "%MUSE_NPM%" ci --ignore-scripts --include=dev --include=optional --no-fund --no-audit --progress=false >> "%MUSE_TEST_LOG%" 2>&1
if errorlevel 1 goto failed

:run_tests
echo Running all developer tests. Details: test_all.log
"%MUSE_NODE%" "%MUSE_NPM%" test >> "%MUSE_TEST_LOG%" 2>&1
if errorlevel 1 goto failed
echo.
echo ALL DEVELOPER TESTS PASSED.
echo Log: "%MUSE_TEST_LOG%"
"%MUSE_POWERSHELL%" -NoLogo -NoProfile -Command "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); Get-Content -LiteralPath $env:MUSE_TEST_LOG -Tail 12 -Encoding UTF8" 2>nul
popd
pause
exit /b 0

:failed
echo.
echo DEVELOPER TESTS FAILED. Send test_all.log for diagnosis.
"%MUSE_POWERSHELL%" -NoLogo -NoProfile -Command "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); Get-Content -LiteralPath $env:MUSE_TEST_LOG -Tail 45 -Encoding UTF8" 2>nul
popd
pause
exit /b 1

:folder_error
echo Could not open the project folder. Extract the complete ZIP first.
pause
exit /b 1
