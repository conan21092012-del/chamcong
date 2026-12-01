import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import worker from "../src/worker.js";

function createD1Mock() {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  const makeStmt = (sql, boundArgs = []) => ({
    bind(...args) {
      return makeStmt(sql, args);
    },
    async first() {
      const row = sqlite.query(sql).get(...boundArgs);
      return row ?? null;
    },
    async all() {
      const results = sqlite.query(sql).all(...boundArgs);
      return { success: true, results };
    },
    async run() {
      const info = sqlite.query(sql).run(...boundArgs);
      return {
        success: true,
        meta: {
          last_row_id: Number(info.lastInsertRowid || 0),
          changes: Number(info.changes || 0),
        },
      };
    },
  });

  return {
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      const results = [];
      for (const s of stmts) {
        results.push(await s.run());
      }
      return results;
    },
  };
}

async function req(env, path, opts = {}) {
  const r = new Request(`https://chamcong.conan21092012.workers.dev${path}`, {
    method: opts.method || "GET",
    headers: {
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return worker.fetch(r, env);
}

// 1. Missing DB returns 503 cleanly
{
  const res = await req({}, "/api/bootstrap");
  assert.equal(res.status, 503);
}

const env = {
  DB: createD1Mock(),
  ASSETS: {
    fetch: async () => new Response("<html>ok</html>", { status: 200 }),
  },
};

// 2. Bootstrap seeds D1
{
  const res = await req(env, "/api/bootstrap");
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.stores.length >= 2);
  assert.ok(data.shifts.length >= 4);
  assert.equal(data.accounts.length, 5);
}

// 3. Login & Check-in/Check-out
const loginStaff = await (await req(env, "/api/auth/login", { method: "POST", body: { emp_code: "NV001", pin: "1234" } })).json();
assert.ok(loginStaff.token);
const staffToken = loginStaff.token;

const ciRes = await req(env, "/api/attendance/check-in", {
  method: "POST",
  token: staffToken,
  body: { shift_id: 1, store_id: 1, lat: 10.7731, lng: 106.703, note: "Worker check-in" },
});
assert.equal(ciRes.status, 200);
const ciData = await ciRes.json();
assert.equal(ciData.attendance.check_in_distance_m, 0);

const coRes = await req(env, "/api/attendance/check-out", {
  method: "POST",
  token: staffToken,
  body: { attendance_id: ciData.attendance.id, daily_sales: 4500000, orders_count: 5, note: "Done" },
});
assert.equal(coRes.status, 200);
const coData = await coRes.json();
assert.equal(coData.attendance.daily_sales, 4500000);

// 4. Manager login, create manager, add bonus, export .xlsx
const loginMgr = await (await req(env, "/api/auth/login", { method: "POST", body: { emp_code: "QL001", pin: "9999" } })).json();
const mgrToken = loginMgr.token;

const newMgr = await req(env, "/api/employees", {
  method: "POST",
  token: mgrToken,
  body: {
    emp_code: "QL002",
    full_name: "Quản Lý Mới",
    role: "manager",
    pin: "8888",
    store_id: 1,
    default_shift_id: 4,
    base_salary: 70000,
    allowance: 1000000,
    commission_rate: 1.0,
  },
});
assert.equal(newMgr.status, 201);

const bonusMonth = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
const curDay = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
const adjRes = await req(env, `/api/attendance/logs/${ciData.attendance.id}`, {
  method: "PATCH",
  token: mgrToken,
  body: { check_in_time: `${curDay}T08:00:00`, check_out_time: `${curDay}T12:00:00` },
});
assert.equal(adjRes.status, 200);

const bonusRes = await req(env, "/api/bonuses", {
  method: "POST",
  token: mgrToken,
  body: { employee_id: 2, bonus_month: bonusMonth, amount: 500000, reason: "Thưởng nóng" },
});
assert.equal(bonusRes.status, 201);

const payrollCheck = await (await req(env, `/api/payroll?month=${bonusMonth}`, { token: mgrToken })).json();
const nv1 = payrollCheck.rows.find((r) => r.emp_code === "NV001");
assert.equal(nv1.total_hours, 4);
assert.equal(nv1.base_salary, 35000);
assert.equal(nv1.base_pay, 140000);
assert.equal(nv1.commission_pay, 112500);
assert.equal(nv1.bonus_total, 500000);
assert.equal(nv1.net_salary, 752500);

const payrollXlsxRes = await req(env, `/api/payroll/export?month=${bonusMonth}`, { token: mgrToken });
assert.equal(payrollXlsxRes.status, 200);
assert.equal(
  payrollXlsxRes.headers.get("content-type"),
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
);
const payrollBytes = new Uint8Array(await payrollXlsxRes.arrayBuffer());
await Bun.write("tests/tmp_worker_payroll.xlsx", payrollBytes);

const attXlsxRes = await req(env, `/api/attendance/export?month=${bonusMonth}`, { token: staffToken });
assert.equal(attXlsxRes.status, 200);
const attBytes = new Uint8Array(await attXlsxRes.arrayBuffer());
await Bun.write("tests/tmp_worker_att.xlsx", attBytes);

// 5. Store & Shift edit / delete
const stCreate = await req(env, "/api/stores", {
  method: "POST",
  token: mgrToken,
  body: { code: "CH99", name: "Cửa hàng Tạm", address: "123 ABC", lat: 10.77, lng: 106.7, radius_m: 200 },
});
assert.equal(stCreate.status, 201);
const newStoreId = (await stCreate.json()).id;

const stEdit = await req(env, `/api/stores/${newStoreId}`, {
  method: "PATCH",
  token: mgrToken,
  body: { name: "Cửa hàng Đã Sửa", radius_m: 400 },
});
assert.equal(stEdit.status, 200);

const stDelUsed = await req(env, "/api/stores/1", { method: "DELETE", token: mgrToken });
assert.equal(stDelUsed.status, 400);

const stDelOk = await req(env, `/api/stores/${newStoreId}`, { method: "DELETE", token: mgrToken });
assert.equal(stDelOk.status, 200);

const shCreate = await req(env, "/api/shifts", {
  method: "POST",
  token: mgrToken,
  body: { code: "CA_TEST", name: "Ca Test", start_time: "09:00", end_time: "12:00", grace_minutes: 5, standard_hours: 3 },
});
assert.equal(shCreate.status, 201);
const newShiftId = (await shCreate.json()).id;
assert.equal((await req(env, `/api/shifts/${newShiftId}`, { method: "PATCH", token: mgrToken, body: { name: "Ca Test 2" } })).status, 200);
assert.equal((await req(env, "/api/shifts/1", { method: "DELETE", token: mgrToken })).status, 400);
assert.equal((await req(env, `/api/shifts/${newShiftId}`, { method: "DELETE", token: mgrToken })).status, 200);

console.log("Worker integration tests PASSED:", {
  payrollXlsxBytes: payrollBytes.length,
  attXlsxBytes: attBytes.length,
});
