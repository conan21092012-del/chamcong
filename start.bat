@echo off
cd /d "%~dp0"
echo Dang khoi dong App Cham Cong Nhan Vien Ban Hang (May tinh + Dien thoai)...
echo.
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /i "IPv4"') do (
  for /f "tokens=1" %%b in ("%%a") do (
    echo Truy cap tren dien thoai cung Wi-Fi: http://%%b:8000
  )
)
echo Truy cap tren may tinh nay: http://127.0.0.1:8000
echo.
start "" http://127.0.0.1:8000
.venv\Scripts\uvicorn.exe app:app --host 0.0.0.0 --port 8000
pause
