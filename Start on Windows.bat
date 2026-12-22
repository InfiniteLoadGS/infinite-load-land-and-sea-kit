@echo off
title Infinite Load Land and Sea Kit
cd /d "%~dp0"
if not exist "tools\serve.mjs" goto notextracted

node --version >nul 2>nul
if not errorlevel 1 (
	node "tools\serve.mjs"
	goto end
)
py -3 --version >nul 2>nul
if not errorlevel 1 (
	py -3 "tools\serve.py"
	goto end
)
python --version >nul 2>nul
if not errorlevel 1 (
	python "tools\serve.py"
	goto end
)

echo.
echo   This needs Node.js, which is free. Install the LTS version from
echo.
echo       https://nodejs.org
echo.
echo   then double-click this file again.
goto end

:notextracted
echo.
echo   Some files are missing. If you opened this from inside the zip,
echo   right-click the zip, choose "Extract All", then try again.

:end
echo.
pause
