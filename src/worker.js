import { buildXlsxBytes } from "./xlsx.js";

const XLSX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DEFAULT_SESSION_SECRET = "sales-attendance-secret-key-2026";
const VN_OFFSET_MS = 7 * 3600 * 1000;

const STATUS_LABELS_VI = {
  present: "Đúng giờ",
  late: "Đi muộn",
  early_leave: "Về sớm",
  late_and_early: "Muộn & Về sớm",
  on_leave: "Nghỉ phép",
  absent: "Vắng",
};

const ATTENDANCE_XLSX_HEADERS = [
  "Ngày", "Mã NV", "Họ và tên", "Cửa hàng", "Ca làm việc",
  "Giờ Check-in", "Khoảng cách GPS (m)", "Giờ Check-out",
  "Đi muộn (phút)", "Về sớm (phút)", "Giờ công", "Tăng ca (giờ)",
  "Doanh số (VNĐ)", "Số đơn hàng", "Trạng thái", "Duyệt công",
  "Ghi chú vào ca", "Ghi chú tan ca",
];

let schemaReady = false;

// -------------------- Time & Math Helpers (Vietnam UTC+7) --------------------

function getVnNow() {
  const vn = new Date(Date.now() + VN_OFFSET_MS);
  const iso = vn.toISOString().slice(0, 19);
  return {
    vnDate: vn,
    iso,
    dateStr: iso.slice(0, 10),
    monthStr: iso.slice(0, 7),
    epochSec: Math.floor(Date.now() / 1000),
  };
}

function addDaysToDateStr(dateStr, deltaDays) {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function parseVnLocalToMs(isoStr) {
  if (!isoStr || typeof isoStr !== "string") return null;
  const normalized = isoStr.length === 16 ? `${isoStr}:00` : isoStr;
  const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!match) return null;
  const [, y, m, d, hh, mm, ss = "00"] = match;
  return Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss));
}

function formatMsAsVnIso(ms) {
  return new Date(ms).toISOString().slice(0, 19);
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const r = 6371000.0;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dPhi = toRad(lat2 - lat1);
  const dLambda = toRad(lng2 - lng1);
  const a = Math.sin(dPhi / 2) ** 2 + Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
  return Math.round(2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
}

function computeAttendanceMetrics({
  workDate,
  shiftStart,
  shiftEnd,
  graceMinutes,
  standardHours,
  checkInIso,
  checkOutIso,
}) {
  const shStartMs = parseVnLocalToMs(`${workDate}T${shiftStart}:00`);
  let shEndMs = parseVnLocalToMs(`${workDate}T${shiftEnd}:00`);
  if (shEndMs <= shStartMs) {
    shEndMs += 24 * 3600 * 1000;
  }

  const ciMs = checkInIso ? parseVnLocalToMs(checkInIso) : null;
  const coMs = checkOutIso ? parseVnLocalToMs(checkOutIso) : null;
  if (checkInIso && ciMs === null) throw new Error("INVALID_DATETIME");
  if (checkOutIso && coMs === null) throw new Error("INVALID_DATETIME");

  let lateMinutes = 0;
  let earlyLeaveMinutes = 0;
  let workHours = 0.0;
  let overtimeHours = 0.0;

  if (ciMs !== null) {
    const diffMin = Math.floor((ciMs - shStartMs) / 60000);
    if (diffMin > graceMinutes) lateMinutes = diffMin;
  }

  if (coMs !== null) {
    const earlyDiff = Math.floor((shEndMs - coMs) / 60000);
    if (earlyDiff > 5) earlyLeaveMinutes = earlyDiff;
  }

  if (ciMs !== null && coMs !== null && coMs > ciMs) {
    workHours = Math.round(((coMs - ciMs) / 3600000) * 100) / 100;
    overtimeHours = Math.round(Math.max(0, workHours - standardHours) * 100) / 100;
  }

  let status = "present";
  if (lateMinutes > 0 && earlyLeaveMinutes > 0) status = "late_and_early";
  else if (lateMinutes > 0) status = "late";
  else if (earlyLeaveMinutes > 0) status = "early_leave";

  return {
    late_minutes: lateMinutes,
    early_leave_minutes: earlyLeaveMinutes,
    work_hours: workHours,
    overtime_hours: overtimeHours,
    status,
  };
}

// -------------------- Crypto Helpers (PBKDF2 & HMAC) --------------------

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualStr(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hashPin(pin, salt = null) {
  if (!salt) {
    const rand = new Uint8Array(8);
    crypto.getRandomValues(rand);
    salt = bytesToHex(rand);
  }
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: enc.encode(salt), iterations: 10000, hash: "SHA-256" },
    key,
    256
  );
  return `${salt}$${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyPin(pin, storedHash) {
  if (!storedHash || !storedHash.includes("$")) return false;
  const [salt, expected] = storedHash.split("$", 2);
  const actual = await hashPin(pin, salt);
  return timingSafeEqualStr(actual.split("$", 2)[1], expected);
}

async function signHmacHex(payload, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return bytesToHex(new Uint8Array(sig));
}

function base64UrlEncode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlDecode(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob(b64.replaceAll("-", "+").replaceAll("_", "/") + pad);
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function createSessionToken(empId, role, secret) {
  const exp = Math.floor(Date.now() / 1000) + 7 * 86400;
  const payload = `${empId}:${role}:${exp}`;
  const sig = await signHmacHex(payload, secret);
  return base64UrlEncode(`${payload}:${sig}`);
}

async function parseSessionToken(token, secret) {
  try {
    const decoded = base64UrlDecode(token);
    const parts = decoded.split(":");
    if (parts.length !== 4) return null;
    const [empIdS, role, expS, sig] = parts;
    const expected = await signHmacHex(`${empIdS}:${role}:${expS}`, secret);
    if (!timingSafeEqualStr(sig, expected)) return null;
    if (Number(expS) < Math.floor(Date.now() / 1000)) return null;
    return { id: Number(empIdS), role };
  } catch {
    return null;
  }
}

// -------------------- D1 Database Initialization & Seed --------------------

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS stores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    address TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    radius_m INTEGER NOT NULL DEFAULT 250,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS shifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    grace_minutes INTEGER NOT NULL DEFAULT 10,
    standard_hours REAL NOT NULL DEFAULT 4.0
  )`,
  `CREATE TABLE IF NOT EXISTS employees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    emp_code TEXT UNIQUE NOT NULL,
    full_name TEXT NOT NULL,
    phone TEXT DEFAULT '',
    email TEXT DEFAULT '',
    role TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('staff', 'manager')),
    pin_hash TEXT NOT NULL,
    store_id INTEGER REFERENCES stores(id),
    default_shift_id INTEGER REFERENCES shifts(id),
    base_salary INTEGER NOT NULL DEFAULT 35000,
    allowance INTEGER NOT NULL DEFAULT 0,
    commission_rate REAL NOT NULL DEFAULT 2.0,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS attendance_logs (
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
  )`,
  `CREATE TABLE IF NOT EXISTS leave_requests (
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
  )`,
  `CREATE TABLE IF NOT EXISTS employee_bonuses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    bonus_month TEXT NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL,
    created_by INTEGER REFERENCES employees(id),
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance_logs(work_date)`,
  `CREATE INDEX IF NOT EXISTS idx_attendance_emp_date ON attendance_logs(employee_id, work_date)`,
  `CREATE INDEX IF NOT EXISTS idx_leave_status ON leave_requests(status)`,
  `CREATE INDEX IF NOT EXISTS idx_bonuses_emp_month ON employee_bonuses(employee_id, bonus_month)`,
];

