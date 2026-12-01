from pathlib import Path
import sys
import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db  # noqa: E402
import app as app_module  # noqa: E402


@pytest.fixture()
def client(tmp_path, monkeypatch):
    test_db = tmp_path / "test_attendance.db"
    monkeypatch.setattr(db, "DB_PATH", test_db)
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    with TestClient(app_module.app) as c:
        yield c


def auth_headers(client: TestClient, emp_code: str, pin: str):
    res = client.post("/api/auth/login", json={"emp_code": emp_code, "pin": pin})
    assert res.status_code == 200
    token = res.json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_health_and_bootstrap(client: TestClient):
    res = client.get("/api/health")
    assert res.status_code == 200
    assert res.json()["ok"] is True

    boot = client.get("/api/bootstrap")
    assert boot.status_code == 200
    data = boot.json()
    assert len(data["stores"]) >= 2
    assert len(data["shifts"]) >= 4
    assert len(data["accounts"]) >= 5

    manifest = client.get("/manifest.json")
    assert manifest.status_code == 200
    assert manifest.json()["short_name"] == "SalesTime"

    sw = client.get("/sw.js")
    assert sw.status_code == 200

    css = client.get("/css/styles.css")
    assert css.status_code == 200

    js = client.get("/js/app.js")
    assert js.status_code == 200

    icon = client.get("/icon.svg")
    assert icon.status_code == 200

    srv = client.get("/api/server-info")
    assert srv.status_code == 200
    assert "lan_urls" in srv.json()


def test_login_and_role_guard(client: TestClient):
    bad = client.post("/api/auth/login", json={"emp_code": "NV001", "pin": "0000"})
    assert bad.status_code == 401

    staff_headers = auth_headers(client, "NV001", "1234")
    forbidden = client.post(
        "/api/employees",
        headers=staff_headers,
        json={
            "emp_code": "NV999",
            "full_name": "Test User",
            "store_id": 1,
            "default_shift_id": 1,
        },
    )
    assert forbidden.status_code == 403


def test_checkin_checkout_persists_to_sqlite(client: TestClient):
    headers = auth_headers(client, "NV001", "1234")

    # Check-in at Store 1 coordinates
    ci = client.post(
        "/api/attendance/check-in",
        headers=headers,
        json={
            "shift_id": 1,
            "store_id": 1,
            "lat": 10.7731,
            "lng": 106.7030,
            "note": "Mở ca sáng",
        },
    )
    assert ci.status_code == 200
    att = ci.json()["attendance"]
    assert att["check_in_distance_m"] == 0.0

    # Duplicate check-in for same shift/day is blocked
    dup = client.post(
        "/api/attendance/check-in",
        headers=headers,
        json={"shift_id": 1, "store_id": 1},
    )
    assert dup.status_code == 400

    # Check-out with daily sales and orders
    co = client.post(
        "/api/attendance/check-out",
        headers=headers,
        json={
            "attendance_id": att["id"],
            "lat": 10.7732,
            "lng": 106.7031,
            "note": "Chốt sổ",
            "daily_sales": 8500000,
            "orders_count": 9,
        },
    )
    assert co.status_code == 200
    out_att = co.json()["attendance"]
    assert out_att["daily_sales"] == 8500000
    assert out_att["orders_count"] == 9
    assert out_att["check_out_time"] is not None

    # Verify persisted in logs query
    logs_res = client.get("/api/attendance/logs", headers=headers)
    assert logs_res.status_code == 200
    assert any(r["id"] == att["id"] and r["daily_sales"] == 8500000 for r in logs_res.json()["logs"])


