@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title 도네이도 - 테스트 더미 데이터 정리

echo.
echo ==========================================
echo   테스트 더미 데이터 정리 (배포 전 필수)
echo ==========================================
echo.
echo   demo- 로 시작하는 더미 크리에이터 · 상품을 모두 지웁니다.
echo   실제 데이터는 건드리지 않습니다.
echo.
echo   대상: 1_미리보기실행.bat 이 쓰는 내장 데이터베이스(.pglite) — 화면에 보이는 데이터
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

node tools\preview-db-run.mjs scripts\demo-data.ts clean
if errorlevel 1 (
  echo.
  echo [실패] 정리하지 못했습니다. 위 안내를 확인해 주세요.
  pause
  exit /b 1
)
echo.
echo 정리했습니다.
echo [중요] .env 의 DEMO_DATA 가 true 면 미리보기를 다시 켤 때 더미가 다시 들어갑니다.
echo        더미를 계속 빼 두려면 .env 의 DEMO_DATA 를 false 로 바꿔 주세요.
pause