async function ensureDbReady(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA_STATEMENTS.map((s) => db.prepare(s)));

  const migrated = await db.prepare("SELECT value FROM app_settings WHERE key = 'hourly_wage_migrated_v1'").first();
  if (!migrated) {
    await db.batch([
      db.prepare("UPDATE employees SET base_salary = CAST(ROUND(base_salary / 208.0 / 1000.0) * 1000 AS INTEGER) WHERE base_salary >= 500000"),
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('hourly_wage_migrated_v1', '1')"),
    ]);
  }

  const countRow = await db.prepare("SELECT COUNT(*) AS cnt FROM stores").first();
  if (Number(countRow?.cnt || 0) === 0) {
    const { iso: nowIso, dateStr: todayStr } = getVnNow();
    await db.batch([
      db
        .prepare("INSERT INTO stores (code, name, address, lat, lng, radius_m, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind("CH01", "Showroom Quận 1", "123 Nguyễn Huệ, P. Bến Nghé, Q.1, TP.HCM", 10.7731, 106.703, 300, nowIso),
      db
        .prepare("INSERT INTO stores (code, name, address, lat, lng, radius_m, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind("CH02", "Cửa hàng Quận 3", "45 Võ Văn Tần, P. Võ Thị Sáu, Q.3, TP.HCM", 10.7775, 106.6908, 300, nowIso),
      db
        .prepare("INSERT INTO shifts (code, name, start_time, end_time, grace_minutes, standard_hours) VALUES (?, ?, ?, ?, ?, ?)")
        .bind("CA_SANG", "Ca Sáng", "08:00", "12:00", 10, 4.0),
      db
        .prepare("INSERT INTO shifts (code, name, start_time, end_time, grace_minutes, standard_hours) VALUES (?, ?, ?, ?, ?, ?)")
        .bind("CA_CHIEU", "Ca Chiều", "13:00", "17:30", 10, 4.5),
      db
        .prepare("INSERT INTO shifts (code, name, start_time, end_time, grace_minutes, standard_hours) VALUES (?, ?, ?, ?, ?, ?)")
        .bind("CA_TOI", "Ca Tối", "17:30", "21:30", 10, 4.0),
      db
        .prepare("INSERT INTO shifts (code, name, start_time, end_time, grace_minutes, standard_hours) VALUES (?, ?, ?, ?, ?, ?)")
        .bind("CA_HC", "Ca Hành Chính", "08:30", "17:30", 15, 8.0),
    ]);

    const pin9999 = await hashPin("9999");
    const pin1234 = await hashPin("1234");
    const empStmts = [
      ["QL001", "Nguyễn Minh Anh", "0901234560", "minhanh@sales.vn", "manager", pin9999, 1, 4, 75000, 0, 1.0],
      ["NV001", "Trần Bảo Ngọc", "0901234561", "baongoc@sales.vn", "staff", pin1234, 1, 1, 35000, 0, 2.5],
      ["NV002", "Lê Hoàng Nam", "0901234562", "hoangnam@sales.vn", "staff", pin1234, 1, 2, 32000, 0, 2.0],
      ["NV003", "Phạm Thùy Linh", "0901234563", "thuylinh@sales.vn", "staff", pin1234, 1, 4, 38000, 0, 3.0],
      ["NV004", "Võ Quốc Huy", "0901234564", "quochuy@sales.vn", "staff", pin1234, 2, 3, 34000, 0, 2.5],
    ].map((e) =>
      db
        .prepare(
          `INSERT INTO employees (
            emp_code, full_name, phone, email, role, pin_hash,
            store_id, default_shift_id, base_salary, allowance, commission_rate, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`
        )
        .bind(...e, nowIso)
    );
    await db.batch(empStmts);

    const shiftsRes = await db.prepare("SELECT * FROM shifts").all();
    const storesRes = await db.prepare("SELECT * FROM stores").all();
    const shiftMap = Object.fromEntries((shiftsRes.results || []).map((r) => [r.id, r]));
    const storeMap = Object.fromEntries((storesRes.results || []).map((r) => [r.id, r]));

    const samplePatterns = [
      [2, 1, 1, 0, 5, 6850000, 7],
      [3, 2, 1, 15, 0, 5400000, 5],
      [4, 4, 1, -5, 30, 11200000, 11],
      [5, 3, 2, 4, 10, 4950000, 6],
    ];

    const logStmts = [];
    for (let daysAgo = 6; daysAgo >= 1; daysAgo--) {
      const dStr = addDaysToDateStr(todayStr, -daysAgo);
      const dayOfWeek = new Date(`${dStr}T00:00:00Z`).getUTCDay();
      if (dayOfWeek === 0) continue; // Sunday off

      samplePatterns.forEach(([empId, shiftId, storeId, inOff, outOff, baseSales, baseOrders], idx) => {
        const sh = shiftMap[shiftId];
        const st = storeMap[storeId];
        if (!sh || !st) return;

        const actualInOff = inOff + ((daysAgo + idx) % 3) * 4 - 2;
        const actualOutOff = outOff + ((daysAgo * 2 + idx) % 4) * 5;
        const ciMs = parseVnLocalToMs(`${dStr}T${sh.start_time}:00`) + actualInOff * 60000;
        const coMs = parseVnLocalToMs(`${dStr}T${sh.end_time}:00`) + actualOutOff * 60000;

        const lateMin = actualInOff > sh.grace_minutes ? Math.max(0, actualInOff) : 0;
        const earlyMin = Math.max(0, -actualOutOff);
        const workedH = Math.round(Math.max(0, (coMs - ciMs) / 3600000) * 100) / 100;
        const otH = Math.round(Math.max(0, workedH - sh.standard_hours) * 100) / 100;
        let status = lateMin > 0 ? "late" : "present";
        if (earlyMin > 5) status = lateMin > 0 ? "late_and_early" : "early_leave";

        const sales = baseSales + ((daysAgo * 350000 + idx * 450000) % 2500000);
        const orders = baseOrders + ((daysAgo + idx) % 4);

        logStmts.push(
          db
            .prepare(
              `INSERT INTO attendance_logs (
                employee_id, work_date, shift_id, store_id,
                check_in_time, check_in_lat, check_in_lng, check_in_distance_m, check_in_note,
                check_out_time, check_out_lat, check_out_lng, check_out_distance_m, check_out_note,
                status, late_minutes, early_leave_minutes, work_hours, overtime_hours,
                daily_sales, orders_count, approved, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
            )
            .bind(
              empId, dStr, shiftId, storeId,
              formatMsAsVnIso(ciMs), st.lat, st.lng, 24.5, "Check-in tại cửa hàng",
              formatMsAsVnIso(coMs), st.lat, st.lng, 28.0, "Hoàn tất bàn giao ca",
              status, lateMin, earlyMin, workedH, otH,
              sales, orders, nowIso
            )
        );
      });
    }

    logStmts.push(
      db
        .prepare(
          `INSERT INTO leave_requests (employee_id, request_type, target_date, shift_id, reason, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?)`
        )
        .bind(3, "late_explain", addDaysToDateStr(todayStr, -1), 2, "Kẹt xe tuyến đường Nguyễn Thị Minh Khai", nowIso)
    );

    await db.batch(logStmts);
  }
  schemaReady = true;
}

// -------------------- Response & Auth Helpers --------------------

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function errorResponse(detail, status = 400) {
  return jsonResponse({ detail }, status);
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function getCurrentUser(request, env) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return { error: errorResponse("Vui lòng đăng nhập", 401) };
  const token = auth.slice(7).trim();
  const secret = env.APP_SESSION_SECRET || DEFAULT_SESSION_SECRET;
  const parsed = await parseSessionToken(token, secret);
  if (!parsed) {
    return { error: errorResponse("Phiên đăng nhập không hợp lệ hoặc đã hết hạn", 401) };
  }
  const row = await env.DB
    .prepare(
      `SELECT e.id, e.emp_code, e.full_name, e.phone, e.email, e.role,
              e.store_id, e.default_shift_id, e.base_salary, e.allowance, e.commission_rate, e.status,
              s.name AS store_name, s.code AS store_code,
              sh.name AS shift_name, sh.start_time AS shift_start, sh.end_time AS shift_end
       FROM employees e
       LEFT JOIN stores s ON s.id = e.store_id
       LEFT JOIN shifts sh ON sh.id = e.default_shift_id
       WHERE e.id = ?`
    )
    .bind(parsed.id)
    .first();

  if (!row || row.status !== "active") {
    return { error: errorResponse("Tài khoản không tồn tại hoặc đã bị khóa", 401) };
  }
  return { user: row };
}

function requireManager(user) {
  if (user.role !== "manager") {
    return errorResponse("Chỉ quản lý mới có quyền thực hiện thao tác này", 403);
  }
  return null;
}

// -------------------- Shared Query Helpers --------------------

async function queryAttendanceLogs(db, user, opts = {}) {
  const {
    workDate = null,
    month = null,
    employeeId = null,
    storeId = null,
    statusFilter = null,
    limit = 200,
    includePhotos = true,
  } = opts;

  const photoCols = includePhotos
    ? `CASE WHEN length(a.check_in_photo) > 0 THEN 1 ELSE 0 END AS has_in_photo,
       a.check_in_photo,
       CASE WHEN length(a.check_out_photo) > 0 THEN 1 ELSE 0 END AS has_out_photo,
       a.check_out_photo,`
    : "";

  let sql = `
    SELECT a.id, a.employee_id, e.emp_code, e.full_name, e.role,
           a.work_date, a.shift_id, sh.name AS shift_name, sh.start_time, sh.end_time,
           a.store_id, st.name AS store_name, st.radius_m,
           a.check_in_time, a.check_in_distance_m, a.check_in_note,
           a.check_out_time, a.check_out_distance_m, a.check_out_note,
           ${photoCols}
           a.status, a.late_minutes, a.early_leave_minutes,
           a.work_hours, a.overtime_hours, a.daily_sales, a.orders_count,
           a.approved, a.updated_at
    FROM attendance_logs a
    JOIN employees e ON e.id = a.employee_id
    JOIN shifts sh ON sh.id = a.shift_id
    JOIN stores st ON st.id = a.store_id
    WHERE 1=1
  `;
  const params = [];

  if (user.role !== "manager") {
    sql += " AND a.employee_id = ?";
    params.push(user.id);
  } else if (employeeId) {
    sql += " AND a.employee_id = ?";
    params.push(Number(employeeId));
  }

  if (workDate) {
    sql += " AND a.work_date = ?";
    params.push(workDate);
  } else if (month) {
    sql += " AND substr(a.work_date, 1, 7) = ?";
    params.push(month);
  }

  if (storeId) {
    sql += " AND a.store_id = ?";
    params.push(Number(storeId));
  }
  if (statusFilter) {
    sql += " AND a.status = ?";
    params.push(statusFilter);
  }

  sql += " ORDER BY a.work_date DESC, a.check_in_time DESC LIMIT ?";
  params.push(Number(limit));

  const res = await db.prepare(sql).bind(...params).all();
  return res.results || [];
}

function attendanceRowsForXlsx(logs) {
  const fmtTimePart = (iso) => (!iso ? "" : iso.length >= 19 ? iso.slice(11, 19) : iso);
  return logs.map((l) => [
    l.work_date,
    l.emp_code,
    l.full_name,
    l.store_name,
    `${l.shift_name} (${l.start_time}-${l.end_time})`,
    fmtTimePart(l.check_in_time),
    l.check_in_distance_m !== null && l.check_in_distance_m !== undefined ? l.check_in_distance_m : "",
    fmtTimePart(l.check_out_time),
    Number(l.late_minutes || 0),
    Number(l.early_leave_minutes || 0),
    Number(l.work_hours || 0),
    Number(l.overtime_hours || 0),
    Number(l.daily_sales || 0),
    Number(l.orders_count || 0),
    STATUS_LABELS_VI[l.status] || l.status,
    l.approved ? "Đã duyệt" : "Không duyệt",
    l.check_in_note || "",
    l.check_out_note || "",
  ]);
}

async function buildPayrollRows(db, month, storeId = null, employeeId = null) {
  let empSql = `
    SELECT e.id, e.emp_code, e.full_name, e.role, e.base_salary, e.allowance, e.commission_rate,
           s.name AS store_name, sh.name AS default_shift_name
    FROM employees e
    LEFT JOIN stores s ON s.id = e.store_id
    LEFT JOIN shifts sh ON sh.id = e.default_shift_id
    WHERE e.status = 'active'
  `;
  const params = [];
  if (storeId) {
    empSql += " AND e.store_id = ?";
    params.push(Number(storeId));
  }
  if (employeeId) {
    empSql += " AND e.id = ?";
    params.push(Number(employeeId));
  }
  empSql += " ORDER BY e.emp_code";

  const emps = (await db.prepare(empSql).bind(...params).all()).results || [];
  const rows = [];

  for (const emp of emps) {
    const agg = await db
      .prepare(
        `SELECT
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
           AND approved = 1`
      )
      .bind(emp.id, month)
      .first();

    const bonusRow = await db
      .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM employee_bonuses WHERE employee_id = ? AND bonus_month = ?")
      .bind(emp.id, month)
      .first();

    const totalHours = Math.round(Number(agg?.total_hours || 0) * 100) / 100;
    const overtimeHours = Math.round(Number(agg?.overtime_hours || 0) * 100) / 100;
    const hourlyRate = Number(emp.base_salary || 0);
    const basePay = Math.round(totalHours * hourlyRate);
    const overtimePay = 0;
    const totalSales = Number(agg?.total_sales || 0);
    const commissionPay = Math.round(totalSales * (Number(emp.commission_rate || 0) / 100.0));
    const totalShifts = Number(agg?.total_shifts || 0);
    const allowance = totalShifts > 0 ? Number(emp.allowance || 0) : 0;
    const bonusTotal = Number(bonusRow?.total || 0);
    const lateCount = Number(agg?.late_count || 0);
    const latePenalty = lateCount * 50000;
    const netSalary = Math.max(0, basePay + commissionPay + allowance + bonusTotal - latePenalty);

    rows.push({
      employee_id: emp.id,
      emp_code: emp.emp_code,
      full_name: emp.full_name,
      role: emp.role,
      store_name: emp.store_name,
      base_salary: Number(emp.base_salary || 0),
      allowance,
      bonus_total: bonusTotal,
      commission_rate: Number(emp.commission_rate || 0),
      total_days: Number(agg?.total_days || 0),
      total_shifts: totalShifts,
      total_hours: totalHours,
      overtime_hours: overtimeHours,
      late_count: lateCount,
      total_late_minutes: Number(agg?.total_late_minutes || 0),
      total_sales: totalSales,
      total_orders: Number(agg?.total_orders || 0),
      base_pay: basePay,
      overtime_pay: overtimePay,
      commission_pay: commissionPay,
      late_penalty: latePenalty,
      net_salary: netSalary,
    });
  }
  return rows;
}

// -------------------- Main Worker Entrypoint --------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    // Serve static assets & PWA files
    if (!path.startsWith("/api/")) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response("ASSETS binding missing", { status: 500 });
    }

    // Ensure Cloudflare D1 is bound
    if (!env.DB) {
      return errorResponse(
        "Chưa gắn Cloudflare D1 database (biến DB). Hãy tạo D1 database và gắn binding tên DB trong Cloudflare Dashboard hoặc wrangler.jsonc.",
        503
      );
    }

    try {
      await ensureDbReady(env.DB);
    } catch (err) {
      return errorResponse(`Lỗi khởi tạo D1 database: ${err.message}`, 500);
    }

    const db = env.DB;
    const secret = env.APP_SESSION_SECRET || DEFAULT_SESSION_SECRET;
    const vnNow = getVnNow();

    try {
      // Public APIs
      if (method === "GET" && path === "/api/health") {
        await db.prepare("SELECT 1").first();
        return jsonResponse({ ok: true, db: "cloudflare-d1", server_time: vnNow.iso });
      }

      if (method === "GET" && path === "/api/server-info") {
        return jsonResponse({
          lan_ips: [],
          lan_urls: [url.origin],
          local_url: url.origin,
        });
      }

      if (method === "GET" && path === "/api/bootstrap") {
        const stores = (await db.prepare("SELECT * FROM stores ORDER BY code").all()).results || [];
        const shifts = (await db.prepare("SELECT * FROM shifts ORDER BY start_time").all()).results || [];
        const accounts =
          (
            await db
              .prepare(
                `SELECT emp_code, full_name, role, s.name AS store_name
                 FROM employees e
                 LEFT JOIN stores s ON s.id = e.store_id
                 WHERE e.status = 'active'
                 ORDER BY CASE WHEN role = 'manager' THEN 0 ELSE 1 END, emp_code`
              )
              .all()
          ).results || [];
        return jsonResponse({ stores, shifts, accounts });
      }

      if (method === "POST" && path === "/api/auth/login") {
        const body = await readJsonBody(request);
        if (!body || !body.emp_code || !body.pin) {
          return errorResponse("Vui lòng nhập mã nhân viên và mã PIN", 400);
        }
        const row = await db
          .prepare(
            `SELECT e.*, s.name AS store_name, s.code AS store_code,
                    sh.name AS shift_name, sh.start_time AS shift_start, sh.end_time AS shift_end
             FROM employees e
             LEFT JOIN stores s ON s.id = e.store_id
             LEFT JOIN shifts sh ON sh.id = e.default_shift_id
             WHERE UPPER(e.emp_code) = UPPER(?)`
          )
          .bind(String(body.emp_code).trim())
          .first();

        if (!row || !(await verifyPin(String(body.pin).trim(), row.pin_hash))) {
          return errorResponse("Sai mã nhân viên hoặc mã PIN", 401);
        }
        if (row.status !== "active") {
          return errorResponse("Tài khoản nhân viên đang tạm khóa", 403);
        }
        const userObj = { ...row };
        delete userObj.pin_hash;
        const token = await createSessionToken(row.id, row.role, secret);
        return jsonResponse({ token, user: userObj });
      }

      // Authenticated APIs
      const authRes = await getCurrentUser(request, env);
      if (authRes.error) return authRes.error;
      const user = authRes.user;

      if (method === "GET" && path === "/api/me") {
        return jsonResponse({ user });
      }

      if (method === "GET" && path === "/api/attendance/today") {
        const logs =
          (
            await db
              .prepare(
                `SELECT a.*, sh.name AS shift_name, sh.start_time, sh.end_time,
                        st.name AS store_name, st.radius_m
                 FROM attendance_logs a
                 JOIN shifts sh ON sh.id = a.shift_id
                 JOIN stores st ON st.id = a.store_id
                 WHERE a.employee_id = ? AND a.work_date = ?
                 ORDER BY a.id DESC`
              )
              .bind(user.id, vnNow.dateStr)
              .all()
          ).results || [];

        let openLog = logs.find((item) => !item.check_out_time) || null;
        if (!openLog) {
          openLog =
            (await db
              .prepare(
                `SELECT a.*, sh.name AS shift_name, sh.start_time, sh.end_time,
                        st.name AS store_name, st.radius_m
                 FROM attendance_logs a
                 JOIN shifts sh ON sh.id = a.shift_id
                 JOIN stores st ON st.id = a.store_id
                 WHERE a.employee_id = ? AND a.check_out_time IS NULL
                 ORDER BY a.id DESC LIMIT 1`
              )
              .bind(user.id)
              .first()) || null;
        }
        return jsonResponse({ work_date: vnNow.dateStr, logs, open_log: openLog });
      }

      if (method === "POST" && path === "/api/attendance/check-in") {
        const body = await readJsonBody(request);
        if (!body || !body.shift_id || !body.store_id) {
          return errorResponse("Thiếu thông tin ca làm việc hoặc cửa hàng", 400);
        }
        const photo = String(body.photo || "");
        if (photo.length > 1500000) {
          return errorResponse("Ảnh xác thực quá lớn (tối đa 1.5MB)", 400);
        }

        const shift = await db.prepare("SELECT * FROM shifts WHERE id = ?").bind(Number(body.shift_id)).first();
        const store = await db.prepare("SELECT * FROM stores WHERE id = ?").bind(Number(body.store_id)).first();
        if (!shift || !store) {
          return errorResponse("Không tìm thấy ca làm việc hoặc cửa hàng", 404);
        }

        const existing = await db
          .prepare("SELECT id FROM attendance_logs WHERE employee_id = ? AND work_date = ? AND shift_id = ?")
          .bind(user.id, vnNow.dateStr, Number(body.shift_id))
          .first();
        if (existing) {
          return errorResponse("Bạn đã check-in ca này trong hôm nay rồi", 400);
        }

        let distanceM = null;
        if (body.lat !== null && body.lat !== undefined && body.lng !== null && body.lng !== undefined) {
          distanceM = haversineMeters(Number(body.lat), Number(body.lng), store.lat, store.lng);
        }

        const metrics = computeAttendanceMetrics({
          workDate: vnNow.dateStr,
          shiftStart: shift.start_time,
          shiftEnd: shift.end_time,
          graceMinutes: shift.grace_minutes,
          standardHours: shift.standard_hours,
          checkInIso: vnNow.iso,
          checkOutIso: null,
        });

        const res = await db
          .prepare(
            `INSERT INTO attendance_logs (
              employee_id, work_date, shift_id, store_id,
              check_in_time, check_in_lat, check_in_lng, check_in_distance_m,
              check_in_note, check_in_photo,
              status, late_minutes, early_leave_minutes, work_hours, overtime_hours,
              approved, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1, ?)`
          )
          .bind(
            user.id,
            vnNow.dateStr,
            Number(body.shift_id),
            Number(body.store_id),
            vnNow.iso,
            body.lat ?? null,
            body.lng ?? null,
            distanceM,
            String(body.note || "").trim(),
            photo,
            metrics.status,
            metrics.late_minutes,
            vnNow.iso
          )
          .run();

        const created = await db
          .prepare(
            `SELECT a.*, sh.name AS shift_name, st.name AS store_name
             FROM attendance_logs a
             JOIN shifts sh ON sh.id = a.shift_id
             JOIN stores st ON st.id = a.store_id
             WHERE a.id = ?`
          )
          .bind(res.meta.last_row_id)
          .first();

        return jsonResponse({
          message: "Check-in thành công",
          attendance: created,
          outside_geofence: distanceM !== null && distanceM > store.radius_m,
        });
      }

      if (method === "POST" && path === "/api/attendance/check-out") {
        const body = await readJsonBody(request);
        if (!body) return errorResponse("Dữ liệu không hợp lệ", 400);
        const photo = String(body.photo || "");
        if (photo.length > 1500000) {
          return errorResponse("Ảnh xác thực quá lớn (tối đa 1.5MB)", 400);
        }

        const log = body.attendance_id
          ? await db
              .prepare("SELECT * FROM attendance_logs WHERE id = ? AND employee_id = ?")
              .bind(Number(body.attendance_id), user.id)
              .first()
          : await db
              .prepare("SELECT * FROM attendance_logs WHERE employee_id = ? AND check_out_time IS NULL ORDER BY id DESC LIMIT 1")
              .bind(user.id)
              .first();

        if (!log) return errorResponse("Không tìm thấy lượt check-in đang mở để check-out", 400);
        if (log.check_out_time) return errorResponse("Ca làm việc này đã check-out rồi", 400);

        const shift = await db.prepare("SELECT * FROM shifts WHERE id = ?").bind(log.shift_id).first();
        const store = await db.prepare("SELECT * FROM stores WHERE id = ?").bind(log.store_id).first();

        let distanceM = null;
        if (body.lat !== null && body.lat !== undefined && body.lng !== null && body.lng !== undefined && store) {
          distanceM = haversineMeters(Number(body.lat), Number(body.lng), store.lat, store.lng);
        }

        const metrics = computeAttendanceMetrics({
          workDate: log.work_date,
          shiftStart: shift.start_time,
          shiftEnd: shift.end_time,
          graceMinutes: shift.grace_minutes,
          standardHours: shift.standard_hours,
          checkInIso: log.check_in_time,
          checkOutIso: vnNow.iso,
        });

        await db
          .prepare(
            `UPDATE attendance_logs
             SET check_out_time = ?, check_out_lat = ?, check_out_lng = ?, check_out_distance_m = ?,
                 check_out_note = ?, check_out_photo = ?, status = ?, late_minutes = ?,
                 early_leave_minutes = ?, work_hours = ?, overtime_hours = ?,
                 daily_sales = ?, orders_count = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            vnNow.iso,
            body.lat ?? null,
            body.lng ?? null,
            distanceM,
            String(body.note || "").trim(),
            photo,
            metrics.status,
            metrics.late_minutes,
            metrics.early_leave_minutes,
            metrics.work_hours,
            metrics.overtime_hours,
            Math.max(0, Number(body.daily_sales || 0)),
            Math.max(0, Number(body.orders_count || 0)),
            vnNow.iso,
            log.id
          )
          .run();

        const updated = await db
          .prepare(
            `SELECT a.*, sh.name AS shift_name, st.name AS store_name
             FROM attendance_logs a
             JOIN shifts sh ON sh.id = a.shift_id
             JOIN stores st ON st.id = a.store_id
             WHERE a.id = ?`
          )
          .bind(log.id)
          .first();

        return jsonResponse({ message: "Check-out thành công", attendance: updated });
      }

      if (method === "GET" && path === "/api/attendance/logs") {
        const logs = await queryAttendanceLogs(db, user, {
          workDate: url.searchParams.get("work_date"),
          month: url.searchParams.get("month"),
          employeeId: url.searchParams.get("employee_id"),
          storeId: url.searchParams.get("store_id"),
          statusFilter: url.searchParams.get("status"),
          limit: Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") || 200))),
          includePhotos: true,
        });
        return jsonResponse({ logs });
      }

      if (method === "GET" && path === "/api/attendance/export") {
        const workDate = url.searchParams.get("work_date");
        const month = url.searchParams.get("month");
        const logs = await queryAttendanceLogs(db, user, {
          workDate,
          month,
          employeeId: url.searchParams.get("employee_id"),
          storeId: url.searchParams.get("store_id"),
          statusFilter: url.searchParams.get("status"),
          limit: 5000,
          includePhotos: false,
        });
        const scope = workDate || month || vnNow.monthStr;
        const xlsxBytes = buildXlsxBytes([
          {
            title: "Bang cham cong",
            headers: ATTENDANCE_XLSX_HEADERS,
            rows: attendanceRowsForXlsx(logs),
            moneyCols: [13],
            hoursCols: [11, 12],
          },
        ]);
        return new Response(xlsxBytes, {
          status: 200,
          headers: {
            "Content-Type": XLSX_MEDIA_TYPE,
            "Content-Disposition": `attachment; filename="bang-cham-cong-${scope}.xlsx"`,
          },
        });
      }

      const logMatch = path.match(/^\/api\/attendance\/logs\/(\d+)$/);
      if (method === "PATCH" && logMatch) {
        const errResp = requireManager(user);
        if (errResp) return errResp;

        const logId = Number(logMatch[1]);
        const body = await readJsonBody(request);
        if (!body) return errorResponse("Dữ liệu không hợp lệ", 400);

        const log = await db.prepare("SELECT * FROM attendance_logs WHERE id = ?").bind(logId).first();
        if (!log) return errorResponse("Không tìm thấy bản ghi chấm công", 404);
        const shift = await db.prepare("SELECT * FROM shifts WHERE id = ?").bind(log.shift_id).first();

        const newIn = body.check_in_time !== undefined ? body.check_in_time : log.check_in_time;
        const newOut = body.check_out_time !== undefined ? body.check_out_time : log.check_out_time;
        const newSales = body.daily_sales !== undefined ? Math.max(0, Number(body.daily_sales)) : log.daily_sales;
        const newOrders = body.orders_count !== undefined ? Math.max(0, Number(body.orders_count)) : log.orders_count;
        const newNote = body.check_out_note !== undefined ? String(body.check_out_note) : log.check_out_note;
        const newApproved = body.approved !== undefined ? (Number(body.approved) ? 1 : 0) : log.approved;

        if (body.status && !STATUS_LABELS_VI[body.status]) {
          return errorResponse("Trạng thái chấm công không hợp lệ", 400);
        }

        let metrics;
        try {
          metrics = computeAttendanceMetrics({
            workDate: log.work_date,
            shiftStart: shift.start_time,
            shiftEnd: shift.end_time,
            graceMinutes: shift.grace_minutes,
            standardHours: shift.standard_hours,
            checkInIso: newIn,
            checkOutIso: newOut,
          });
        } catch {
          return errorResponse("Định dạng thời gian không hợp lệ (cần YYYY-MM-DDTHH:MM:SS)", 400);
        }

        const finalStatus = body.status || metrics.status;
        await db
          .prepare(
            `UPDATE attendance_logs
             SET check_in_time = ?, check_out_time = ?, daily_sales = ?, orders_count = ?,
                 check_out_note = ?, approved = ?, status = ?,
                 late_minutes = ?, early_leave_minutes = ?, work_hours = ?, overtime_hours = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .bind(
            newIn,
            newOut,
            newSales,
            newOrders,
            newNote,
            newApproved,
            finalStatus,
            metrics.late_minutes,
            metrics.early_leave_minutes,
            metrics.work_hours,
            metrics.overtime_hours,
            vnNow.iso,
            logId
          )
          .run();

        return jsonResponse({ message: "Đã cập nhật bản ghi chấm công" });
      }

      if (method === "GET" && path === "/api/dashboard/summary") {
        const dStr = url.searchParams.get("target_date") || vnNow.dateStr;
        const monthStr = dStr.slice(0, 7);

        const totalStaffRow = await db
          .prepare("SELECT COUNT(*) AS cnt FROM employees WHERE status = 'active' AND role = 'staff'")
          .first();
        const totalStaff = Number(totalStaffRow?.cnt || 0);

        let todayLogs =
          (
            await db
              .prepare(
                `SELECT a.id, a.employee_id, e.emp_code, e.full_name, e.role, st.name AS store_name,
                        sh.name AS shift_name, a.check_in_time, a.check_out_time,
                        a.status, a.late_minutes, a.daily_sales, a.orders_count, a.work_hours
                 FROM attendance_logs a
                 JOIN employees e ON e.id = a.employee_id
                 JOIN stores st ON st.id = a.store_id
                 JOIN shifts sh ON sh.id = a.shift_id
                 WHERE a.work_date = ?
                 ORDER BY a.check_in_time DESC`
              )
              .bind(dStr)
              .all()
          ).results || [];

        const checkedInCount = new Set(todayLogs.filter((r) => r.role === "staff").map((r) => r.employee_id)).size;
        const workingNow = todayLogs.filter((r) => r.check_in_time && !r.check_out_time).length;
        const lateToday = todayLogs.filter((r) => Number(r.late_minutes || 0) > 0).length;
        const todaySales = todayLogs.reduce((acc, r) => acc + Number(r.daily_sales || 0), 0);
        const todayOrders = todayLogs.reduce((acc, r) => acc + Number(r.orders_count || 0), 0);

        const monthSalesRow = await db
          .prepare(
            "SELECT COALESCE(SUM(daily_sales), 0) AS s, COALESCE(SUM(orders_count), 0) AS o FROM attendance_logs WHERE substr(work_date, 1, 7) = ?"
          )
          .bind(monthStr)
          .first();

        const pendingRow = await db.prepare("SELECT COUNT(*) AS cnt FROM leave_requests WHERE status = 'pending'").first();

        if (user.role !== "manager") {
          todayLogs = todayLogs.filter((r) => r.employee_id === user.id);
        }

        return jsonResponse({
          date: dStr,
          month: monthStr,
          total_staff: totalStaff,
          checked_in_count: checkedInCount,
          working_now: workingNow,
          not_checked_in: Math.max(0, totalStaff - checkedInCount),
          late_today: lateToday,
          today_sales: todaySales,
          today_orders: todayOrders,
          month_sales: Number(monthSalesRow?.s || 0),
          month_orders: Number(monthSalesRow?.o || 0),
          pending_leaves: Number(pendingRow?.cnt || 0),
          today_logs: todayLogs,
        });
      }

      if (method === "GET" && path === "/api/payroll") {
        const targetMonth = url.searchParams.get("month") || vnNow.monthStr;
        const storeId = url.searchParams.get("store_id");
        const empFilter = user.role === "manager" ? null : user.id;
        const rows = await buildPayrollRows(db, targetMonth, storeId, empFilter);
        return jsonResponse({ month: targetMonth, rows });
      }

      if (method === "GET" && path === "/api/payroll/export") {
        const errResp = requireManager(user);
        if (errResp) return errResp;

        const targetMonth = url.searchParams.get("month") || vnNow.monthStr;
        const storeId = url.searchParams.get("store_id");
        const rows = await buildPayrollRows(db, targetMonth, storeId);

        const payrollHeaders = [
          "Mã NV", "Họ và tên", "Cửa hàng", "Số ngày công", "Số ca",
          "Giờ làm thực tế", "Lương/giờ (VNĐ)", "Số lần đi muộn", "Tổng phút muộn",
          "Doanh số (VNĐ)", "Số đơn hàng", "Lương theo giờ làm (VNĐ)",
          "Hoa hồng doanh số (VNĐ)", "Phụ cấp (VNĐ)",
          "Thưởng tháng (VNĐ)", "Khấu trừ đi muộn (VNĐ)", "Thực lĩnh (VNĐ)",
        ];
        const payrollRows = rows.map((r) => [
          r.emp_code, r.full_name, r.store_name || "",
          r.total_days, r.total_shifts, r.total_hours, r.base_salary,
          r.late_count, r.total_late_minutes, r.total_sales, r.total_orders,
          r.base_pay, r.commission_pay, r.allowance,
          r.bonus_total, r.late_penalty, r.net_salary,
        ]);

        if (payrollRows.length > 0) {
          const sum = (k) => rows.reduce((a, r) => a + Number(r[k] || 0), 0);
          payrollRows.push([
            "TỔNG", "", "",
            sum("total_days"), sum("total_shifts"),
            Math.round(sum("total_hours") * 100) / 100,
            "",
            sum("late_count"), sum("total_late_minutes"), sum("total_sales"), sum("total_orders"),
            sum("base_pay"), sum("commission_pay"), sum("allowance"),
            sum("bonus_total"), sum("late_penalty"), sum("net_salary"),
          ]);
        }

        const monthLogs = await queryAttendanceLogs(db, user, {
          month: targetMonth,
          storeId,
          limit: 5000,
          includePhotos: false,
        });

        const xlsxBytes = buildXlsxBytes([
          {
            title: "Bang luong & Hoa hong",
            headers: payrollHeaders,
            rows: payrollRows,
            moneyCols: [7, 10, 12, 13, 14, 15, 16, 17],
            hoursCols: [6],
            hasTotalRow: rows.length > 0,
          },
          {
            title: "Chi tiet cham cong",
            headers: ATTENDANCE_XLSX_HEADERS,
            rows: attendanceRowsForXlsx(monthLogs),
            moneyCols: [13],
            hoursCols: [11, 12],
          },
        ]);

        return new Response(xlsxBytes, {
          status: 200,
          headers: {
            "Content-Type": XLSX_MEDIA_TYPE,
            "Content-Disposition": `attachment; filename="bang-cong-luong-${targetMonth}.xlsx"`,
          },
        });
      }

      if (method === "GET" && path === "/api/employees") {
        let sql = `
          SELECT e.id, e.emp_code, e.full_name, e.phone, e.email, e.role,
                 e.store_id, s.name AS store_name,
                 e.default_shift_id, sh.name AS shift_name,
                 e.base_salary, e.allowance, e.commission_rate, e.status, e.created_at
          FROM employees e
          LEFT JOIN stores s ON s.id = e.store_id
          LEFT JOIN shifts sh ON sh.id = e.default_shift_id
        `;
        const rows =
          user.role !== "manager"
            ? (await db.prepare(`${sql} WHERE e.id = ?`).bind(user.id).all()).results || []
            : (await db.prepare(`${sql} ORDER BY e.status, e.emp_code`).all()).results || [];
        return jsonResponse({ employees: rows });
      }

      if (method === "POST" && path === "/api/employees") {
        const errResp = requireManager(user);
        if (errResp) return errResp;

        const body = await readJsonBody(request);
        if (!body || !body.emp_code || !body.full_name || !body.store_id || !body.default_shift_id) {
          return errorResponse("Vui lòng điền đầy đủ thông tin tài khoản", 400);
        }
        const empCode = String(body.emp_code).trim().toUpperCase();
        const role = body.role === "manager" ? "manager" : "staff";
        const pin = String(body.pin || "1234").trim();
        if (pin.length < 4 || pin.length > 12) {
          return errorResponse("Mã PIN phải từ 4 đến 12 ký tự", 400);
        }

        const dup = await db.prepare("SELECT id FROM employees WHERE UPPER(emp_code) = UPPER(?)").bind(empCode).first();
        if (dup) return errorResponse("Mã nhân viên đã tồn tại", 400);

        const pinHash = await hashPin(pin);
        try {
          const res = await db
            .prepare(
              `INSERT INTO employees (
                emp_code, full_name, phone, email, role, pin_hash,
                store_id, default_shift_id, base_salary, allowance, commission_rate, status, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`
            )
            .bind(
              empCode,
              String(body.full_name).trim(),
              String(body.phone || "").trim(),
              String(body.email || "").trim(),
              role,
              pinHash,
              Number(body.store_id),
              Number(body.default_shift_id),
              Math.max(0, Number(body.base_salary ?? 35000)),
              Math.max(0, Number(body.allowance ?? 0)),
              Math.min(50, Math.max(0, Number(body.commission_rate ?? 2.0))),
              vnNow.iso
            )
            .run();
          return jsonResponse({ message: "Đã thêm nhân viên mới", id: res.meta.last_row_id }, 201);
        } catch {
          return errorResponse("Cửa hàng hoặc ca mặc định không hợp lệ", 400);
        }
      }

      const empMatch = path.match(/^\/api\/employees\/(\d+)$/);
      if (method === "PATCH" && empMatch) {
        const errResp = requireManager(user);
        if (errResp) return errResp;

        const empId = Number(empMatch[1]);
        const body = await readJsonBody(request);
        if (!body) return errorResponse("Dữ liệu không hợp lệ", 400);

        const emp = await db.prepare("SELECT * FROM employees WHERE id = ?").bind(empId).first();
        if (!emp) return errorResponse("Không tìm thấy nhân viên", 404);

        const fields = [];
        const values = [];
        for (const col of ["full_name", "phone", "email", "role", "store_id", "default_shift_id", "base_salary", "allowance", "commission_rate", "status"]) {
          if (body[col] !== undefined && body[col] !== null) {
            fields.push(`${col} = ?`);
            values.push(typeof body[col] === "string" ? body[col].trim() : body[col]);
          }
        }
        if (body.pin) {
          const pin = String(body.pin).trim();
          if (pin.length < 4 || pin.length > 12) {
            return errorResponse("Mã PIN phải từ 4 đến 12 ký tự", 400);
          }
          fields.push("pin_hash = ?");
          values.push(await hashPin(pin));
        }
        if (fields.length === 0) return jsonResponse({ message: "Không có thay đổi" });

        values.push(empId);
        try {
          await db.prepare(`UPDATE employees SET ${fields.join(", ")} WHERE id = ?`).bind(...values).run();
          return jsonResponse({ message: "Đã cập nhật thông tin nhân viên" });
        } catch {
          return errorResponse("Cửa hàng hoặc ca mặc định không hợp lệ", 400);
        }
      }

      if (method === "GET" && path === "/api/stores") {
        const stores = (await db.prepare("SELECT * FROM stores ORDER BY code").all()).results || [];
        return jsonResponse({ stores });
      }

      if (method === "POST" && path === "/api/stores") {
        const errResp = requireManager(user);
        if (errResp) return errResp;
        const body = await readJsonBody(request);
        if (!body || !body.code || !body.name || !body.address) {
          return errorResponse("Thiếu thông tin cửa hàng", 400);
        }
        try {
          const res = await db
            .prepare("INSERT INTO stores (code, name, address, lat, lng, radius_m, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .bind(
              String(body.code).trim().toUpperCase(),
              String(body.name).trim(),
              String(body.address).trim(),
              Number(body.lat),
              Number(body.lng),
              Number(body.radius_m || 250),
              vnNow.iso
            )
            .run();
          return jsonResponse({ message: "Đã thêm cửa hàng", id: res.meta.last_row_id }, 201);
        } catch (err) {
          return errorResponse(`Không thể tạo cửa hàng: ${err.message}`, 400);
        }
      }

      const storeMatch = path.match(/^\/api\/stores\/(\d+)$/);
      if (method === "PATCH" && storeMatch) {
        const errResp = requireManager(user);
        if (errResp) return errResp;
        const storeId = Number(storeMatch[1]);
        const body = await readJsonBody(request);
        if (!body) return errorResponse("Dữ liệu không hợp lệ", 400);

        const store = await db.prepare("SELECT * FROM stores WHERE id = ?").bind(storeId).first();
        if (!store) return errorResponse("Không tìm thấy cửa hàng", 404);

        const fields = [];
        const values = [];
        if (body.code !== undefined && body.code !== null) {
          const newCode = String(body.code).trim().toUpperCase();
          const dup = await db.prepare("SELECT id FROM stores WHERE UPPER(code) = UPPER(?) AND id != ?").bind(newCode, storeId).first();
          if (dup) return errorResponse("Mã cửa hàng đã tồn tại", 400);
          fields.push("code = ?");
          values.push(newCode);
        }
        for (const col of ["name", "address", "lat", "lng", "radius_m"]) {
          if (body[col] !== undefined && body[col] !== null) {
            fields.push(`${col} = ?`);
            values.push(typeof body[col] === "string" ? body[col].trim() : Number(body[col]));
          }
        }
        if (fields.length === 0) return jsonResponse({ message: "Không có thay đổi" });

        values.push(storeId);
        await db.prepare(`UPDATE stores SET ${fields.join(", ")} WHERE id = ?`).bind(...values).run();
        return jsonResponse({ message: "Đã cập nhật cửa hàng" });
      }

      if (method === "DELETE" && storeMatch) {
        const errResp = requireManager(user);
        if (errResp) return errResp;
        const storeId = Number(storeMatch[1]);
        const store = await db.prepare("SELECT id FROM stores WHERE id = ?").bind(storeId).first();
        if (!store) return errorResponse("Không tìm thấy cửa hàng", 404);

        const empCnt = await db.prepare("SELECT COUNT(*) AS cnt FROM employees WHERE store_id = ?").bind(storeId).first();
        const logCnt = await db.prepare("SELECT COUNT(*) AS cnt FROM attendance_logs WHERE store_id = ?").bind(storeId).first();
        if (Number(empCnt?.cnt || 0) > 0 || Number(logCnt?.cnt || 0) > 0) {
          return errorResponse(
            "Không thể xóa cửa hàng đang có nhân viên hoặc dữ liệu chấm công. Hãy chuyển nhân viên sang cửa hàng khác trước.",
            400
          );
        }
        await db.prepare("DELETE FROM stores WHERE id = ?").bind(storeId).run();
        return jsonResponse({ message: "Đã xóa cửa hàng" });
      }

      if (method === "GET" && path === "/api/shifts") {
        const shifts = (await db.prepare("SELECT * FROM shifts ORDER BY start_time").all()).results || [];
        return jsonResponse({ shifts });
      }

      if (method === "POST" && path === "/api/shifts") {
        const errResp = requireManager(user);
        if (errResp) return errResp;
        const body = await readJsonBody(request);
        if (!body || !body.code || !body.name || !body.start_time || !body.end_time) {
          return errorResponse("Thiếu thông tin ca làm việc", 400);
        }
        try {
          const res = await db
            .prepare("INSERT INTO shifts (code, name, start_time, end_time, grace_minutes, standard_hours) VALUES (?, ?, ?, ?, ?, ?)")
            .bind(
              String(body.code).trim().toUpperCase(),
              String(body.name).trim(),
              String(body.start_time),
              String(body.end_time),
              Number(body.grace_minutes ?? 10),
              Number(body.standard_hours ?? 4.0)
            )
            .run();
          return jsonResponse({ message: "Đã thêm ca làm việc", id: res.meta.last_row_id }, 201);
        } catch (err) {
          return errorResponse(`Không thể tạo ca làm việc: ${err.message}`, 400);
        }
      }

      const shiftMatch = path.match(/^\/api\/shifts\/(\d+)$/);
      if (method === "PATCH" && shiftMatch) {
        const errResp = requireManager(user);
        if (errResp) return errResp;
        const shiftId = Number(shiftMatch[1]);
        const body = await readJsonBody(request);
        if (!body) return errorResponse("Dữ liệu không hợp lệ", 400);

        const shift = await db.prepare("SELECT * FROM shifts WHERE id = ?").bind(shiftId).first();
        if (!shift) return errorResponse("Không tìm thấy ca làm việc", 404);

        const fields = [];
        const values = [];
        if (body.code !== undefined && body.code !== null) {
          const newCode = String(body.code).trim().toUpperCase();
          const dup = await db.prepare("SELECT id FROM shifts WHERE UPPER(code) = UPPER(?) AND id != ?").bind(newCode, shiftId).first();
          if (dup) return errorResponse("Mã ca làm việc đã tồn tại", 400);
          fields.push("code = ?");
          values.push(newCode);
        }
        for (const col of ["name", "start_time", "end_time", "grace_minutes", "standard_hours"]) {
          if (body[col] !== undefined && body[col] !== null) {
            fields.push(`${col} = ?`);
            values.push(typeof body[col] === "string" ? body[col].trim() : Number(body[col]));
          }
        }
        if (fields.length === 0) return jsonResponse({ message: "Không có thay đổi" });

        values.push(shiftId);
        await db.prepare(`UPDATE shifts SET ${fields.join(", ")} WHERE id = ?`).bind(...values).run();
        return jsonResponse({ message: "Đã cập nhật ca làm việc" });
      }

      if (method === "DELETE" && shiftMatch) {
        const errResp = requireManager(user);
        if (errResp) return errResp;
        const shiftId = Number(shiftMatch[1]);
        const shift = await db.prepare("SELECT id FROM shifts WHERE id = ?").bind(shiftId).first();
        if (!shift) return errorResponse("Không tìm thấy ca làm việc", 404);

        const empCnt = await db.prepare("SELECT COUNT(*) AS cnt FROM employees WHERE default_shift_id = ?").bind(shiftId).first();
        const logCnt = await db.prepare("SELECT COUNT(*) AS cnt FROM attendance_logs WHERE shift_id = ?").bind(shiftId).first();
        const lrCnt = await db.prepare("SELECT COUNT(*) AS cnt FROM leave_requests WHERE shift_id = ?").bind(shiftId).first();
        if (Number(empCnt?.cnt || 0) > 0 || Number(logCnt?.cnt || 0) > 0 || Number(lrCnt?.cnt || 0) > 0) {
          return errorResponse(
            "Không thể xóa ca làm việc đang được gán cho nhân viên, chấm công hoặc đơn từ.",
            400
          );
        }
        await db.prepare("DELETE FROM shifts WHERE id = ?").bind(shiftId).run();
        return jsonResponse({ message: "Đã xóa ca làm việc" });
      }

      if (method === "GET" && path === "/api/leave-requests") {
        const sql = `
          SELECT lr.*, e.emp_code, e.full_name, sh.name AS shift_name,
                 rev.full_name AS reviewer_name
          FROM leave_requests lr
          JOIN employees e ON e.id = lr.employee_id
          LEFT JOIN shifts sh ON sh.id = lr.shift_id
          LEFT JOIN employees rev ON rev.id = lr.reviewed_by
        `;
        const rows =
          user.role !== "manager"
            ? (await db.prepare(`${sql} WHERE lr.employee_id = ? ORDER BY lr.id DESC`).bind(user.id).all()).results || []
            : (await db.prepare(`${sql} ORDER BY lr.id DESC`).all()).results || [];
        return jsonResponse({ requests: rows });
      }

      if (method === "POST" && path === "/api/leave-requests") {
        const body = await readJsonBody(request);
        if (!body || !body.request_type || !body.target_date || !body.reason) {
          return errorResponse("Vui lòng điền đầy đủ thông tin đơn từ", 400);
        }
        try {
          const res = await db
            .prepare(
              `INSERT INTO leave_requests (employee_id, request_type, target_date, shift_id, reason, status, created_at)
               VALUES (?, ?, ?, ?, ?, 'pending', ?)`
            )
            .bind(
              user.id,
              body.request_type,
              body.target_date,
              body.shift_id ? Number(body.shift_id) : null,
              String(body.reason).trim(),
              vnNow.iso
            )
            .run();
          return jsonResponse({ message: "Đã gửi đơn thành công", id: res.meta.last_row_id }, 201);
        } catch {
          return errorResponse("Ca làm việc không hợp lệ", 400);
        }
      }

      const leaveMatch = path.match(/^\/api\/leave-requests\/(\d+)$/);
      if (method === "PATCH" && leaveMatch) {
        const errResp = requireManager(user);
        if (errResp) return errResp;

        const reqId = Number(leaveMatch[1]);
        const body = await readJsonBody(request);
        if (!body || !["approved", "rejected"].includes(body.status)) {
          return errorResponse("Trạng thái duyệt không hợp lệ", 400);
        }

        const req = await db.prepare("SELECT * FROM leave_requests WHERE id = ?").bind(reqId).first();
        if (!req) return errorResponse("Không tìm thấy đơn từ", 404);

        await db
          .prepare("UPDATE leave_requests SET status = ?, review_note = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?")
          .bind(body.status, String(body.review_note || "").trim(), user.id, vnNow.iso, reqId)
          .run();

        return jsonResponse({ message: "Đã cập nhật trạng thái đơn" });
      }

      if (method === "GET" && path === "/api/bonuses") {
        const targetMonth = url.searchParams.get("month") || vnNow.monthStr;
        let sql = `
          SELECT b.*, e.emp_code, e.full_name, cr.full_name AS created_by_name
          FROM employee_bonuses b
          JOIN employees e ON e.id = b.employee_id
          LEFT JOIN employees cr ON cr.id = b.created_by
          WHERE b.bonus_month = ?
        `;
        const params = [targetMonth];
        if (user.role !== "manager") {
          sql += " AND b.employee_id = ?";
          params.push(user.id);
        }
        sql += " ORDER BY b.id DESC";
        const rows = (await db.prepare(sql).bind(...params).all()).results || [];
        return jsonResponse({ month: targetMonth, bonuses: rows });
      }

      if (method === "POST" && path === "/api/bonuses") {
        const errResp = requireManager(user);
        if (errResp) return errResp;

        const body = await readJsonBody(request);
        if (!body || !body.employee_id || !body.bonus_month || !body.amount || !body.reason) {
          return errorResponse("Thiếu thông tin khoản thưởng", 400);
        }
        const emp = await db.prepare("SELECT id FROM employees WHERE id = ?").bind(Number(body.employee_id)).first();
        if (!emp) return errorResponse("Không tìm thấy nhân viên", 404);

        const res = await db
          .prepare(
            `INSERT INTO employee_bonuses (employee_id, bonus_month, amount, reason, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .bind(
            Number(body.employee_id),
            String(body.bonus_month),
            Math.max(1, Number(body.amount)),
            String(body.reason).trim(),
            user.id,
            vnNow.iso
          )
          .run();

        return jsonResponse({ message: "Đã thêm khoản thưởng", id: res.meta.last_row_id }, 201);
      }

      const bonusMatch = path.match(/^\/api\/bonuses\/(\d+)$/);
      if (method === "DELETE" && bonusMatch) {
        const errResp = requireManager(user);
        if (errResp) return errResp;

        const bonusId = Number(bonusMatch[1]);
        const res = await db.prepare("DELETE FROM employee_bonuses WHERE id = ?").bind(bonusId).run();
        if (!res.meta.changes) return errorResponse("Không tìm thấy khoản thưởng", 404);
        return jsonResponse({ message: "Đã xóa khoản thưởng" });
      }

      return errorResponse("Không tìm thấy API endpoint", 404);
    } catch (err) {
      return errorResponse(`Lỗi hệ thống: ${err.message}`, 500);
    }
  },
};
