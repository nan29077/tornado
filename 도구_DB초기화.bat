@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title 토네이도 - 데이터베이스 초기화

echo.
echo ==========================================
echo   미리보기 데이터베이스 초기화 + 시드
echo ==========================================
echo.
echo   1_미리보기실행.bat 이 쓰는 내장 데이터베이스(.pglite)를 처음 상태로 되돌립니다.
echo   기존 데이터는 지우지 않고 .pglite.backup-날짜시각 폴더로 옮겨 둡니다.
echo   먼저 3_서버종료.bat 으로 서버를 꺼 주세요.
echo.
set /p CONFIRM="계속하려면 Y 를 입력하세요: "
if /i not "%CONFIRM%"=="Y" (
  echo 취소했습니다.
  pause
  exit /b 0
)

call "%~dp0tools\ensure-deps.bat"
if errorlevel 1 (
  pause
  exit /b 1
)

node tools\preview-db-reset.mjs
if errorlevel 1 (
  echo.
  echo [오류] 초기화하지 못했습니다. 위 안내를 확인해 주세요.
  pause
  exit /b 1
)

echo.
echo 이제 1_미리보기실행.bat 을 실행하면 새 데이터베이스로 시작합니다.
echo.
pause
exit /b 0
