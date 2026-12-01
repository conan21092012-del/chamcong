# SalesTime — App Chấm Công Nhân Viên Bán Hàng

Ứng dụng web chấm công và tính lương + hoa hồng doanh số cho nhân viên bán hàng, lưu trữ dữ liệu bền vững bằng **SQLite** (`data/attendance.db`).

## Tính năng chính
- **Chấm công Check-in / Check-out**:
  - Hỗ trợ lấy vị trí GPS thực tế (hoặc giả lập tọa độ tại cửa hàng khi thử nghiệm trên máy tính) và tính khoảng cách tới điểm bán.
  - Hỗ trợ chụp ảnh Selfie xác thực qua Camera trình duyệt.
  - Tự động tính đi muộn, về sớm, số giờ làm việc và giờ tăng ca.
  - **Đặc thù bán hàng**: Khi Check-out cuối ca, nhân viên nhập trực tiếp **Doanh số bán hàng (VNĐ)** và **Số đơn hàng chốt**.
- **Tổng quan (Dashboard)**: Theo dõi số nhân viên đang trong ca, đi muộn, doanh số ngày và lũy kế tháng.
- **Bảng công & Điều chỉnh**: Lọc lịch sử chấm công theo tháng, ngày, cửa hàng, nhân viên, trạng thái; Quản lý có thể xem ảnh chấm công, sửa giờ công và **Xuất Excel (.xlsx)**.
- **Bảng lương & Hoa hồng**: Tự động tính lương giờ công, tăng ca (x1.5), hoa hồng theo % doanh số, phụ cấp, thưởng tháng, khấu trừ đi muộn và **Xuất Excel (.xlsx)** nhiều sheet.
- **Đơn từ & Phê duyệt**: Nhân viên gửi đơn xin nghỉ phép / giải trình đi muộn / bổ sung công; Quản lý duyệt hoặc từ chối.
- **Quản lý Nhân sự, Cửa hàng & Ca làm việc**: Thêm/sửa nhân viên, phân ca, thiết lập lương cơ bản và % hoa hồng, thêm cửa hàng mới.

## Cách chạy ứng dụng (Máy tính + Điện thoại)
Nhấn đúp vào `start.bat` hoặc chạy lệnh:

```powershell
.\.venv\Scripts\uvicorn.exe app:app --host 0.0.0.0 --port 8000
```

- **Trên máy tính**: mở http://127.0.0.1:8000
- **Trên điện thoại (cùng mạng Wi-Fi)**: mở địa chỉ LAN hiển thị trong cửa sổ `start.bat` hoặc trong tab **Nhân sự & Ca** của Quản lý (ví dụ `http://192.168.1.24:8000`), sau đó chọn **"Thêm vào màn hình chính"** (Add to Home Screen) trên Chrome/Safari để dùng như ứng dụng di động (PWA).
- **Lưu ý tường lửa Windows**: Nếu điện thoại cùng Wi-Fi không vào được cổng `8000`, hãy cho phép Python/cổng `8000` qua Windows Defender Firewall.

## Tài khoản mẫu (tạo sẵn trong SQLite)
- **Quản lý**: `QL001` — PIN: `9999`
- **Nhân viên bán hàng**: `NV001`, `NV002`, `NV003`, `NV004` — PIN: `1234`
