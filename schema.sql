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