def test_manager_payroll_export_and_leave_approval(client: TestClient):
    mgr_headers = auth_headers(client, "QL001", "9999")
    staff_headers = auth_headers(client, "NV002", "1234")

    # Staff submits leave request
    lr = client.post(
        "/api/leave-requests",
        headers=staff_headers,
        json={
            "request_type": "leave",
            "target_date": "2026-12-05",
            "shift_id": 2,
            "reason": "Việc gia đình",
        },
    )
    assert lr.status_code == 201
    req_id = lr.json()["id"]

    # Manager approves it
    rev = client.patch(
        f"/api/leave-requests/{req_id}",
        headers=mgr_headers,
        json={"status": "approved", "review_note": "Đồng ý"},
    )
    assert rev.status_code == 200

    # Payroll & Excel (.xlsx) export
    import io
    from openpyxl import load_workbook

    pay = client.get("/api/payroll", headers=mgr_headers)
    assert pay.status_code == 200
    assert len(pay.json()["rows"]) >= 4

    xlsx_res = client.get("/api/payroll/export", headers=mgr_headers)
    assert xlsx_res.status_code == 200
    assert "spreadsheetml.sheet" in xlsx_res.headers["content-type"]
    assert xlsx_res.headers["content-disposition"].endswith('.xlsx"')
    wb = load_workbook(io.BytesIO(xlsx_res.content))
    assert "Bang luong & Hoa hong" in wb.sheetnames
    assert "Chi tiet cham cong" in wb.sheetnames
    ws = wb["Bang luong & Hoa hong"]
    codes = [ws.cell(row=r, column=1).value for r in range(2, ws.max_row + 1)]
    assert "NV001" in codes

    # Attendance logs Excel (.xlsx) export (for both manager and staff)
    att_xlsx = client.get("/api/attendance/export", headers=staff_headers)
    assert att_xlsx.status_code == 200
    assert "spreadsheetml.sheet" in att_xlsx.headers["content-type"]
    assert att_xlsx.headers["content-disposition"].endswith('.xlsx"')
    att_wb = load_workbook(io.BytesIO(att_xlsx.content))
    assert "Bang cham cong" in att_wb.sheetnames

    # Manager creates new employee with allowance and a new manager account
    emp_res = client.post(
        "/api/employees",
        headers=mgr_headers,
        json={
            "emp_code": "NV005",
            "full_name": "Đặng Minh Tuấn",
            "phone": "0909998887",
            "role": "staff",
            "pin": "1234",
            "store_id": 1,
            "default_shift_id": 1,
            "base_salary": 40000,
            "allowance": 500000,
            "commission_rate": 2.5,
        },
    )
    assert emp_res.status_code == 201
    new_emp_id = emp_res.json()["id"]

    mgr2_res = client.post(
        "/api/employees",
        headers=mgr_headers,
        json={
            "emp_code": "QL002",
            "full_name": "Trần Quản Lý",
            "role": "manager",
            "pin": "8888",
            "store_id": 1,
            "default_shift_id": 4,
            "base_salary": 70000,
            "allowance": 1000000,
            "commission_rate": 1.0,
        },
    )
    assert mgr2_res.status_code == 201
    ql2_headers = auth_headers(client, "QL002", "8888")

    # Add monthly bonus for NV005 and check-in NV005 + adjust to 4 hours worked
    from datetime import date
    cur_month = date.today().isoformat()[:7]
    cur_day = date.today().isoformat()
    nv5_headers = auth_headers(client, "NV005", "1234")
    ci5 = client.post("/api/attendance/check-in", headers=nv5_headers, json={"shift_id": 1, "store_id": 1})
    assert ci5.status_code == 200
    log5_id = ci5.json()["attendance"]["id"]
    co5 = client.post(
        "/api/attendance/check-out",
        headers=nv5_headers,
        json={"attendance_id": log5_id, "daily_sales": 2000000, "orders_count": 2},
    )
    assert co5.status_code == 200
    adj5 = client.patch(
        f"/api/attendance/logs/{log5_id}",
        headers=ql2_headers,
        json={"check_in_time": f"{cur_day}T08:00:00", "check_out_time": f"{cur_day}T12:00:00"},
    )
    assert adj5.status_code == 200

    b_res = client.post(
        "/api/bonuses",
        headers=ql2_headers,
        json={
            "employee_id": new_emp_id,
            "bonus_month": cur_month,
            "amount": 600000,
            "reason": "Thưởng đạt KPI tuần",
        },
    )
    assert b_res.status_code == 201
    bonus_id = b_res.json()["id"]

    pay2 = client.get(f"/api/payroll?month={cur_month}", headers=ql2_headers).json()["rows"]
    nv5_row = next(r for r in pay2 if r["emp_code"] == "NV005")
    assert nv5_row["total_hours"] == 4.0
    assert nv5_row["base_pay"] == 160000
    assert nv5_row["allowance"] == 500000
    assert nv5_row["bonus_total"] == 600000
    assert nv5_row["commission_pay"] == 50000
    assert nv5_row["net_salary"] == 1310000

    # Empty month has 0 allowance
    pay_empty = client.get("/api/payroll?month=2024-01", headers=ql2_headers).json()["rows"]
    nv5_empty = next(r for r in pay_empty if r["emp_code"] == "NV005")
    assert nv5_empty["allowance"] == 0
    assert nv5_empty["net_salary"] == 0

    # Delete bonus
    del_b = client.delete(f"/api/bonuses/{bonus_id}", headers=ql2_headers)
    assert del_b.status_code == 200


