@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title 토네이도 - 테스트

echo.
echo ==========================================
echo   핵심 흐름 통합 테스트
echo ==========================================
echo.
echo   테스트는 실행할 때마다 메모리 안의 임시 데이터베이스를 새로 만들어 씁니다.
echo   미리보기 데이터(.pglite)는 건드리지 않습니다.
echo.

call "%~dp0tools\ensure-deps.bat"
if errorlevel 1 (
  pause
  exit /b 1
)

call npm test
set TESTRESULT=%errorlevel%

echo.
if "%TESTRESULT%"=="0" (
  echo [완료] 모든 테스트를 통과했습니다.
) else (
  echo [실패] 실패한 테스트가 있습니다. 위 로그를 확인해 주세요.
)
echo.
pause
endlocal
