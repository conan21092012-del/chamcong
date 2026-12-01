import base64
import hashlib
import hmac
import io
import json
import os
import secrets
import socket
import sqlite3
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

from fastapi import Depends, FastAPI, Header, HTTPException, Query, status
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from pydantic import BaseModel, Field

import db

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
SESSION_SECRET = os.environ.get("APP_SESSION_SECRET", "sales-attendance-secret-key-2026")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    db.init_db()
    yield


app = FastAPI(title="App Chấm Công Nhân Viên Bán Hàng", version="1.0.0", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
app.mount("/css", StaticFiles(directory=STATIC_DIR / "css"), name="css")
app.mount("/js", StaticFiles(directory=STATIC_DIR / "js"), name="js")


# -------------------- Auth Helpers --------------------

def create_session_token(emp_id: int, role: str) -> str:
    exp = int((datetime.now() + timedelta(days=7)).timestamp())
    payload = f"{emp_id}:{role}:{exp}"
    sig = hmac.new(SESSION_SECRET.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    raw = f"{payload}:{sig}".encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii")


def parse_session_token(token: str) -> Optional[Dict[str, Any]]:
    try:
        decoded = base64.urlsafe_b64decode(token.encode("ascii")).decode("utf-8")
        emp_id_s, role, exp_s, sig = decoded.split(":", 3)
        payload = f"{emp_id_s}:{role}:{exp_s}"
        expected = hmac.new(SESSION_SECRET.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected):
            return None
        if int(exp_s) < int(datetime.now().timestamp()):
            return None
        return {"id": int(emp_id_s), "role": role}
    except Exception:
        return None


def get_current_user(authorization: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Vui lòng đăng nhập")
    token = authorization[7:].strip()
    parsed = parse_session_token(token)
    if not parsed:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Phiên đăng nhập không hợp lệ hoặc đã hết hạn")
    conn = db.get_connection()
    try:
        row = conn.execute(
            """
            SELECT e.id, e.emp_code, e.full_name, e.phone, e.email, e.role,
                   e.store_id, e.default_shift_id, e.base_salary, e.commission_rate, e.status,
                   s.name AS store_name, s.code AS store_code,
                   sh.name AS shift_name, sh.start_time AS shift_start, sh.end_time AS shift_end
            FROM employees e
            LEFT JOIN stores s ON s.id = e.store_id
            LEFT JOIN shifts sh ON sh.id = e.default_shift_id
            WHERE e.id = ?
            """,
            (parsed["id"],),
        ).fetchone()
        if not row or row["status"] != "active":
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Tài khoản không tồn tại hoặc đã bị khóa")
        return dict(row)
    finally:
        conn.close()


def require_manager(user: Dict[str, Any] = Depends(get_current_user)) -> Dict[str, Any]:
    if user["role"] != "manager":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Chỉ quản lý mới có quyền thực hiện thao tác này")
    return user


# -------------------- Pydantic Models --------------------

class LoginPayload(BaseModel):
    emp_code: str = Field(..., min_length=2)
    pin: str = Field(..., min_length=4, max_length=12)


class CheckInPayload(BaseModel):
    shift_id: int
    store_id: int
    lat: Optional[float] = None
    lng: Optional[float] = None
    note: str = ""
    photo: str = ""


class CheckOutPayload(BaseModel):
    attendance_id: Optional[int] = None
    lat: Optional[float] = None
    lng: Optional[float] = None
    note: str = ""
    photo: str = ""
    daily_sales: int = Field(default=0, ge=0)
    orders_count: int = Field(default=0, ge=0)


class AttendanceAdjustPayload(BaseModel):
    check_in_time: Optional[str] = None
    check_out_time: Optional[str] = None
    daily_sales: Optional[int] = Field(default=None, ge=0)
    orders_count: Optional[int] = Field(default=None, ge=0)
    status: Optional[str] = Field(default=None, pattern="^(present|late|early_leave|late_and_early|on_leave|absent)$")
    check_out_note: Optional[str] = None
    approved: Optional[int] = Field(default=None, ge=0, le=1)


class EmployeeCreatePayload(BaseModel):
    emp_code: str = Field(..., min_length=2, max_length=20)
    full_name: str = Field(..., min_length=2, max_length=100)
    phone: str = ""
    email: str = ""
    role: str = Field(default="staff", pattern="^(staff|manager)$")
    pin: str = Field(default="1234", min_length=4, max_length=12)
    store_id: int
    default_shift_id: int
    base_salary: int = Field(default=7000000, ge=0)
    allowance: int = Field(default=0, ge=0)
    commission_rate: float = Field(default=2.0, ge=0.0, le=50.0)


class EmployeeUpdatePayload(BaseModel):
    full_name: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    role: Optional[str] = Field(default=None, pattern="^(staff|manager)$")
    pin: Optional[str] = Field(default=None, min_length=4, max_length=12)
    store_id: Optional[int] = None
    default_shift_id: Optional[int] = None
    base_salary: Optional[int] = Field(default=None, ge=0)
    allowance: Optional[int] = Field(default=None, ge=0)
    commission_rate: Optional[float] = Field(default=None, ge=0.0, le=50.0)
    status: Optional[str] = Field(default=None, pattern="^(active|inactive)$")


class BonusCreatePayload(BaseModel):
    employee_id: int
    bonus_month: str = Field(..., pattern=r"^\d{4}-\d{2}$")
    amount: int = Field(..., gt=0)
    reason: str = Field(..., min_length=2, max_length=300)


class StorePayload(BaseModel):
    code: str = Field(..., min_length=2, max_length=20)
    name: str = Field(..., min_length=2, max_length=100)
    address: str = Field(..., min_length=2, max_length=255)
    lat: float
    lng: float
    radius_m: int = Field(default=250, ge=50, le=5000)


class StoreUpdatePayload(BaseModel):
    code: Optional[str] = Field(default=None, min_length=2, max_length=20)
    name: Optional[str] = Field(default=None, min_length=2, max_length=100)
    address: Optional[str] = Field(default=None, min_length=2, max_length=255)
    lat: Optional[float] = None
    lng: Optional[float] = None
    radius_m: Optional[int] = Field(default=None, ge=50, le=5000)


class ShiftPayload(BaseModel):
    code: str = Field(..., min_length=2, max_length=20)
    name: str = Field(..., min_length=2, max_length=100)
    start_time: str = Field(..., pattern=r"^\d{2}:\d{2}$")
    end_time: str = Field(..., pattern=r"^\d{2}:\d{2}$")
    grace_minutes: int = Field(default=10, ge=0, le=120)
    standard_hours: float = Field(default=4.0, gt=0, le=24)


class ShiftUpdatePayload(BaseModel):
    code: Optional[str] = Field(default=None, min_length=2, max_length=20)
    name: Optional[str] = Field(default=None, min_length=2, max_length=100)
    start_time: Optional[str] = Field(default=None, pattern=r"^\d{2}:\d{2}$")
    end_time: Optional[str] = Field(default=None, pattern=r"^\d{2}:\d{2}$")
    grace_minutes: Optional[int] = Field(default=None, ge=0, le=120)
    standard_hours: Optional[float] = Field(default=None, gt=0, le=24)


class LeaveRequestPayload(BaseModel):
    request_type: str = Field(..., pattern="^(leave|late_explain|missed_punch)$")
    target_date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    shift_id: Optional[int] = None
    reason: str = Field(..., min_length=3, max_length=500)


class LeaveReviewPayload(BaseModel):
    status: str = Field(..., pattern="^(approved|rejected)$")
    review_note: str = ""


# -------------------- Helper Calculations --------------------

def compute_attendance_metrics(
    work_date: str,
    shift_start: str,
    shift_end: str,
    grace_minutes: int,
    standard_hours: float,
    check_in_iso: Optional[str],
    check_out_iso: Optional[str],
) -> Dict[str, Any]:
    sh_start_dt = datetime.strptime(f"{work_date} {shift_start}", "%Y-%m-%d %H:%M")
    sh_end_dt = datetime.strptime(f"{work_date} {shift_end}", "%Y-%m-%d %H:%M")
    if sh_end_dt <= sh_start_dt:
        sh_end_dt += timedelta(days=1)

    late_minutes = 0
    early_leave_minutes = 0
    work_hours = 0.0
    overtime_hours = 0.0

    ci_dt = datetime.fromisoformat(check_in_iso) if check_in_iso else None
    co_dt = datetime.fromisoformat(check_out_iso) if check_out_iso else None

    if ci_dt:
        diff_min = int((ci_dt - sh_start_dt).total_seconds() // 60)
        if diff_min > grace_minutes:
            late_minutes = diff_min

    if co_dt:
        early_diff = int((sh_end_dt - co_dt).total_seconds() // 60)
        if early_diff > 5:
            early_leave_minutes = early_diff

    if ci_dt and co_dt and co_dt > ci_dt:
        work_hours = round((co_dt - ci_dt).total_seconds() / 3600.0, 2)
        overtime_hours = round(max(0.0, work_hours - standard_hours), 2)

    if late_minutes > 0 and early_leave_minutes > 0:
        att_status = "late_and_early"
    elif late_minutes > 0:
        att_status = "late"
    elif early_leave_minutes > 0:
        att_status = "early_leave"
    else:
        att_status = "present"

    return {
        "late_minutes": late_minutes,
        "early_leave_minutes": early_leave_minutes,
        "work_hours": work_hours,
        "overtime_hours": overtime_hours,
        "status": att_status,
    }


def build_payroll_rows(conn, month: str, store_id: Optional[int] = None, employee_id: Optional[int] = None) -> List[Dict[str, Any]]:
    emp_sql = """
        SELECT e.id, e.emp_code, e.full_name, e.role, e.base_salary, e.allowance, e.commission_rate,
               s.name AS store_name, sh.name AS default_shift_name
        FROM employees e
        LEFT JOIN stores s ON s.id = e.store_id
        LEFT JOIN shifts sh ON sh.id = e.default_shift_id
        WHERE e.status = 'active'
    """
    params: List[Any] = []
    if store_id:
        emp_sql += " AND e.store_id = ?"
        params.append(store_id)
    if employee_id:
        emp_sql += " AND e.id = ?"
        params.append(employee_id)
    emp_sql += " ORDER BY e.emp_code"

    employees = [dict(r) for r in conn.execute(emp_sql, params).fetchall()]
    rows: List[Dict[str, Any]] = []
    for emp in employees:
        agg = conn.execute(
            """
            SELECT
                COUNT(*) AS total_shifts,
                COUNT(DISTINCT work_date) AS total_days,
                COALESCE(SUM(work_hours), 0) AS total_hours,
                COALESCE(SUM(overtime_hours), 0) AS overtime_hours,
                COALESCE(SUM(CASE WHEN late_minutes > 0 THEN 1 ELSE 0 END), 0) AS late_count,
                COALESCE(SUM(late_minutes), 0) AS total_late_minutes,
                COALESCE(SUM(daily_sales), 0) AS total_sales,
                COALESCE(SUM(orders_count), 0) AS total_orders
            FROM attendance_logs
            WHERE employee_id = ?
              AND substr(work_date, 1, 7) = ?
              AND approved = 1
            """,
            (emp["id"], month),
        ).fetchone()

        total_hours = round(float(agg["total_hours"] or 0), 2)
        overtime_hours = round(float(agg["overtime_hours"] or 0), 2)
        regular_hours = round(max(0.0, total_hours - overtime_hours), 2)
        hourly_rate = emp["base_salary"] / 208.0  # 26 ngày x 8h
        base_pay = round(regular_hours * hourly_rate)
        overtime_pay = round(overtime_hours * hourly_rate * 1.5)
        total_sales = int(agg["total_sales"] or 0)
        commission_pay = round(total_sales * (emp["commission_rate"] / 100.0))
        total_shifts = int(agg["total_shifts"] or 0)
        allowance = int(emp["allowance"] or 0) if total_shifts > 0 else 0
        bonus_row = conn.execute(
            "SELECT COALESCE(SUM(amount), 0) AS total FROM employee_bonuses WHERE employee_id = ? AND bonus_month = ?",
            (emp["id"], month),
        ).fetchone()
        bonus_total = int(bonus_row["total"] or 0)
        late_count = int(agg["late_count"] or 0)
        late_penalty = late_count * 50000
        net_salary = max(0, base_pay + overtime_pay + commission_pay + allowance + bonus_total - late_penalty)

        rows.append(
            {
                "employee_id": emp["id"],
                "emp_code": emp["emp_code"],
                "full_name": emp["full_name"],
                "role": emp["role"],
                "store_name": emp["store_name"],
                "base_salary": emp["base_salary"],
                "allowance": allowance,
                "bonus_total": bonus_total,
                "commission_rate": emp["commission_rate"],
                "total_days": int(agg["total_days"] or 0),
                "total_shifts": int(agg["total_shifts"] or 0),
                "total_hours": total_hours,
                "overtime_hours": overtime_hours,
                "late_count": late_count,
                "total_late_minutes": int(agg["total_late_minutes"] or 0),
                "total_sales": total_sales,
                "total_orders": int(agg["total_orders"] or 0),
                "base_pay": base_pay,
                "overtime_pay": overtime_pay,
                "commission_pay": commission_pay,
                "late_penalty": late_penalty,
                "net_salary": net_salary,
            }
        )
    return rows


# -------------------- Routes --------------------

@app.get("/", include_in_schema=False)
def root_page():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/manifest.json", include_in_schema=False)
def pwa_manifest():
    return FileResponse(STATIC_DIR / "manifest.json", media_type="application/manifest+json")


@app.get("/sw.js", include_in_schema=False)
def pwa_service_worker():
    return FileResponse(STATIC_DIR / "sw.js", media_type="application/javascript")


@app.get("/icon.svg", include_in_schema=False)
def pwa_icon():
    return FileResponse(STATIC_DIR / "icon.svg", media_type="image/svg+xml")


def get_lan_ips() -> List[str]:
    ips: List[str] = []
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("8.8.8.8", 80))
        primary = sock.getsockname()[0]
        sock.close()
        if primary and not primary.startswith("127."):
            ips.append(primary)
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127.") and not ip.startswith("169.254.") and ip not in ips:
                ips.append(ip)
    except Exception:
        pass
    return ips


@app.get("/api/server-info")
def server_info():
    ips = get_lan_ips()
    return {
        "lan_ips": ips,
        "lan_urls": [f"http://{ip}:8000" for ip in ips],
        "local_url": "http://127.0.0.1:8000",
    }


@app.get("/api/health")
def health_check():
    conn = db.get_connection()
    try:
        conn.execute("SELECT 1").fetchone()
        return {"ok": True, "db_path": str(db.DB_PATH), "server_time": datetime.now().isoformat(timespec="seconds")}
    finally:
        conn.close()


@app.get("/api/bootstrap")
def bootstrap_data():
    conn = db.get_connection()
    try:
        stores = [dict(r) for r in conn.execute("SELECT * FROM stores ORDER BY code").fetchall()]
        shifts = [dict(r) for r in conn.execute("SELECT * FROM shifts ORDER BY start_time").fetchall()]
        demo_accounts = [
            dict(r)
            for r in conn.execute(
                """
                SELECT emp_code, full_name, role, s.name AS store_name
                FROM employees e
                LEFT JOIN stores s ON s.id = e.store_id
                WHERE e.status = 'active'
                ORDER BY CASE WHEN role = 'manager' THEN 0 ELSE 1 END, emp_code
                """
            ).fetchall()
        ]
        return {"stores": stores, "shifts": shifts, "accounts": demo_accounts}
    finally:
        conn.close()


@app.post("/api/auth/login")
def login(payload: LoginPayload):
    conn = db.get_connection()
    try:
        row = conn.execute(
            """
            SELECT e.*, s.name AS store_name, s.code AS store_code,
                   sh.name AS shift_name, sh.start_time AS shift_start, sh.end_time AS shift_end
            FROM employees e
            LEFT JOIN stores s ON s.id = e.store_id
            LEFT JOIN shifts sh ON sh.id = e.default_shift_id
            WHERE UPPER(e.emp_code) = UPPER(?)
            """,
            (payload.emp_code.strip(),),
        ).fetchone()
        if not row or not db.verify_pin(payload.pin.strip(), row["pin_hash"]):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Sai mã nhân viên hoặc mã PIN")
        if row["status"] != "active":
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tài khoản nhân viên đang tạm khóa")
        user_dict = dict(row)
        user_dict.pop("pin_hash", None)
        token = create_session_token(row["id"], row["role"])
        return {"token": token, "user": user_dict}
    finally:
        conn.close()


@app.get("/api/me")
def get_me(user: Dict[str, Any] = Depends(get_current_user)):
    return {"user": user}


@app.get("/api/attendance/today")
def get_today_attendance(user: Dict[str, Any] = Depends(get_current_user)):
    today_str = date.today().isoformat()
    conn = db.get_connection()
    try:
        logs = [
            dict(r)
            for r in conn.execute(
                """
                SELECT a.*, sh.name AS shift_name, sh.start_time, sh.end_time,
                       st.name AS store_name, st.radius_m
                FROM attendance_logs a
                JOIN shifts sh ON sh.id = a.shift_id
                JOIN stores st ON st.id = a.store_id
                WHERE a.employee_id = ? AND a.work_date = ?
                ORDER BY a.id DESC
                """,
                (user["id"], today_str),
            ).fetchall()
        ]
        open_log = next((item for item in logs if not item["check_out_time"]), None)
        if not open_log:
            overnight = conn.execute(
                """
                SELECT a.*, sh.name AS shift_name, sh.start_time, sh.end_time,
                       st.name AS store_name, st.radius_m
                FROM attendance_logs a
                JOIN shifts sh ON sh.id = a.shift_id
                JOIN stores st ON st.id = a.store_id
                WHERE a.employee_id = ? AND a.check_out_time IS NULL
                ORDER BY a.id DESC LIMIT 1
                """,
                (user["id"],),
            ).fetchone()
            if overnight:
                open_log = dict(overnight)
        return {"work_date": today_str, "logs": logs, "open_log": open_log}
    finally:
        conn.close()


@app.post("/api/attendance/check-in")
def check_in(payload: CheckInPayload, user: Dict[str, Any] = Depends(get_current_user)):
    now = datetime.now()
    work_date = now.date().isoformat()
    now_iso = now.isoformat(timespec="seconds")

    conn = db.get_connection()
    try:
        shift = conn.execute("SELECT * FROM shifts WHERE id = ?", (payload.shift_id,)).fetchone()
        store = conn.execute("SELECT * FROM stores WHERE id = ?", (payload.store_id,)).fetchone()
        if not shift or not store:
            raise HTTPException(status_code=404, detail="Không tìm thấy ca làm việc hoặc cửa hàng")

        existing = conn.execute(
            "SELECT id, check_in_time FROM attendance_logs WHERE employee_id = ? AND work_date = ? AND shift_id = ?",
            (user["id"], work_date, payload.shift_id),
        ).fetchone()
        if existing:
            raise HTTPException(status_code=400, detail="Bạn đã check-in ca này trong hôm nay rồi")

        if len(payload.photo) > 1_500_000:
            raise HTTPException(status_code=400, detail="Ảnh xác thực quá lớn (tối đa 1.5MB)")

        distance_m = None
        if payload.lat is not None and payload.lng is not None:
            distance_m = db.haversine_meters(payload.lat, payload.lng, store["lat"], store["lng"])

        metrics = compute_attendance_metrics(
            work_date=work_date,
            shift_start=shift["start_time"],
            shift_end=shift["end_time"],
            grace_minutes=shift["grace_minutes"],
            standard_hours=shift["standard_hours"],
            check_in_iso=now_iso,
            check_out_iso=None,
        )

        cursor = conn.execute(
            """
            INSERT INTO attendance_logs (
                employee_id, work_date, shift_id, store_id,
                check_in_time, check_in_lat, check_in_lng, check_in_distance_m,
                check_in_note, check_in_photo,
                status, late_minutes, early_leave_minutes, work_hours, overtime_hours,
                approved, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1, ?)
            """,
            (
                user["id"], work_date, payload.shift_id, payload.store_id,
                now_iso, payload.lat, payload.lng, distance_m,
                payload.note.strip(), payload.photo,
                metrics["status"], metrics["late_minutes"], now_iso,
            ),
        )
        conn.commit()
        created = conn.execute(
            """
            SELECT a.*, sh.name AS shift_name, st.name AS store_name
            FROM attendance_logs a
            JOIN shifts sh ON sh.id = a.shift_id
            JOIN stores st ON st.id = a.store_id
            WHERE a.id = ?
            """,
            (cursor.lastrowid,),
        ).fetchone()
        return {"message": "Check-in thành công", "attendance": dict(created), "outside_geofence": distance_m is not None and distance_m > store["radius_m"]}
    finally:
        conn.close()


@app.post("/api/attendance/check-out")
def check_out(payload: CheckOutPayload, user: Dict[str, Any] = Depends(get_current_user)):
    now = datetime.now()
    now_iso = now.isoformat(timespec="seconds")
    today_str = now.date().isoformat()

    conn = db.get_connection()
    try:
        if payload.attendance_id:
            log = conn.execute(
                "SELECT * FROM attendance_logs WHERE id = ? AND employee_id = ?",
                (payload.attendance_id, user["id"]),
            ).fetchone()
        else:
            log = conn.execute(
                """
                SELECT * FROM attendance_logs
                WHERE employee_id = ? AND check_out_time IS NULL
                ORDER BY id DESC LIMIT 1
                """,
                (user["id"],),
            ).fetchone()

        if not log:
            raise HTTPException(status_code=400, detail="Không tìm thấy lượt check-in đang mở để check-out")
        if log["check_out_time"]:
            raise HTTPException(status_code=400, detail="Ca làm việc này đã check-out rồi")
        if len(payload.photo) > 1_500_000:
            raise HTTPException(status_code=400, detail="Ảnh xác thực quá lớn (tối đa 1.5MB)")

        shift = conn.execute("SELECT * FROM shifts WHERE id = ?", (log["shift_id"],)).fetchone()
        store = conn.execute("SELECT * FROM stores WHERE id = ?", (log["store_id"],)).fetchone()

        distance_m = None
        if payload.lat is not None and payload.lng is not None and store:
            distance_m = db.haversine_meters(payload.lat, payload.lng, store["lat"], store["lng"])

        metrics = compute_attendance_metrics(
            work_date=log["work_date"],
            shift_start=shift["start_time"],
            shift_end=shift["end_time"],
            grace_minutes=shift["grace_minutes"],
            standard_hours=shift["standard_hours"],
            check_in_iso=log["check_in_time"],
            check_out_iso=now_iso,
        )

        conn.execute(
            """
            UPDATE attendance_logs
            SET check_out_time = ?,
                check_out_lat = ?,
                check_out_lng = ?,
                check_out_distance_m = ?,
                check_out_note = ?,
                check_out_photo = ?,
                status = ?,
                late_minutes = ?,
                early_leave_minutes = ?,
                work_hours = ?,
                overtime_hours = ?,
                daily_sales = ?,
                orders_count = ?,
                updated_at = ?
            WHERE id = ?
            """,
            (
                now_iso, payload.lat, payload.lng, distance_m,
                payload.note.strip(), payload.photo,
                metrics["status"], metrics["late_minutes"], metrics["early_leave_minutes"],
                metrics["work_hours"], metrics["overtime_hours"],
                payload.daily_sales, payload.orders_count,
                now_iso, log["id"],
            ),
        )
        conn.commit()
        updated = conn.execute(
            """
            SELECT a.*, sh.name AS shift_name, st.name AS store_name
            FROM attendance_logs a
            JOIN shifts sh ON sh.id = a.shift_id
            JOIN stores st ON st.id = a.store_id
            WHERE a.id = ?
            """,
            (log["id"],),
        ).fetchone()
        return {"message": "Check-out thành công", "attendance": dict(updated)}
    finally:
        conn.close()


XLSX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
STATUS_LABELS_VI = {
    "present": "Đúng giờ",
    "late": "Đi muộn",
    "early_leave": "Về sớm",
    "late_and_early": "Muộn & Về sớm",
    "on_leave": "Nghỉ phép",
    "absent": "Vắng",
}


def build_xlsx_response(sheets: List[Dict[str, Any]], filename: str) -> Response:
    """Build a styled .xlsx Excel workbook from sheet specs and return as HTTP Response."""
    wb = Workbook()
    header_fill = PatternFill(start_color="0F766E", end_color="0F766E", fill_type="solid")
    header_font = Font(name="Calibri", size=11, bold=True, color="FFFFFF")
    total_fill = PatternFill(start_color="ECFDF5", end_color="ECFDF5", fill_type="solid")
    total_font = Font(name="Calibri", size=11, bold=True, color="0F172A")
    body_font = Font(name="Calibri", size=11, color="0F172A")
    thin_side = Side(style="thin", color="CBD5E1")
    border = Border(left=thin_side, right=thin_side, top=thin_side, bottom=thin_side)

    for idx, spec in enumerate(sheets):
        ws = wb.active if idx == 0 else wb.create_sheet(title=spec["title"][:31])
        ws.title = spec["title"][:31]
        headers: Sequence[str] = spec["headers"]
        rows: Sequence[Sequence[Any]] = spec["rows"]
        money_cols = set(spec.get("money_cols", []))
        hours_cols = set(spec.get("hours_cols", []))
        has_total_row = bool(spec.get("has_total_row", False))

        ws.append(list(headers))
        for col_idx in range(1, len(headers) + 1):
            cell = ws.cell(row=1, column=col_idx)
            cell.fill = header_fill
            cell.font = header_font
            cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
            cell.border = border
        ws.row_dimensions[1].height = 26
        ws.freeze_panes = "A2"

        for r_idx, row_vals in enumerate(rows, start=2):
            ws.append(list(row_vals))
            is_total = has_total_row and r_idx == len(rows) + 1
            for col_idx in range(1, len(headers) + 1):
                cell = ws.cell(row=r_idx, column=col_idx)
                cell.font = total_font if is_total else body_font
                if is_total:
                    cell.fill = total_fill
                cell.border = border
                if col_idx in money_cols:
                    cell.number_format = "#,##0"
                    cell.alignment = Alignment(horizontal="right", vertical="center")
                elif col_idx in hours_cols:
                    cell.number_format = "0.00"
                    cell.alignment = Alignment(horizontal="right", vertical="center")
                else:
                    cell.alignment = Alignment(vertical="center")

        for col_idx, header_text in enumerate(headers, start=1):
            max_len = len(str(header_text))
            for r_idx in range(2, len(rows) + 2):
                val = ws.cell(row=r_idx, column=col_idx).value
                if val is not None:
                    val_len = len(f"{val:,.0f}" if col_idx in money_cols and isinstance(val, (int, float)) else str(val))
                    if val_len > max_len:
                        max_len = val_len
            ws.column_dimensions[get_column_letter(col_idx)].width = min(42, max(12, max_len + 4))

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return Response(
        content=buf.getvalue(),
        media_type=XLSX_MEDIA_TYPE,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def query_attendance_logs(
    conn,
    user: Dict[str, Any],
    work_date: Optional[str] = None,
    month: Optional[str] = None,
    employee_id: Optional[int] = None,
    store_id: Optional[int] = None,
    status_filter: Optional[str] = None,
    limit: int = 200,
    include_photos: bool = True,
) -> List[Dict[str, Any]]:
    photo_cols = (
        """
                   CASE WHEN length(a.check_in_photo) > 0 THEN 1 ELSE 0 END AS has_in_photo,
                   a.check_in_photo,
                   CASE WHEN length(a.check_out_photo) > 0 THEN 1 ELSE 0 END AS has_out_photo,
                   a.check_out_photo,
        """
        if include_photos
        else ""
    )
    sql = f"""
        SELECT a.id, a.employee_id, e.emp_code, e.full_name, e.role,
               a.work_date, a.shift_id, sh.name AS shift_name, sh.start_time, sh.end_time,
               a.store_id, st.name AS store_name, st.radius_m,
               a.check_in_time, a.check_in_distance_m, a.check_in_note,
               a.check_out_time, a.check_out_distance_m, a.check_out_note,
               {photo_cols}
               a.status, a.late_minutes, a.early_leave_minutes,
               a.work_hours, a.overtime_hours, a.daily_sales, a.orders_count,
               a.approved, a.updated_at
        FROM attendance_logs a
        JOIN employees e ON e.id = a.employee_id
        JOIN shifts sh ON sh.id = a.shift_id
        JOIN stores st ON st.id = a.store_id
        WHERE 1=1
    """
    params: List[Any] = []
    if user["role"] != "manager":
        sql += " AND a.employee_id = ?"
        params.append(user["id"])
    elif employee_id:
        sql += " AND a.employee_id = ?"
        params.append(employee_id)

    if work_date:
        sql += " AND a.work_date = ?"
        params.append(work_date)
    elif month:
        sql += " AND substr(a.work_date, 1, 7) = ?"
        params.append(month)

    if store_id:
        sql += " AND a.store_id = ?"
        params.append(store_id)
    if status_filter:
        sql += " AND a.status = ?"
        params.append(status_filter)

    sql += " ORDER BY a.work_date DESC, a.check_in_time DESC LIMIT ?"
    params.append(limit)
    return [dict(r) for r in conn.execute(sql, params).fetchall()]


def attendance_rows_for_xlsx(logs: List[Dict[str, Any]]) -> List[List[Any]]:
    def fmt_time_part(iso_val: Optional[str]) -> str:
        if not iso_val:
            return ""
        return iso_val[11:19] if len(iso_val) >= 19 else iso_val

    out: List[List[Any]] = []
    for l in logs:
        out.append([
            l["work_date"],
            l["emp_code"],
            l["full_name"],
            l["store_name"],
            f"{l['shift_name']} ({l['start_time']}-{l['end_time']})",
            fmt_time_part(l["check_in_time"]),
            l["check_in_distance_m"] if l["check_in_distance_m"] is not None else "",
            fmt_time_part(l["check_out_time"]),
            l["late_minutes"],
            l["early_leave_minutes"],
            float(l["work_hours"] or 0),
            float(l["overtime_hours"] or 0),
            int(l["daily_sales"] or 0),
            int(l["orders_count"] or 0),
            STATUS_LABELS_VI.get(l["status"], l["status"]),
            "Đã duyệt" if l["approved"] else "Không duyệt",
            l["check_in_note"] or "",
            l["check_out_note"] or "",
        ])
    return out


ATTENDANCE_XLSX_HEADERS = [
    "Ngày", "Mã NV", "Họ và tên", "Cửa hàng", "Ca làm việc",
    "Giờ Check-in", "Khoảng cách GPS (m)", "Giờ Check-out",
    "Đi muộn (phút)", "Về sớm (phút)", "Giờ công", "Tăng ca (giờ)",
    "Doanh số (VNĐ)", "Số đơn hàng", "Trạng thái", "Duyệt công",
    "Ghi chú vào ca", "Ghi chú tan ca",
]


@app.get("/api/attendance/logs")
def list_attendance_logs(
    work_date: Optional[str] = Query(default=None),
    month: Optional[str] = Query(default=None),
    employee_id: Optional[int] = Query(default=None),
    store_id: Optional[int] = Query(default=None),
    status_filter: Optional[str] = Query(default=None, alias="status"),
    limit: int = Query(default=200, ge=1, le=1000),
    user: Dict[str, Any] = Depends(get_current_user),
):
    conn = db.get_connection()
    try:
        rows = query_attendance_logs(
            conn,
            user=user,
            work_date=work_date,
            month=month,
            employee_id=employee_id,
            store_id=store_id,
            status_filter=status_filter,
            limit=limit,
            include_photos=True,
        )
        return {"logs": rows}
    finally:
        conn.close()


@app.get("/api/attendance/export")
def export_attendance_xlsx(
    work_date: Optional[str] = Query(default=None),
    month: Optional[str] = Query(default=None),
    employee_id: Optional[int] = Query(default=None),
    store_id: Optional[int] = Query(default=None),
    status_filter: Optional[str] = Query(default=None, alias="status"),
    user: Dict[str, Any] = Depends(get_current_user),
):
    conn = db.get_connection()
    try:
        logs = query_attendance_logs(
            conn,
            user=user,
            work_date=work_date,
            month=month,
            employee_id=employee_id,
            store_id=store_id,
            status_filter=status_filter,
            limit=5000,
            include_photos=False,
        )
        scope = work_date or month or date.today().isoformat()[:7]
        return build_xlsx_response(
            sheets=[
                {
                    "title": "Bang cham cong",
                    "headers": ATTENDANCE_XLSX_HEADERS,
                    "rows": attendance_rows_for_xlsx(logs),
                    "money_cols": [13],
                    "hours_cols": [11, 12],
                }
            ],
            filename=f"bang-cham-cong-{scope}.xlsx",
        )
    finally:
        conn.close()


@app.patch("/api/attendance/logs/{log_id}")
def adjust_attendance_log(
    log_id: int,
    payload: AttendanceAdjustPayload,
    _manager: Dict[str, Any] = Depends(require_manager),
):
    conn = db.get_connection()
    try:
        log = conn.execute("SELECT * FROM attendance_logs WHERE id = ?", (log_id,)).fetchone()
        if not log:
            raise HTTPException(status_code=404, detail="Không tìm thấy bản ghi chấm công")

        shift = conn.execute("SELECT * FROM shifts WHERE id = ?", (log["shift_id"],)).fetchone()
        new_in = payload.check_in_time if payload.check_in_time is not None else log["check_in_time"]
        new_out = payload.check_out_time if payload.check_out_time is not None else log["check_out_time"]
        new_sales = payload.daily_sales if payload.daily_sales is not None else log["daily_sales"]
        new_orders = payload.orders_count if payload.orders_count is not None else log["orders_count"]
        new_note = payload.check_out_note if payload.check_out_note is not None else log["check_out_note"]
        new_approved = payload.approved if payload.approved is not None else log["approved"]

        try:
            metrics = compute_attendance_metrics(
                work_date=log["work_date"],
                shift_start=shift["start_time"],
                shift_end=shift["end_time"],
                grace_minutes=shift["grace_minutes"],
                standard_hours=shift["standard_hours"],
                check_in_iso=new_in,
                check_out_iso=new_out,
            )
        except ValueError:
            raise HTTPException(status_code=400, detail="Định dạng thời gian không hợp lệ (cần YYYY-MM-DDTHH:MM:SS)")
        final_status = payload.status if payload.status else metrics["status"]
        now_iso = datetime.now().isoformat(timespec="seconds")

        conn.execute(
            """
            UPDATE attendance_logs
            SET check_in_time = ?, check_out_time = ?, daily_sales = ?, orders_count = ?,
                check_out_note = ?, approved = ?, status = ?,
                late_minutes = ?, early_leave_minutes = ?, work_hours = ?, overtime_hours = ?,
                updated_at = ?
            WHERE id = ?
            """,
            (
                new_in, new_out, new_sales, new_orders,
                new_note, new_approved, final_status,
                metrics["late_minutes"], metrics["early_leave_minutes"],
                metrics["work_hours"], metrics["overtime_hours"],
                now_iso, log_id,
            ),
        )
        conn.commit()
        return {"message": "Đã cập nhật bản ghi chấm công"}
    finally:
        conn.close()


@app.get("/api/dashboard/summary")
def dashboard_summary(
    target_date: Optional[str] = Query(default=None),
    user: Dict[str, Any] = Depends(get_current_user),
):
    d_str = target_date or date.today().isoformat()
    month_str = d_str[:7]
    conn = db.get_connection()
    try:
        total_staff = conn.execute(
            "SELECT COUNT(*) FROM employees WHERE status = 'active' AND role = 'staff'"
        ).fetchone()[0]

        today_logs = [
            dict(r)
            for r in conn.execute(
                """
                SELECT a.id, a.employee_id, e.emp_code, e.full_name, e.role, st.name AS store_name,
                       sh.name AS shift_name, a.check_in_time, a.check_out_time,
                       a.status, a.late_minutes, a.daily_sales, a.orders_count, a.work_hours
                FROM attendance_logs a
                JOIN employees e ON e.id = a.employee_id
                JOIN stores st ON st.id = a.store_id
                JOIN shifts sh ON sh.id = a.shift_id
                WHERE a.work_date = ?
                ORDER BY a.check_in_time DESC
                """,
                (d_str,),
            ).fetchall()
        ]

        checked_in_count = len({r["employee_id"] for r in today_logs if r["role"] == "staff"})
        working_now = sum(1 for r in today_logs if r["check_in_time"] and not r["check_out_time"])
        late_today = sum(1 for r in today_logs if r["late_minutes"] > 0)
        today_sales = sum(int(r["daily_sales"] or 0) for r in today_logs)
        today_orders = sum(int(r["orders_count"] or 0) for r in today_logs)

        month_sales_row = conn.execute(
            "SELECT COALESCE(SUM(daily_sales), 0) AS s, COALESCE(SUM(orders_count), 0) AS o FROM attendance_logs WHERE substr(work_date, 1, 7) = ?",
            (month_str,),
        ).fetchone()

        pending_leaves = conn.execute(
            "SELECT COUNT(*) FROM leave_requests WHERE status = 'pending'"
        ).fetchone()[0]

        if user["role"] != "manager":
            today_logs = [r for r in today_logs if r["employee_id"] == user["id"]]

        return {
            "date": d_str,
            "month": month_str,
            "total_staff": total_staff,
            "checked_in_count": checked_in_count,
            "working_now": working_now,
            "not_checked_in": max(0, total_staff - checked_in_count),
            "late_today": late_today,
            "today_sales": today_sales,
            "today_orders": today_orders,
            "month_sales": int(month_sales_row["s"] or 0),
            "month_orders": int(month_sales_row["o"] or 0),
            "pending_leaves": pending_leaves,
            "today_logs": today_logs,
        }
    finally:
        conn.close()


@app.get("/api/payroll")
def get_payroll(
    month: Optional[str] = Query(default=None),
    store_id: Optional[int] = Query(default=None),
    user: Dict[str, Any] = Depends(get_current_user),
):
    target_month = month or date.today().isoformat()[:7]
    conn = db.get_connection()
    try:
        emp_filter = None if user["role"] == "manager" else user["id"]
        rows = build_payroll_rows(conn, target_month, store_id=store_id, employee_id=emp_filter)
        return {"month": target_month, "rows": rows}
    finally:
        conn.close()


@app.get("/api/payroll/export")
def export_payroll_xlsx(
    month: Optional[str] = Query(default=None),
    store_id: Optional[int] = Query(default=None),
    manager: Dict[str, Any] = Depends(require_manager),
):
    target_month = month or date.today().isoformat()[:7]
    conn = db.get_connection()
    try:
        rows = build_payroll_rows(conn, target_month, store_id=store_id)
        payroll_headers = [
            "Mã NV", "Họ và tên", "Cửa hàng", "Số ngày công", "Số ca",
            "Tổng giờ làm", "Giờ tăng ca", "Số lần đi muộn", "Tổng phút muộn",
            "Doanh số (VNĐ)", "Số đơn hàng", "Lương theo giờ (VNĐ)",
            "Tiền tăng ca (VNĐ)", "Hoa hồng doanh số (VNĐ)", "Phụ cấp (VNĐ)",
            "Thưởng tháng (VNĐ)", "Khấu trừ đi muộn (VNĐ)", "Thực lĩnh (VNĐ)",
        ]
        payroll_rows = [
            [
                r["emp_code"], r["full_name"], r["store_name"] or "",
                r["total_days"], r["total_shifts"], r["total_hours"], r["overtime_hours"],
                r["late_count"], r["total_late_minutes"], r["total_sales"], r["total_orders"],
                r["base_pay"], r["overtime_pay"], r["commission_pay"], r["allowance"],
                r["bonus_total"], r["late_penalty"], r["net_salary"],
            ]
            for r in rows
        ]
        if payroll_rows:
            payroll_rows.append([
                "TỔNG", "", "",
                sum(r["total_days"] for r in rows),
                sum(r["total_shifts"] for r in rows),
                round(sum(r["total_hours"] for r in rows), 2),
                round(sum(r["overtime_hours"] for r in rows), 2),
                sum(r["late_count"] for r in rows),
                sum(r["total_late_minutes"] for r in rows),
                sum(r["total_sales"] for r in rows),
                sum(r["total_orders"] for r in rows),
                sum(r["base_pay"] for r in rows),
                sum(r["overtime_pay"] for r in rows),
                sum(r["commission_pay"] for r in rows),
                sum(r["allowance"] for r in rows),
                sum(r["bonus_total"] for r in rows),
                sum(r["late_penalty"] for r in rows),
                sum(r["net_salary"] for r in rows),
            ])

        month_logs = query_attendance_logs(
            conn,
            user=manager,
            month=target_month,
            store_id=store_id,
            limit=5000,
            include_photos=False,
        )

        return build_xlsx_response(
            sheets=[
                {
                    "title": "Bang luong & Hoa hong",
                    "headers": payroll_headers,
                    "rows": payroll_rows,
                    "money_cols": [10, 12, 13, 14, 15, 16, 17, 18],
                    "hours_cols": [6, 7],
                    "has_total_row": bool(rows),
                },
                {
                    "title": "Chi tiet cham cong",
                    "headers": ATTENDANCE_XLSX_HEADERS,
                    "rows": attendance_rows_for_xlsx(month_logs),
                    "money_cols": [13],
                    "hours_cols": [11, 12],
                },
            ],
            filename=f"bang-cong-luong-{target_month}.xlsx",
        )
    finally:
        conn.close()


@app.get("/api/employees")
def list_employees(user: Dict[str, Any] = Depends(get_current_user)):
    conn = db.get_connection()
    try:
        sql = """
            SELECT e.id, e.emp_code, e.full_name, e.phone, e.email, e.role,
                   e.store_id, s.name AS store_name,
                   e.default_shift_id, sh.name AS shift_name,
                   e.base_salary, e.allowance, e.commission_rate, e.status, e.created_at
            FROM employees e
            LEFT JOIN stores s ON s.id = e.store_id
            LEFT JOIN shifts sh ON sh.id = e.default_shift_id
        """
        if user["role"] != "manager":
            sql += " WHERE e.id = ?"
            rows = [dict(r) for r in conn.execute(sql, (user["id"],)).fetchall()]
        else:
            sql += " ORDER BY e.status, e.emp_code"
            rows = [dict(r) for r in conn.execute(sql).fetchall()]
        return {"employees": rows}
    finally:
        conn.close()


@app.post("/api/employees", status_code=201)
def create_employee(payload: EmployeeCreatePayload, _manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        dup = conn.execute("SELECT id FROM employees WHERE UPPER(emp_code) = UPPER(?)", (payload.emp_code.strip(),)).fetchone()
        if dup:
            raise HTTPException(status_code=400, detail="Mã nhân viên đã tồn tại")
        now_iso = datetime.now().isoformat(timespec="seconds")
        cur = conn.execute(
            """
            INSERT INTO employees (
                emp_code, full_name, phone, email, role, pin_hash,
                store_id, default_shift_id, base_salary, allowance, commission_rate, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
            """,
            (
                payload.emp_code.strip().upper(),
                payload.full_name.strip(),
                payload.phone.strip(),
                payload.email.strip(),
                payload.role,
                db.hash_pin(payload.pin.strip()),
                payload.store_id,
                payload.default_shift_id,
                payload.base_salary,
                payload.allowance,
                payload.commission_rate,
                now_iso,
            ),
        )
        conn.commit()
        return {"message": "Đã thêm nhân viên mới", "id": cur.lastrowid}
    except sqlite3.IntegrityError:
        raise HTTPException(status_code=400, detail="Cửa hàng hoặc ca mặc định không hợp lệ")
    finally:
        conn.close()


@app.patch("/api/employees/{emp_id}")
def update_employee(emp_id: int, payload: EmployeeUpdatePayload, _manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        emp = conn.execute("SELECT * FROM employees WHERE id = ?", (emp_id,)).fetchone()
        if not emp:
            raise HTTPException(status_code=404, detail="Không tìm thấy nhân viên")

        fields = []
        values: List[Any] = []
        for col in ["full_name", "phone", "email", "role", "store_id", "default_shift_id", "base_salary", "allowance", "commission_rate", "status"]:
            val = getattr(payload, col)
            if val is not None:
                fields.append(f"{col} = ?")
                values.append(val.strip() if isinstance(val, str) else val)
        if payload.pin:
            fields.append("pin_hash = ?")
            values.append(db.hash_pin(payload.pin.strip()))

        if not fields:
            return {"message": "Không có thay đổi"}

        values.append(emp_id)
        try:
            conn.execute(f"UPDATE employees SET {', '.join(fields)} WHERE id = ?", values)
            conn.commit()
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=400, detail="Cửa hàng hoặc ca mặc định không hợp lệ")
        return {"message": "Đã cập nhật thông tin nhân viên"}
    finally:
        conn.close()


@app.get("/api/stores")
def list_stores(_user: Dict[str, Any] = Depends(get_current_user)):
    conn = db.get_connection()
    try:
        return {"stores": [dict(r) for r in conn.execute("SELECT * FROM stores ORDER BY code").fetchall()]}
    finally:
        conn.close()


@app.post("/api/stores", status_code=201)
def create_store(payload: StorePayload, _manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        now_iso = datetime.now().isoformat(timespec="seconds")
        cur = conn.execute(
            "INSERT INTO stores (code, name, address, lat, lng, radius_m, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (payload.code.strip().upper(), payload.name.strip(), payload.address.strip(), payload.lat, payload.lng, payload.radius_m, now_iso),
        )
        conn.commit()
        return {"message": "Đã thêm cửa hàng", "id": cur.lastrowid}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Không thể tạo cửa hàng: {exc}")
    finally:
        conn.close()


@app.patch("/api/stores/{store_id}")
def update_store(store_id: int, payload: StoreUpdatePayload, _manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        store = conn.execute("SELECT * FROM stores WHERE id = ?", (store_id,)).fetchone()
        if not store:
            raise HTTPException(status_code=404, detail="Không tìm thấy cửa hàng")

        fields = []
        values: List[Any] = []
        if payload.code is not None:
            new_code = payload.code.strip().upper()
            dup = conn.execute("SELECT id FROM stores WHERE UPPER(code) = UPPER(?) AND id != ?", (new_code, store_id)).fetchone()
            if dup:
                raise HTTPException(status_code=400, detail="Mã cửa hàng đã tồn tại")
            fields.append("code = ?")
            values.append(new_code)
        for col in ["name", "address", "lat", "lng", "radius_m"]:
            val = getattr(payload, col)
            if val is not None:
                fields.append(f"{col} = ?")
                values.append(val.strip() if isinstance(val, str) else val)

        if not fields:
            return {"message": "Không có thay đổi"}

        values.append(store_id)
        conn.execute(f"UPDATE stores SET {', '.join(fields)} WHERE id = ?", values)
        conn.commit()
        return {"message": "Đã cập nhật cửa hàng"}
    finally:
        conn.close()


@app.delete("/api/stores/{store_id}")
def delete_store(store_id: int, _manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        store = conn.execute("SELECT id FROM stores WHERE id = ?", (store_id,)).fetchone()
        if not store:
            raise HTTPException(status_code=404, detail="Không tìm thấy cửa hàng")

        emp_cnt = conn.execute("SELECT COUNT(*) FROM employees WHERE store_id = ?", (store_id,)).fetchone()[0]
        log_cnt = conn.execute("SELECT COUNT(*) FROM attendance_logs WHERE store_id = ?", (store_id,)).fetchone()[0]
        if emp_cnt > 0 or log_cnt > 0:
            raise HTTPException(
                status_code=400,
                detail="Không thể xóa cửa hàng đang có nhân viên hoặc dữ liệu chấm công. Hãy chuyển nhân viên sang cửa hàng khác trước.",
            )

        conn.execute("DELETE FROM stores WHERE id = ?", (store_id,))
        conn.commit()
        return {"message": "Đã xóa cửa hàng"}
    finally:
        conn.close()


@app.get("/api/shifts")
def list_shifts(_user: Dict[str, Any] = Depends(get_current_user)):
    conn = db.get_connection()
    try:
        return {"shifts": [dict(r) for r in conn.execute("SELECT * FROM shifts ORDER BY start_time").fetchall()]}
    finally:
        conn.close()


@app.post("/api/shifts", status_code=201)
def create_shift(payload: ShiftPayload, _manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        cur = conn.execute(
            "INSERT INTO shifts (code, name, start_time, end_time, grace_minutes, standard_hours) VALUES (?, ?, ?, ?, ?, ?)",
            (payload.code.strip().upper(), payload.name.strip(), payload.start_time, payload.end_time, payload.grace_minutes, payload.standard_hours),
        )
        conn.commit()
        return {"message": "Đã thêm ca làm việc", "id": cur.lastrowid}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Không thể tạo ca làm việc: {exc}")
    finally:
        conn.close()


@app.patch("/api/shifts/{shift_id}")
def update_shift(shift_id: int, payload: ShiftUpdatePayload, _manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        shift = conn.execute("SELECT * FROM shifts WHERE id = ?", (shift_id,)).fetchone()
        if not shift:
            raise HTTPException(status_code=404, detail="Không tìm thấy ca làm việc")

        fields = []
        values: List[Any] = []
        if payload.code is not None:
            new_code = payload.code.strip().upper()
            dup = conn.execute("SELECT id FROM shifts WHERE UPPER(code) = UPPER(?) AND id != ?", (new_code, shift_id)).fetchone()
            if dup:
                raise HTTPException(status_code=400, detail="Mã ca làm việc đã tồn tại")
            fields.append("code = ?")
            values.append(new_code)
        for col in ["name", "start_time", "end_time", "grace_minutes", "standard_hours"]:
            val = getattr(payload, col)
            if val is not None:
                fields.append(f"{col} = ?")
                values.append(val.strip() if isinstance(val, str) else val)

        if not fields:
            return {"message": "Không có thay đổi"}

        values.append(shift_id)
        conn.execute(f"UPDATE shifts SET {', '.join(fields)} WHERE id = ?", values)
        conn.commit()
        return {"message": "Đã cập nhật ca làm việc"}
    finally:
        conn.close()


@app.delete("/api/shifts/{shift_id}")
def delete_shift(shift_id: int, _manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        shift = conn.execute("SELECT id FROM shifts WHERE id = ?", (shift_id,)).fetchone()
        if not shift:
            raise HTTPException(status_code=404, detail="Không tìm thấy ca làm việc")

        emp_cnt = conn.execute("SELECT COUNT(*) FROM employees WHERE default_shift_id = ?", (shift_id,)).fetchone()[0]
        log_cnt = conn.execute("SELECT COUNT(*) FROM attendance_logs WHERE shift_id = ?", (shift_id,)).fetchone()[0]
        lr_cnt = conn.execute("SELECT COUNT(*) FROM leave_requests WHERE shift_id = ?", (shift_id,)).fetchone()[0]
        if emp_cnt > 0 or log_cnt > 0 or lr_cnt > 0:
            raise HTTPException(
                status_code=400,
                detail="Không thể xóa ca làm việc đang được gán cho nhân viên, chấm công hoặc đơn từ.",
            )

        conn.execute("DELETE FROM shifts WHERE id = ?", (shift_id,))
        conn.commit()
        return {"message": "Đã xóa ca làm việc"}
    finally:
        conn.close()


@app.get("/api/leave-requests")
def list_leave_requests(user: Dict[str, Any] = Depends(get_current_user)):
    conn = db.get_connection()
    try:
        sql = """
            SELECT lr.*, e.emp_code, e.full_name, sh.name AS shift_name,
                   rev.full_name AS reviewer_name
            FROM leave_requests lr
            JOIN employees e ON e.id = lr.employee_id
            LEFT JOIN shifts sh ON sh.id = lr.shift_id
            LEFT JOIN employees rev ON rev.id = lr.reviewed_by
        """
        if user["role"] != "manager":
            sql += " WHERE lr.employee_id = ?"
            rows = [dict(r) for r in conn.execute(sql + " ORDER BY lr.id DESC", (user["id"],)).fetchall()]
        else:
            rows = [dict(r) for r in conn.execute(sql + " ORDER BY lr.id DESC").fetchall()]
        return {"requests": rows}
    finally:
        conn.close()


@app.post("/api/leave-requests", status_code=201)
def create_leave_request(payload: LeaveRequestPayload, user: Dict[str, Any] = Depends(get_current_user)):
    conn = db.get_connection()
    try:
        now_iso = datetime.now().isoformat(timespec="seconds")
        cur = conn.execute(
            """
            INSERT INTO leave_requests (employee_id, request_type, target_date, shift_id, reason, status, created_at)
            VALUES (?, ?, ?, ?, ?, 'pending', ?)
            """,
            (user["id"], payload.request_type, payload.target_date, payload.shift_id, payload.reason.strip(), now_iso),
        )
        conn.commit()
        return {"message": "Đã gửi đơn thành công", "id": cur.lastrowid}
    except sqlite3.IntegrityError:
        raise HTTPException(status_code=400, detail="Ca làm việc không hợp lệ")
    finally:
        conn.close()


@app.patch("/api/leave-requests/{req_id}")
def review_leave_request(req_id: int, payload: LeaveReviewPayload, manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        req = conn.execute("SELECT * FROM leave_requests WHERE id = ?", (req_id,)).fetchone()
        if not req:
            raise HTTPException(status_code=404, detail="Không tìm thấy đơn từ")
        now_iso = datetime.now().isoformat(timespec="seconds")
        conn.execute(
            """
            UPDATE leave_requests
            SET status = ?, review_note = ?, reviewed_by = ?, reviewed_at = ?
            WHERE id = ?
            """,
            (payload.status, payload.review_note.strip(), manager["id"], now_iso, req_id),
        )
        conn.commit()
        return {"message": "Đã cập nhật trạng thái đơn"}
    finally:
        conn.close()


@app.get("/api/bonuses")
def list_bonuses(month: Optional[str] = Query(default=None), user: Dict[str, Any] = Depends(get_current_user)):
    target_month = month or date.today().isoformat()[:7]
    conn = db.get_connection()
    try:
        sql = """
            SELECT b.*, e.emp_code, e.full_name, cr.full_name AS created_by_name
            FROM employee_bonuses b
            JOIN employees e ON e.id = b.employee_id
            LEFT JOIN employees cr ON cr.id = b.created_by
            WHERE b.bonus_month = ?
        """
        params: List[Any] = [target_month]
        if user["role"] != "manager":
            sql += " AND b.employee_id = ?"
            params.append(user["id"])
        sql += " ORDER BY b.id DESC"
        rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
        return {"month": target_month, "bonuses": rows}
    finally:
        conn.close()


@app.post("/api/bonuses", status_code=201)
def create_bonus(payload: BonusCreatePayload, manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        emp = conn.execute("SELECT id FROM employees WHERE id = ?", (payload.employee_id,)).fetchone()
        if not emp:
            raise HTTPException(status_code=404, detail="Không tìm thấy nhân viên")
        now_iso = datetime.now().isoformat(timespec="seconds")
        cur = conn.execute(
            """
            INSERT INTO employee_bonuses (employee_id, bonus_month, amount, reason, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (payload.employee_id, payload.bonus_month, payload.amount, payload.reason.strip(), manager["id"], now_iso),
        )
        conn.commit()
        return {"message": "Đã thêm khoản thưởng", "id": cur.lastrowid}
    finally:
        conn.close()


@app.delete("/api/bonuses/{bonus_id}")
def delete_bonus(bonus_id: int, _manager: Dict[str, Any] = Depends(require_manager)):
    conn = db.get_connection()
    try:
        cur = conn.execute("DELETE FROM employee_bonuses WHERE id = ?", (bonus_id,))
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Không tìm thấy khoản thưởng")
        return {"message": "Đã xóa khoản thưởng"}
    finally:
        conn.close()