def test_edge_cases_and_validation(client: TestClient):
    mgr_headers = auth_headers(client, "QL001", "9999")

    # Manager check-in should not inflate staff checked_in_count
    ci_mgr = client.post("/api/attendance/check-in", headers=mgr_headers, json={"shift_id": 4, "store_id": 1})
    assert ci_mgr.status_code == 200
    summary = client.get("/api/dashboard/summary", headers=mgr_headers).json()
    assert summary["checked_in_count"] == 0
    assert summary["total_staff"] == 4

    # Invalid store_id returns 400 cleanly
    bad_emp = client.post(
        "/api/employees",
        headers=mgr_headers,
        json={
            "emp_code": "NV998",
            "full_name": "Bad Store",
            "role": "staff",
            "pin": "1234",
            "store_id": 9999,
            "default_shift_id": 1,
        },
    )
    assert bad_emp.status_code == 400

    # Bad ISO timestamp in adjust returns 400 cleanly
    log_id = ci_mgr.json()["attendance"]["id"]
    bad_ts = client.patch(
        f"/api/attendance/logs/{log_id}",
        headers=mgr_headers,
        json={"check_in_time": "not-a-date"},
    )
    assert bad_ts.status_code == 400

    # Oversized photo returns 400 cleanly
    staff_headers = auth_headers(client, "NV001", "1234")
    big_photo = client.post(
        "/api/attendance/check-in",
        headers=staff_headers,
        json={"shift_id": 1, "store_id": 1, "photo": "x" * 1_600_000},
    )
    assert big_photo.status_code == 400


def test_store_and_shift_edit_delete(client: TestClient):
    mgr_headers = auth_headers(client, "QL001", "9999")

    # Create, edit, and delete an unused store
    st_create = client.post(
        "/api/stores",
        headers=mgr_headers,
        json={"code": "CH99", "name": "Kho Tạm", "address": "1 Lê Lợi", "lat": 10.77, "lng": 106.70, "radius_m": 200},
    )
    assert st_create.status_code == 201
    st_id = st_create.json()["id"]

    st_patch = client.patch(
        f"/api/stores/{st_id}",
        headers=mgr_headers,
        json={"name": "Showroom Mới", "radius_m": 350},
    )
    assert st_patch.status_code == 200
    stores = client.get("/api/stores", headers=mgr_headers).json()["stores"]
    assert any(s["id"] == st_id and s["name"] == "Showroom Mới" and s["radius_m"] == 350 for s in stores)

    # Referenced store cannot be deleted
    del_used = client.delete("/api/stores/1", headers=mgr_headers)
    assert del_used.status_code == 400

    # Unused store can be deleted
    del_ok = client.delete(f"/api/stores/{st_id}", headers=mgr_headers)
    assert del_ok.status_code == 200

    # Create, edit, and delete an unused shift
    sh_create = client.post(
        "/api/shifts",
        headers=mgr_headers,
        json={"code": "CA_TEST", "name": "Ca Phụ", "start_time": "10:00", "end_time": "14:00", "grace_minutes": 10, "standard_hours": 4.0},
    )
    assert sh_create.status_code == 201
    sh_id = sh_create.json()["id"]

    sh_patch = client.patch(f"/api/shifts/{sh_id}", headers=mgr_headers, json={"name": "Ca Phụ Cập Nhật"})
    assert sh_patch.status_code == 200

    assert client.delete("/api/shifts/1", headers=mgr_headers).status_code == 400
    assert client.delete(f"/api/shifts/{sh_id}", headers=mgr_headers).status_code == 200
