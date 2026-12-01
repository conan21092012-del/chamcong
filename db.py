import hashlib
import math
import os
import secrets
import sqlite3
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "attendance.db"


def get_connection() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    return conn


def hash_pin(pin: str, salt: Optional[str] = None) -> str:
    if salt is None:
        salt = secrets.token_hex(8)
    digest = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt.encode("utf-8"), 10000).hex()
    return f"{salt}${digest}"


def verify_pin(pin: str, stored_hash: str) -> bool:
    if "$" not in stored_hash:
        return False
    salt, expected = stored_hash.split("$", 1)
    actual = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt.encode("utf-8"), 10000).hex()
    return secrets.compare_digest(actual, expected)


def haversine_meters(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371000.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lambda = math.radians(lng2 - lng1)
    a = math.sin(d_phi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(d_lambda / 2) ** 2
    return round(2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a)), 1)


def init_db() -> None:
    conn = get_connection()
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS stores (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL,
                address TEXT NOT NULL,
                lat REAL NOT NULL,
                lng REAL NOT NULL,
                radius_m INTEGER NOT NULL DEFAULT 250,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS shifts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL,
                start_time TEXT NOT NULL,
                end_time TEXT NOT NULL,
                grace_minutes INTEGER NOT NULL DEFAULT 10,
                standard_hours REAL NOT NULL DEFAULT 4.0
            );

            CREATE TABLE IF NOT EXISTS employees (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                emp_code TEXT UNIQUE NOT NULL,
                full_name TEXT NOT NULL,
                phone TEXT,
                email TEXT,
                role TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('staff', 'manager')),
                pin_hash TEXT NOT NULL,
                store_id INTEGER REFERENCES stores(id),
                default_shift_id INTEGER REFERENCES shifts(id),
                base_salary INTEGER NOT NULL DEFAULT 35000,
                allowance INTEGER NOT NULL DEFAULT 0,
                commission_rate REAL NOT NULL DEFAULT 2.0,
                status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS attendance_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                employee_id INTEGER NOT NULL REFERENCES employees(id),
                work_date TEXT NOT NULL,
                shift_id INTEGER NOT NULL REFERENCES shifts(id),
                store_id INTEGER NOT NULL REFERENCES stores(id),
                check_in_time TEXT,
                check_in_lat REAL,
                check_in_lng REAL,
                check_in_distance_m REAL,
                check_in_note TEXT DEFAULT '',
                check_in_photo TEXT DEFAULT '',
                check_out_time TEXT,
                check_out_lat REAL,
                check_out_lng REAL,
                check_out_distance_m REAL,
                check_out_note TEXT DEFAULT '',
                check_out_photo TEXT DEFAULT '',
                status TEXT NOT NULL DEFAULT 'present',
                late_minutes INTEGER NOT NULL DEFAULT 0,
                early_leave_minutes INTEGER NOT NULL DEFAULT 0,
                work_hours REAL NOT NULL DEFAULT 0,
                overtime_hours REAL NOT NULL DEFAULT 0,
                daily_sales INTEGER NOT NULL DEFAULT 0,
                orders_count INTEGER NOT NULL DEFAULT 0,
                approved INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL,
                UNIQUE(employee_id, work_date, shift_id)
            );

            CREATE TABLE IF NOT EXISTS leave_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                employee_id INTEGER NOT NULL REFERENCES employees(id),
                request_type TEXT NOT NULL CHECK (request_type IN ('leave', 'late_explain', 'missed_punch')),
                target_date TEXT NOT NULL,
                shift_id INTEGER REFERENCES shifts(id),
                reason TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
                review_note TEXT DEFAULT '',
                reviewed_by INTEGER REFERENCES employees(id),
                created_at TEXT NOT NULL,
                reviewed_at TEXT
            );

            CREATE TABLE IF NOT EXISTS employee_bonuses (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                employee_id INTEGER NOT NULL REFERENCES employees(id),
                bonus_month TEXT NOT NULL,
                amount INTEGER NOT NULL DEFAULT 0,
                reason TEXT NOT NULL,
                created_by INTEGER REFERENCES employees(id),
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance_logs(work_date);
            CREATE INDEX IF NOT EXISTS idx_attendance_emp_date ON attendance_logs(employee_id, work_date);
            CREATE INDEX IF NOT EXISTS idx_leave_status ON leave_requests(status);
            CREATE INDEX IF NOT EXISTS idx_bonuses_emp_month ON employee_bonuses(employee_id, bonus_month);
            """
        )
        # Safe migration for existing databases created prior to allowance column
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(employees)").fetchall()}
        if "allowance" not in cols:
            conn.execute("ALTER TABLE employees ADD COLUMN allowance INTEGER NOT NULL DEFAULT 0")
        migrated = conn.execute("SELECT value FROM app_settings WHERE key = 'hourly_wage_migrated_v1'").fetchone()
        if not migrated:
            conn.execute(
                "UPDATE employees SET base_salary = CAST(ROUND(base_salary / 208.0 / 1000.0) * 1000 AS INTEGER) WHERE base_salary >= 500000"
            )
            conn.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('hourly_wage_migrated_v1', '1')")
        conn.commit()
        seed_initial_data(conn)
    finally:
        conn.close()


def seed_initial_data(conn: sqlite3.Connection) -> None:
    count = conn.execute("SELECT COUNT(*) FROM stores").fetchone()[0]
    if count > 0:
        return

    now_iso = datetime.now().isoformat(timespec="seconds")

    stores = [
        ("CH01", "Showroom Quận 1", "123 Nguyễn Huệ, P. Bến Nghé, Q.1, TP.HCM", 10.7731, 106.7030, 300, now_iso),
        ("CH02", "Cửa hàng Quận 3", "45 Võ Văn Tần, P. Võ Thị Sáu, Q.3, TP.HCM", 10.7775, 106.6908, 300, now_iso),
    ]
    conn.executemany(
        "INSERT INTO stores (code, name, address, lat, lng, radius_m, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        stores,
    )

    shifts = [
        ("CA_SANG", "Ca Sáng", "08:00", "12:00", 10, 4.0),
        ("CA_CHIEU", "Ca Chiều", "13:00", "17:30", 10, 4.5),
        ("CA_TOI", "Ca Tối", "17:30", "21:30", 10, 4.0),
        ("CA_HC", "Ca Hành Chính", "08:30", "17:30", 15, 8.0),
    ]
    conn.executemany(
        "INSERT INTO shifts (code, name, start_time, end_time, grace_minutes, standard_hours) VALUES (?, ?, ?, ?, ?, ?)",
        shifts,
    )

    employees = [
        ("QL001", "Nguyễn Minh Anh", "0901234560", "minhanh@sales.vn", "manager", hash_pin("9999"), 1, 4, 75000, 1.0, "active", now_iso),
        ("NV001", "Trần Bảo Ngọc", "0901234561", "baongoc@sales.vn", "staff", hash_pin("1234"), 1, 1, 35000, 2.5, "active", now_iso),
        ("NV002", "Lê Hoàng Nam", "0901234562", "hoangnam@sales.vn", "staff", hash_pin("1234"), 1, 2, 32000, 2.0, "active", now_iso),
        ("NV003", "Phạm Thùy Linh", "0901234563", "thuylinh@sales.vn", "staff", hash_pin("1234"), 1, 4, 38000, 3.0, "active", now_iso),
        ("NV004", "Võ Quốc Huy", "0901234564", "quochuy@sales.vn", "staff", hash_pin("1234"), 2, 3, 34000, 2.5, "active", now_iso),
    ]
    conn.executemany(
        """
        INSERT INTO employees (
            emp_code, full_name, phone, email, role, pin_hash,
            store_id, default_shift_id, base_salary, commission_rate, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        employees,
    )

    # Seed past 6 days of realistic attendance + daily sales for NV001..NV004
    today = date.today()
    sample_patterns = [
        # (emp_id, shift_id, store_id, in_offset_min, out_offset_min, sales, orders)
        (2, 1, 1, 0, 5, 6850000, 7),
        (3, 2, 1, 15, 0, 5400000, 5),
        (4, 4, 1, -5, 30, 11200000, 11),
        (5, 3, 2, 4, 10, 4950000, 6),
    ]
    shift_map = {
        row["id"]: dict(row)
        for row in conn.execute("SELECT * FROM shifts").fetchall()
    }
    store_map = {
        row["id"]: dict(row)
        for row in conn.execute("SELECT * FROM stores").fetchall()
    }

    for days_ago in range(6, 0, -1):
        work_d = today - timedelta(days=days_ago)
        if work_d.weekday() == 6:  # Sunday off for variety
            continue
        d_str = work_d.isoformat()
        for idx, (emp_id, shift_id, store_id, in_off, out_off, base_sales, base_orders) in enumerate(sample_patterns):
            sh = shift_map[shift_id]
            st = store_map[store_id]
            sh_start = datetime.strptime(f"{d_str} {sh['start_time']}", "%Y-%m-%d %H:%M")
            sh_end = datetime.strptime(f"{d_str} {sh['end_time']}", "%Y-%m-%d %H:%M")
            # Vary slightly by day
            actual_in_off = in_off + ((days_ago + idx) % 3) * 4 - 2
            actual_out_off = out_off + ((days_ago * 2 + idx) % 4) * 5
            ci_dt = sh_start + timedelta(minutes=actual_in_off)
            co_dt = sh_end + timedelta(minutes=actual_out_off)

            late_min = max(0, actual_in_off) if actual_in_off > sh["grace_minutes"] else 0
            early_min = max(0, -actual_out_off)
            worked_h = round(max(0.0, (co_dt - ci_dt).total_seconds() / 3600.0), 2)
            ot_h = round(max(0.0, worked_h - sh["standard_hours"]), 2)
            status = "late" if late_min > 0 else "present"
            if early_min > 5:
                status = "late_and_early" if late_min > 0 else "early_leave"

            sales = base_sales + ((days_ago * 350000 + idx * 450000) % 2500000)
            orders = base_orders + ((days_ago + idx) % 4)

            conn.execute(
                """
                INSERT INTO attendance_logs (
                    employee_id, work_date, shift_id, store_id,
                    check_in_time, check_in_lat, check_in_lng, check_in_distance_m, check_in_note,
                    check_out_time, check_out_lat, check_out_lng, check_out_distance_m, check_out_note,
                    status, late_minutes, early_leave_minutes, work_hours, overtime_hours,
                    daily_sales, orders_count, approved, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                """,
                (
                    emp_id, d_str, shift_id, store_id,
                    ci_dt.isoformat(timespec="seconds"), st["lat"], st["lng"], 24.5, "Check-in tại cửa hàng",
                    co_dt.isoformat(timespec="seconds"), st["lat"], st["lng"], 28.0, "Hoàn tất bàn giao ca",
                    status, late_min, early_min, worked_h, ot_h,
                    sales, orders, now_iso,
                ),
            )

    # Seed 1 pending leave request so manager dashboard shows approval workflow
    conn.execute(
        """
        INSERT INTO leave_requests (employee_id, request_type, target_date, shift_id, reason, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)
        """,
        (3, "late_explain", (today - timedelta(days=1)).isoformat(), 2, "Kẹt xe tuyến đường Nguyễn Thị Minh Khai", now_iso),
    )

    conn.commit()
