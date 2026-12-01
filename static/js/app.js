const state = {
  token: localStorage.getItem("salestime_token") || "",
  user: null,
  stores: [],
  shifts: [],
  employees: [],
  openLog: null,
  gps: { lat: null, lng: null, simulated: false },
  photoDataUrl: "",
  camStream: null,
};

// -------------------- Utilities --------------------

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(val) {
  return String(val ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatMoney(v) {
  return Number(v || 0).toLocaleString("vi-VN") + " đ";
}

function formatTime(iso) {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16) || iso;
  return d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function showToast(msg, type = "info") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  $("toast-container").appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) {
    headers["Authorization"] = `Bearer ${state.token}`;
  }
  if (options.body && !(options.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, { ...options, headers });
  const contentType = res.headers.get("content-type") || "";
  const data = contentType.includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) {
    const detail = typeof data === "object" && data?.detail ? data.detail : "Có lỗi xảy ra";
    if (res.status === 401 && state.token) {
      logout(false);
    }
    throw new Error(detail);
  }
  return data;
}

function statusBadge(status, lateMinutes = 0, earlyMinutes = 0) {
  const map = {
    present: `<span class="badge badge-success">Đúng giờ</span>`,
    late: `<span class="badge badge-warning">Đi muộn ${lateMinutes}p</span>`,
    early_leave: `<span class="badge badge-info">Về sớm ${earlyMinutes}p</span>`,
    late_and_early: `<span class="badge badge-danger">Muộn ${lateMinutes}p / Sớm ${earlyMinutes}p</span>`,
    on_leave: `<span class="badge badge-info">Nghỉ phép</span>`,
    absent: `<span class="badge badge-danger">Vắng</span>`,
  };
  return map[status] || `<span class="badge">${escapeHtml(status)}</span>`;
}

function leaveTypeLabel(t) {
  const map = {
    leave: "Nghỉ phép",
    late_explain: "Giải trình đi muộn",
    missed_punch: "Bổ sung chấm công",
  };
  return map[t] || t;
}

function leaveStatusBadge(s) {
  if (s === "approved") return `<span class="badge badge-success">Đã duyệt</span>`;
  if (s === "rejected") return `<span class="badge badge-danger">Từ chối</span>`;
  return `<span class="badge badge-warning">Chờ duyệt</span>`;
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

// -------------------- Clock --------------------

function updateClocks() {
  const now = new Date();
  const timeStr = now.toLocaleTimeString("vi-VN", { hour12: false });
  const dateStr = now.toLocaleDateString("vi-VN", {
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
  if ($("header-clock")) $("header-clock").textContent = timeStr;
  if ($("checkin-clock")) $("checkin-clock").textContent = timeStr;
  if ($("checkin-date-label")) $("checkin-date-label").textContent = dateStr;
}
setInterval(updateClocks, 1000);

// -------------------- Modal --------------------

function openModal(title, html) {
  $("modal-title").textContent = title;
  $("modal-body").innerHTML = html;
  $("modal-backdrop").classList.remove("hidden");
}

function closeModal() {
  $("modal-backdrop").classList.add("hidden");
  $("modal-body").innerHTML = "";
}

// -------------------- Auth & Bootstrap --------------------

async function loadBootstrap() {
  const container = $("demo-accounts");
  try {
    const data = await api("/api/bootstrap");
    state.stores = data.stores;
    state.shifts = data.shifts;

    container.innerHTML = data.accounts
      .map((acc) => {
        const roleLabel = acc.role === "manager" ? "Quản lý" : "Nhân viên bán hàng";
        return `
          <button type="button" class="demo-chip" data-code="${escapeHtml(acc.emp_code)}" data-name="${escapeHtml(acc.full_name)}">
            <strong>${escapeHtml(acc.full_name)}</strong>
            <span>${roleLabel}</span>
          </button>
        `;
      })
      .join("");

    container.querySelectorAll(".demo-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("login-code").value = btn.dataset.code;
        $("login-pin").value = "";
        $("login-pin").focus();
        showToast(`Đã chọn ${btn.dataset.name} — nhập mã PIN để đăng nhập`);
      });
    });
  } catch (err) {
    container.innerHTML = `<div class="muted" style="grid-column:1/-1;color:#b91c1c;">${escapeHtml(err.message)}</div>`;
  }
}

async function handleLogin(e) {
  e.preventDefault();
  const emp_code = $("login-code").value.trim();
  const pin = $("login-pin").value.trim();
  try {
    const res = await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ emp_code, pin }),
    });
    state.token = res.token;
    state.user = res.user;
    localStorage.setItem("salestime_token", state.token);
    showToast(`Xin chào ${res.user.full_name}!`, "success");
    await enterApp();
  } catch (err) {
    showToast(err.message, "error");
  }
}

function logout(notify = true) {
  stopCamera();
  clearPhoto();
  state.token = "";
  state.user = null;
  state.employees = [];
  state.openLog = null;
  localStorage.removeItem("salestime_token");
  $("app-shell").classList.add("hidden");
  $("login-view").classList.remove("hidden");
  loadBootstrap().catch(() => {});
  if (notify) showToast("Đã đăng xuất");
}

async function enterApp() {
  if (!state.user) {
    const me = await api("/api/me");
    state.user = me.user;
  }
  const [storesRes, shiftsRes] = await Promise.all([api("/api/stores"), api("/api/shifts")]);
  state.stores = storesRes.stores;
  state.shifts = shiftsRes.shifts;

  const isManager = state.user.role === "manager";
  document.querySelectorAll(".manager-only").forEach((el) => {
    el.classList.toggle("hidden", !isManager);
  });

  $("header-user-name").textContent = `${state.user.full_name} (${state.user.emp_code})`;
  $("header-user-role").textContent = isManager ? "Quản lý" : "Nhân viên bán hàng";
  $("header-user-role").className = `badge ${isManager ? "badge-info" : "badge-success"}`;
  $("header-store-info").textContent = state.user.store_name || "Hệ thống bán hàng";

  $("login-view").classList.add("hidden");
  $("app-shell").classList.remove("hidden");

  populateSelectors();
  setDefaultDates();
  updateClocks();
  switchTab("checkin");
}

function populateSelectors() {
  const storeOpts = state.stores
    .map((s) => `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml(s.code)})</option>`)
    .join("");
  $("ci-store").innerHTML = storeOpts;
  if (state.user.store_id) $("ci-store").value = String(state.user.store_id);

  $("logs-store").innerHTML = `<option value="">Tất cả cửa hàng</option>` + storeOpts;
  $("payroll-store").innerHTML = `<option value="">Tất cả cửa hàng</option>` + storeOpts;

  const shiftOpts = state.shifts
    .map((sh) => `<option value="${sh.id}">${escapeHtml(sh.name)} (${sh.start_time} - ${sh.end_time})</option>`)
    .join("");
  $("ci-shift").innerHTML = shiftOpts;
  $("lr-shift").innerHTML = `<option value="">-- Không chọn ca --</option>` + shiftOpts;
  if (state.user.default_shift_id) $("ci-shift").value = String(state.user.default_shift_id);
}

function setDefaultDates() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const todayStr = `${yyyy}-${mm}-${dd}`;
  const monthStr = `${yyyy}-${mm}`;

  $("dash-date").value = todayStr;
  $("logs-month").value = monthStr;
  $("logs-date").value = "";
  $("payroll-month").value = monthStr;
  $("lr-date").value = todayStr;
}

// -------------------- Tabs --------------------

function switchTab(tabName) {
  document.querySelectorAll(".nav-tab, .mobile-nav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tabName);
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `tab-${tabName}`);
  });

  if (tabName === "checkin") loadTodayCheckin();
  if (tabName === "dashboard") loadDashboard();
  if (tabName === "logs") loadAttendanceLogs();
  if (tabName === "payroll") loadPayroll();
  if (tabName === "leaves") loadLeaves();
  if (tabName === "admin") loadAdminTab();
}

// -------------------- GPS & Camera --------------------

function updateGpsDisplay() {
  const storeId = Number($("ci-store").value);
  const store = state.stores.find((s) => s.id === storeId);
  if (state.gps.lat === null || state.gps.lng === null) {
    $("gps-status-text").textContent = "Chưa lấy tọa độ (có thể bấm Giả lập để test)";
    return;
  }
  const dist = store ? haversineMeters(state.gps.lat, state.gps.lng, store.lat, store.lng) : null;
  const tag = state.gps.simulated ? " [Giả lập]" : "";
  const rangeText = dist !== null && store ? ` • Cách cửa hàng ~${dist}m (giới hạn ${store.radius_m}m)` : "";
  $("gps-status-text").textContent = `${state.gps.lat.toFixed(5)}, ${state.gps.lng.toFixed(5)}${tag}${rangeText}`;
}

function getRealGps() {
  if (!navigator.geolocation) {
    showToast("Trình duyệt không hỗ trợ GPS", "error");
    return;
  }
  if (!window.isSecureContext) {
    $("gps-status-text").textContent = "GPS trên trình duyệt cần HTTPS hoặc localhost — dùng nút Giả lập tại cửa hàng";
    showToast("Truy cập qua HTTP LAN không cho phép GPS; hãy dùng Giả lập tại cửa hàng hoặc bật HTTPS", "error");
    return;
  }
  $("gps-status-text").textContent = "Đang xác định vị trí GPS...";
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      state.gps = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        simulated: false,
      };
      updateGpsDisplay();
      showToast("Đã lấy tọa độ GPS thành công", "success");
    },
    (err) => {
      $("gps-status-text").textContent = "Không lấy được GPS thực (" + err.message + ")";
      showToast("Không truy cập được GPS — bạn có thể dùng nút Giả lập tại cửa hàng", "error");
    },
    { enableHighAccuracy: true, timeout: 8000 }
  );
}

function simulateStoreGps() {
  const storeId = Number($("ci-store").value);
  const store = state.stores.find((s) => s.id === storeId);
  if (!store) return;
  const jitterLat = (Math.random() - 0.5) * 0.0003;
  const jitterLng = (Math.random() - 0.5) * 0.0003;
  state.gps = {
    lat: store.lat + jitterLat,
    lng: store.lng + jitterLng,
    simulated: true,
  };
  updateGpsDisplay();
  showToast("Đã lấy tọa độ tại " + store.name, "success");
}

async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast("Thiết bị/trình duyệt không hỗ trợ camera", "error");
    return;
  }
  try {
    stopCamera();
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: 480 } });
    state.camStream = stream;
    const video = $("cam-video");
    video.srcObject = stream;
    video.classList.remove("hidden");
    $("btn-snap-cam").classList.remove("hidden");
    $("cam-photo-preview").classList.add("hidden");
  } catch (err) {
    showToast("Không mở được camera: " + err.message, "error");
  }
}

function snapPhoto() {
  const video = $("cam-video");
  const canvas = $("cam-canvas");
  if (!video.videoWidth) return;
  const w = 360;
  const h = Math.round((video.videoHeight / video.videoWidth) * w);
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d").drawImage(video, 0, 0, w, h);
  state.photoDataUrl = canvas.toDataURL("image/jpeg", 0.72);
  $("cam-photo-preview").src = state.photoDataUrl;
  $("cam-photo-preview").classList.remove("hidden");
  $("btn-clear-cam").classList.remove("hidden");
  stopCamera(false);
  showToast("Đã chụp ảnh xác thực", "success");
}

function clearPhoto() {
  state.photoDataUrl = "";
  $("cam-photo-preview").classList.add("hidden");
  $("cam-photo-preview").src = "";
  $("btn-clear-cam").classList.add("hidden");
  if ($("cam-file-input")) $("cam-file-input").value = "";
}

function handlePhotoFileInput(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const maxW = 480;
      const scale = Math.min(1, maxW / img.width);
      const canvas = $("cam-canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      state.photoDataUrl = canvas.toDataURL("image/jpeg", 0.72);
      $("cam-photo-preview").src = state.photoDataUrl;
      $("cam-photo-preview").classList.remove("hidden");
      $("btn-clear-cam").classList.remove("hidden");
      stopCamera();
      showToast("Đã tải ảnh chấm công", "success");
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

function stopCamera(hideSnap = true) {
  if (state.camStream) {
    state.camStream.getTracks().forEach((t) => t.stop());
    state.camStream = null;
  }
  $("cam-video").classList.add("hidden");
  if (hideSnap) $("btn-snap-cam").classList.add("hidden");
}

// -------------------- Check-in / Check-out --------------------

async function loadTodayCheckin() {
  try {
    const data = await api("/api/attendance/today");
    state.openLog = data.open_log;

    if (state.openLog) {
      $("checkin-status-banner").innerHTML = `Đang trong ca: <strong>${escapeHtml(state.openLog.shift_name)}</strong> tại <strong>${escapeHtml(state.openLog.store_name)}</strong>`;
      $("checkin-form-box").classList.add("hidden");
      $("checkout-form-box").classList.remove("hidden");
      $("active-shift-info").innerHTML = `
        <div><strong>Cửa hàng:</strong> ${escapeHtml(state.openLog.store_name)}</div>
        <div><strong>Ca làm việc:</strong> ${escapeHtml(state.openLog.shift_name)} (${state.openLog.start_time} - ${state.openLog.end_time})</div>
        <div><strong>Giờ Check-in:</strong> ${formatTime(state.openLog.check_in_time)} ${statusBadge(state.openLog.status, state.openLog.late_minutes)}</div>
      `;
    } else {
      $("checkin-status-banner").textContent = data.logs.length
        ? "Bạn đã hoàn thành ca làm hôm nay. Có thể check-in ca khác nếu tăng ca."
        : "Bạn chưa check-in hôm nay. Chọn cửa hàng và ca để bắt đầu làm việc.";
      $("checkin-form-box").classList.remove("hidden");
      $("checkout-form-box").classList.add("hidden");
    }

    const listEl = $("today-my-logs");
    if (!data.logs.length) {
      listEl.innerHTML = `<div class="muted">Chưa có lượt chấm công nào trong hôm nay.</div>`;
    } else {
      listEl.innerHTML = data.logs
        .map((l) => `
          <div class="item-card">
            <div>
              <strong>${escapeHtml(l.shift_name)} — ${escapeHtml(l.store_name)}</strong>
              <div class="muted">Vào: ${formatTime(l.check_in_time)} • Ra: ${l.check_out_time ? formatTime(l.check_out_time) : "Đang làm"}</div>
              <div class="muted">Giờ công: ${l.work_hours}h • Doanh số: ${formatMoney(l.daily_sales)} (${l.orders_count} đơn)</div>
            </div>
            <div>${statusBadge(l.status, l.late_minutes, l.early_leave_minutes)}</div>
          </div>
        `)
        .join("");
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function doCheckIn() {
  const shift_id = Number($("ci-shift").value);
  const store_id = Number($("ci-store").value);
  const note = $("ci-note").value.trim();

  try {
    const res = await api("/api/attendance/check-in", {
      method: "POST",
      body: JSON.stringify({
        shift_id,
        store_id,
        lat: state.gps.lat,
        lng: state.gps.lng,
        note,
        photo: state.photoDataUrl,
      }),
    });
    $("ci-note").value = "";
    clearPhoto();
    showToast(res.outside_geofence ? "Đã check-in (lưu ý: ngoài bán kính cửa hàng)" : "Check-in thành công!", "success");
    await loadTodayCheckin();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function doCheckOut() {
  if (!state.openLog) return;
  const daily_sales = Number($("co-sales").value || 0);
  const orders_count = Number($("co-orders").value || 0);
  const note = $("co-note").value.trim();

  try {
    await api("/api/attendance/check-out", {
      method: "POST",
      body: JSON.stringify({
        attendance_id: state.openLog.id,
        lat: state.gps.lat,
        lng: state.gps.lng,
        note,
        photo: state.photoDataUrl,
        daily_sales,
        orders_count,
      }),
    });
    $("co-sales").value = "0";
    $("co-orders").value = "0";
    $("co-note").value = "";
    clearPhoto();
    showToast("Check-out & lưu doanh số ca thành công!", "success");
    await loadTodayCheckin();
  } catch (err) {
    showToast(err.message, "error");
  }
}

// -------------------- Dashboard --------------------

async function loadDashboard() {
  const d = $("dash-date").value;
  try {
    const data = await api(`/api/dashboard/summary?target_date=${encodeURIComponent(d)}`);
    $("dash-kpis").innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Nhân viên đã chấm công</div>
        <div class="kpi-value">${data.checked_in_count} / ${data.total_staff}</div>
        <div class="kpi-sub">Đang trong ca: ${data.working_now} • Chưa vào: ${data.not_checked_in}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Đi muộn trong ngày</div>
        <div class="kpi-value">${data.late_today}</div>
        <div class="kpi-sub">Đơn chờ duyệt: ${data.pending_leaves}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Doanh số ngày ${escapeHtml(data.date)}</div>
        <div class="kpi-value">${formatMoney(data.today_sales)}</div>
        <div class="kpi-sub">Tổng số đơn: ${data.today_orders} đơn</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Lũy kế doanh số tháng ${escapeHtml(data.month)}</div>
        <div class="kpi-value">${formatMoney(data.month_sales)}</div>
        <div class="kpi-sub">Tổng đơn trong tháng: ${data.month_orders} đơn</div>
      </div>
    `;

    const tbody = $("dash-table-body");
    if (!data.today_logs.length) {
      tbody.innerHTML = `<tr><td colspan="8" class="muted">Chưa có dữ liệu chấm công trong ngày này.</td></tr>`;
      return;
    }
    tbody.innerHTML = data.today_logs
      .map((r) => `
        <tr>
          <td><strong>${escapeHtml(r.emp_code)}</strong> — ${escapeHtml(r.full_name)}</td>
          <td>${escapeHtml(r.store_name)}</td>
          <td>${escapeHtml(r.shift_name)}</td>
          <td>${formatTime(r.check_in_time)}</td>
          <td>${r.check_out_time ? formatTime(r.check_out_time) : "<span class='badge badge-info'>Đang làm</span>"}</td>
          <td>${r.work_hours}h</td>
          <td>${formatMoney(r.daily_sales)} (${r.orders_count})</td>
          <td>${statusBadge(r.status, r.late_minutes)}</td>
        </tr>
      `)
      .join("");
  } catch (err) {
    showToast(err.message, "error");
  }
}

// -------------------- Attendance Logs --------------------

async function ensureEmployeesLoadedForFilter() {
  if (state.user.role !== "manager") return;
  const prevVal = $("logs-employee").value;
  const res = await api("/api/employees");
  state.employees = res.employees;
  const opts = state.employees
    .map((e) => `<option value="${e.id}">${escapeHtml(e.emp_code)} — ${escapeHtml(e.full_name)}</option>`)
    .join("");
  $("logs-employee").innerHTML = `<option value="">Tất cả nhân viên</option>` + opts;
  if (prevVal) $("logs-employee").value = prevVal;
}

async function loadAttendanceLogs() {
  try {
    await ensureEmployeesLoadedForFilter();
    const params = new URLSearchParams();
    const workDate = $("logs-date").value;
    const month = $("logs-month").value;
    if (workDate) params.set("work_date", workDate);
    else if (month) params.set("month", month);

    if ($("logs-store").value) params.set("store_id", $("logs-store").value);
    if ($("logs-employee").value) params.set("employee_id", $("logs-employee").value);
    if ($("logs-status").value) params.set("status", $("logs-status").value);

    const data = await api(`/api/attendance/logs?${params.toString()}`);
    const tbody = $("logs-table-body");
    if (!data.logs.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="muted">Không có bản ghi chấm công nào phù hợp.</td></tr>`;
      return;
    }

    const isMgr = state.user.role === "manager";
    tbody.innerHTML = data.logs
      .map((l) => {
        const gpsIn = l.check_in_distance_m !== null ? ` (${l.check_in_distance_m}m)` : "";
        const photoBtn = (l.has_in_photo || l.has_out_photo)
          ? `<button type="button" class="btn btn-ghost btn-sm" onclick="viewPhoto(${l.id})">Ảnh</button>`
          : "";
        const editBtn = isMgr
          ? `<button type="button" class="btn btn-outline btn-sm" onclick="openEditLog(${l.id})">Sửa</button>`
          : "";
        return `
          <tr>
            <td>${escapeHtml(l.work_date)}</td>
            <td><strong>${escapeHtml(l.emp_code)}</strong> ${escapeHtml(l.full_name)}</td>
            <td>${escapeHtml(l.store_name)}</td>
            <td>${escapeHtml(l.shift_name)}</td>
            <td>${formatTime(l.check_in_time)}<span class="muted">${gpsIn}</span></td>
            <td>${l.check_out_time ? formatTime(l.check_out_time) : "--"}</td>
            <td>${l.work_hours}h${l.overtime_hours > 0 ? ` (+${l.overtime_hours}h OT)` : ""}</td>
            <td>${formatMoney(l.daily_sales)} (${l.orders_count})</td>
            <td>${statusBadge(l.status, l.late_minutes, l.early_leave_minutes)}</td>
            <td class="btn-row">${photoBtn}${editBtn}</td>
          </tr>
        `;
      })
      .join("");

    window._cachedLogs = data.logs;
  } catch (err) {
    showToast(err.message, "error");
  }
}

window.viewPhoto = function (logId) {
  const log = (window._cachedLogs || []).find((x) => x.id === logId);
  if (!log) return;
  openModal(
    `Ảnh chấm công — ${log.full_name} (${log.work_date})`,
    `
      <div class="stack-md">
        ${log.check_in_photo ? `<div><strong>Ảnh Check-in:</strong><br/><img src="${log.check_in_photo}" style="max-width:100%;border-radius:8px;margin-top:6px;" /></div>` : ""}
        ${log.check_out_photo ? `<div><strong>Ảnh Check-out:</strong><br/><img src="${log.check_out_photo}" style="max-width:100%;border-radius:8px;margin-top:6px;" /></div>` : ""}
      </div>
    `
  );
};

window.openEditLog = function (logId) {
  const l = (window._cachedLogs || []).find((x) => x.id === logId);
  if (!l) return;
  const toLocalInput = (iso) => (iso ? iso.slice(0, 16) : "");
  const toIsoSeconds = (val) => (!val ? null : val.length === 16 ? `${val}:00` : val);
  openModal(
    `Điều chỉnh công — ${l.full_name} (${l.work_date})`,
    `
      <form id="edit-log-form" class="stack-md">
        <div class="grid-2">
          <div class="form-group">
            <label>Giờ Check-in</label>
            <input id="el-in" type="datetime-local" value="${escapeHtml(toLocalInput(l.check_in_time))}" required />
          </div>
          <div class="form-group">
            <label>Giờ Check-out</label>
            <input id="el-out" type="datetime-local" value="${escapeHtml(toLocalInput(l.check_out_time))}" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label>Doanh số (VNĐ)</label>
            <input id="el-sales" type="number" min="0" value="${l.daily_sales}" />
          </div>
          <div class="form-group">
            <label>Số đơn hàng</label>
            <input id="el-orders" type="number" min="0" value="${l.orders_count}" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label>Duyệt tính lương</label>
            <select id="el-approved">
              <option value="1" ${l.approved ? "selected" : ""}>Hợp lệ (Tính công)</option>
              <option value="0" ${!l.approved ? "selected" : ""}>Không duyệt</option>
            </select>
          </div>
          <div class="form-group">
            <label>Ghi chú</label>
            <input id="el-note" value="${escapeHtml(l.check_out_note || "")}" />
          </div>
        </div>
        <button type="submit" class="btn btn-primary">Lưu điều chỉnh</button>
      </form>
    `
  );
  $("edit-log-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api(`/api/attendance/logs/${logId}`, {
        method: "PATCH",
        body: JSON.stringify({
          check_in_time: toIsoSeconds($("el-in").value.trim()),
          check_out_time: toIsoSeconds($("el-out").value.trim()),
          daily_sales: Number($("el-sales").value || 0),
          orders_count: Number($("el-orders").value || 0),
          approved: Number($("el-approved").value),
          check_out_note: $("el-note").value.trim(),
        }),
      });
      closeModal();
      showToast("Đã cập nhật bản ghi chấm công", "success");
      loadAttendanceLogs();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
};

// -------------------- Payroll & CSV Export --------------------

async function loadPayroll() {
  const month = $("payroll-month").value;
  const storeId = $("payroll-store").value;
  const params = new URLSearchParams({ month });
  if (storeId) params.set("store_id", storeId);

  try {
    const [data, bonusesRes] = await Promise.all([
      api(`/api/payroll?${params.toString()}`),
      api(`/api/bonuses?month=${encodeURIComponent(month)}`),
    ]);
    const tbody = $("payroll-table-body");
    if (!data.rows.length) {
      tbody.innerHTML = `<tr><td colspan="12" class="muted">Không có dữ liệu bảng lương tháng này.</td></tr>`;
    } else {
      tbody.innerHTML = data.rows
        .map((r) => `
          <tr>
            <td><strong>${escapeHtml(r.emp_code)}</strong></td>
            <td>${escapeHtml(r.full_name)}</td>
            <td>${escapeHtml(r.store_name || "--")}</td>
            <td>${r.total_days} ngày / ${r.total_shifts} ca</td>
            <td>${r.total_hours}h</td>
            <td>${r.late_count} lần (${r.total_late_minutes}p)</td>
            <td>${formatMoney(r.total_sales)} (${r.total_orders})</td>
            <td>${formatMoney(r.base_pay)} <span class="muted">(${formatMoney(r.base_salary)}/h)</span></td>
            <td>${formatMoney(r.commission_pay)} <span class="muted">(${r.commission_rate}%)</span></td>
            <td>${formatMoney((r.allowance || 0) + (r.bonus_total || 0))} <span class="muted">(${formatMoney(r.allowance || 0)} + ${formatMoney(r.bonus_total || 0)})</span></td>
            <td>-${formatMoney(r.late_penalty)}</td>
            <td><strong>${formatMoney(r.net_salary)}</strong></td>
          </tr>
        `)
        .join("");
    }

    const bonuses = bonusesRes.bonuses || [];
    const isMgr = state.user.role === "manager";
    $("bonuses-list").innerHTML = bonuses.length
      ? bonuses
          .map(
            (b) => `
            <div class="item-card">
              <div>
                <strong>${escapeHtml(b.emp_code)} — ${escapeHtml(b.full_name)}</strong>
                <div class="muted">Tháng ${escapeHtml(b.bonus_month)} • ${escapeHtml(b.reason)}</div>
              </div>
              <div class="btn-row">
                <strong>+${formatMoney(b.amount)}</strong>
                ${isMgr ? `<button type="button" class="btn btn-ghost btn-sm" onclick="deleteBonus(${b.id})">Xóa</button>` : ""}
              </div>
            </div>
          `
          )
          .join("")
      : `<div class="muted">Chưa có khoản thưởng phát sinh nào trong tháng ${escapeHtml(month)}.</div>`;
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function openAddBonusModal() {
  if (state.user.role !== "manager") return;
  const empRes = await api("/api/employees");
  state.employees = empRes.employees;
  const activeEmps = state.employees.filter((e) => e.status === "active");
  const empOpts = activeEmps
    .map((e) => `<option value="${e.id}">${escapeHtml(e.emp_code)} — ${escapeHtml(e.full_name)}</option>`)
    .join("");
  const defaultMonth = $("payroll-month")?.value || new Date().toISOString().slice(0, 7);

  openModal(
    "Thêm khoản thưởng cho nhân viên",
    `
      <form id="add-bonus-form" class="stack-md">
        <div class="form-group">
          <label>Nhân viên</label>
          <select id="ab-emp">${empOpts}</select>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label>Tháng áp dụng</label>
            <input id="ab-month" type="month" value="${escapeHtml(defaultMonth)}" required />
          </div>
          <div class="form-group">
            <label>Số tiền thưởng (VNĐ)</label>
            <input id="ab-amount" type="number" min="1000" step="1" value="500000" required />
          </div>
        </div>
        <div class="form-group">
          <label>Lý do thưởng</label>
          <input id="ab-reason" placeholder="Ví dụ: Thưởng đạt KPI doanh số tuần, thưởng chuyên cần..." required />
        </div>
        <button type="submit" class="btn btn-primary">Lưu khoản thưởng</button>
      </form>
    `
  );
  $("add-bonus-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/bonuses", {
        method: "POST",
        body: JSON.stringify({
          employee_id: Number($("ab-emp").value),
          bonus_month: $("ab-month").value,
          amount: Number($("ab-amount").value),
          reason: $("ab-reason").value.trim(),
        }),
      });
      closeModal();
      showToast("Đã thêm khoản thưởng vào bảng lương", "success");
      loadPayroll();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

window.deleteBonus = async function (bonusId) {
  try {
    await api(`/api/bonuses/${bonusId}`, { method: "DELETE" });
    showToast("Đã xóa khoản thưởng");
    loadPayroll();
  } catch (err) {
    showToast(err.message, "error");
  }
};

async function downloadXlsx(url, fallbackFilename) {
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    if (!res.ok) throw new Error("Không thể xuất file Excel (.xlsx)");
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = fallbackFilename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(blobUrl);
    showToast("Đã tải xuống file Excel (.xlsx)", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function exportPayrollXlsx() {
  const month = $("payroll-month").value;
  const storeId = $("payroll-store").value;
  const params = new URLSearchParams({ month });
  if (storeId) params.set("store_id", storeId);
  await downloadXlsx(`/api/payroll/export?${params.toString()}`, `bang-cong-luong-${month}.xlsx`);
}

async function exportLogsXlsx() {
  const params = new URLSearchParams();
  const workDate = $("logs-date").value;
  const month = $("logs-month").value;
  if (workDate) params.set("work_date", workDate);
  else if (month) params.set("month", month);
  if ($("logs-store").value) params.set("store_id", $("logs-store").value);
  if ($("logs-employee").value) params.set("employee_id", $("logs-employee").value);
  if ($("logs-status").value) params.set("status", $("logs-status").value);
  const scope = workDate || month || "all";
  await downloadXlsx(`/api/attendance/export?${params.toString()}`, `bang-cham-cong-${scope}.xlsx`);
}

// -------------------- Leave Requests --------------------

async function submitLeaveRequest(e) {
  e.preventDefault();
  try {
    await api("/api/leave-requests", {
      method: "POST",
      body: JSON.stringify({
        request_type: $("lr-type").value,
        target_date: $("lr-date").value,
        shift_id: $("lr-shift").value ? Number($("lr-shift").value) : null,
        reason: $("lr-reason").value.trim(),
      }),
    });
    $("lr-reason").value = "";
    showToast("Đã gửi đơn thành công", "success");
    loadLeaves();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function loadLeaves() {
  try {
    const data = await api("/api/leave-requests");
    const listEl = $("leaves-list");
    if (!data.requests.length) {
      listEl.innerHTML = `<div class="muted">Chưa có đơn từ nào.</div>`;
      return;
    }
    const isMgr = state.user.role === "manager";
    listEl.innerHTML = data.requests
      .map((r) => {
        const actionBtns =
          isMgr && r.status === "pending"
            ? `
              <div class="btn-row" style="margin-top:8px;">
                <button type="button" class="btn btn-primary btn-sm" onclick="reviewLeave(${r.id}, 'approved')">Duyệt</button>
                <button type="button" class="btn btn-danger btn-sm" onclick="reviewLeave(${r.id}, 'rejected')">Từ chối</button>
              </div>
            `
            : "";
        return `
          <div class="item-card">
            <div>
              <strong>${escapeHtml(r.emp_code)} — ${escapeHtml(r.full_name)}</strong>
              <div class="muted">${leaveTypeLabel(r.request_type)} • Ngày ${escapeHtml(r.target_date)} ${r.shift_name ? `(${escapeHtml(r.shift_name)})` : ""}</div>
              <div>${escapeHtml(r.reason)}</div>
              ${r.review_note ? `<div class="muted">Phản hồi: ${escapeHtml(r.review_note)}</div>` : ""}
              ${actionBtns}
            </div>
            <div>${leaveStatusBadge(r.status)}</div>
          </div>
        `;
      })
      .join("");
  } catch (err) {
    showToast(err.message, "error");
  }
}

window.reviewLeave = async function (reqId, status) {
  try {
    await api(`/api/leave-requests/${reqId}`, {
      method: "PATCH",
      body: JSON.stringify({ status, review_note: status === "approved" ? "Quản lý đã duyệt" : "Không đủ điều kiện" }),
    });
    showToast("Đã xử lý đơn", "success");
    loadLeaves();
  } catch (err) {
    showToast(err.message, "error");
  }
};

// -------------------- Admin Tab (Manager Only) --------------------

async function loadAdminTab() {
  if (state.user.role !== "manager") return;
  try {
    const [empRes, storeRes, shiftRes] = await Promise.all([
      api("/api/employees"),
      api("/api/stores"),
      api("/api/shifts"),
    ]);
    state.employees = empRes.employees;
    state.stores = storeRes.stores;
    state.shifts = shiftRes.shifts;

    $("admin-emp-body").innerHTML = state.employees
      .map((e) => `
        <tr>
          <td><strong>${escapeHtml(e.emp_code)}</strong></td>
          <td>${escapeHtml(e.full_name)}</td>
          <td>${e.role === "manager" ? "Quản lý" : "Bán hàng"}</td>
          <td>${escapeHtml(e.store_name || "--")}</td>
          <td>${escapeHtml(e.shift_name || "--")}</td>
          <td>${formatMoney(e.base_salary)}/h</td>
          <td>${formatMoney(e.allowance || 0)}</td>
          <td>${e.commission_rate}%</td>
          <td>${e.status === "active" ? `<span class="badge badge-success">Hoạt động</span>` : `<span class="badge badge-danger">Đã khóa</span>`}</td>
          <td>
            <button type="button" class="btn btn-outline btn-sm" onclick="openEditEmployee(${e.id})">Sửa</button>
          </td>
        </tr>
      `)
      .join("");

    $("admin-stores-list").innerHTML = state.stores
      .map((s) => `
        <div class="item-card">
          <div>
            <strong>${escapeHtml(s.code)} — ${escapeHtml(s.name)}</strong>
            <div class="muted">${escapeHtml(s.address)}</div>
            <div class="muted">GPS: ${s.lat}, ${s.lng} • Bán kính: ${s.radius_m}m</div>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-outline btn-sm" onclick="openEditStoreModal(${s.id})">Sửa</button>
            <button type="button" class="btn btn-danger btn-sm" onclick="confirmDeleteStore(${s.id})">Xóa</button>
          </div>
        </div>
      `)
      .join("");

    $("admin-shifts-list").innerHTML = state.shifts
      .map((sh) => `
        <div class="item-card">
          <div>
            <strong>${escapeHtml(sh.name)} (${escapeHtml(sh.code)})</strong>
            <div class="muted">Giờ ca: ${sh.start_time} - ${sh.end_time} • Chuẩn: ${sh.standard_hours}h • Cho phép trễ: ${sh.grace_minutes} phút</div>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-outline btn-sm" onclick="openEditShiftModal(${sh.id})">Sửa</button>
            <button type="button" class="btn btn-danger btn-sm" onclick="confirmDeleteShift(${sh.id})">Xóa</button>
          </div>
        </div>
      `)
      .join("");

    try {
      const net = await api("/api/server-info");
      const urls = net.lan_urls || [];
      $("mobile-access-info").innerHTML = urls.length
        ? urls
            .map(
              (u) => `
                <div class="lan-url-box">
                  <div>
                    <div class="lan-url-code">${escapeHtml(u)}</div>
                    <div class="muted">Mở link này trên điện thoại (cùng Wi-Fi với máy chủ) rồi chọn "Thêm vào màn hình chính" để dùng như app.</div>
                  </div>
                  <button type="button" class="btn btn-outline btn-sm" onclick="copyLanUrl('${escapeHtml(u)}')">Sao chép link</button>
                </div>
              `
            )
            .join("")
        : `<div class="muted">Không phát hiện IP mạng LAN. Mở tại ${escapeHtml(net.local_url)}.</div>`;
    } catch {
      $("mobile-access-info").innerHTML = `<div class="muted">Không lấy được thông tin mạng LAN.</div>`;
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

window.copyLanUrl = async function (url) {
  try {
    await navigator.clipboard.writeText(url);
    showToast("Đã sao chép: " + url, "success");
  } catch {
    showToast("Link: " + url);
  }
};

function openAddEmployeeModal() {
  const storeOpts = state.stores.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("");
  const shiftOpts = state.shifts.map((sh) => `<option value="${sh.id}">${escapeHtml(sh.name)}</option>`).join("");
  openModal(
    "Thêm tài khoản Quản lý / Nhân viên",
    `
      <form id="add-emp-form" class="stack-md">
        <div class="grid-2">
          <div class="form-group"><label>Mã nhân viên</label><input id="ae-code" placeholder="NV005 hoặc QL002" required /></div>
          <div class="form-group"><label>Họ và tên</label><input id="ae-name" required /></div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label>Vai trò tài khoản</label>
            <select id="ae-role">
              <option value="staff">Nhân viên bán hàng</option>
              <option value="manager">Quản lý</option>
            </select>
          </div>
          <div class="form-group"><label>PIN đăng nhập (4-12 số)</label><input id="ae-pin" value="1234" required /></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Số điện thoại</label><input id="ae-phone" /></div>
          <div class="form-group"><label>Cửa hàng</label><select id="ae-store">${storeOpts}</select></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Ca mặc định</label><select id="ae-shift">${shiftOpts}</select></div>
          <div class="form-group"><label>Lương theo giờ làm (VNĐ/giờ)</label><input id="ae-salary" type="number" min="0" step="1" value="35000" placeholder="Ví dụ: 35000" /></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Phụ cấp cố định (VNĐ/tháng)</label><input id="ae-allowance" type="number" min="0" step="1" value="500000" /></div>
          <div class="form-group"><label>Hoa hồng doanh số (%)</label><input id="ae-comm" type="number" min="0" max="50" step="any" value="2.5" /></div>
        </div>
        <button type="submit" class="btn btn-primary">Lưu tài khoản</button>
      </form>
    `
  );
  $("add-emp-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/employees", {
        method: "POST",
        body: JSON.stringify({
          emp_code: $("ae-code").value.trim(),
          full_name: $("ae-name").value.trim(),
          phone: $("ae-phone").value.trim(),
          pin: $("ae-pin").value.trim(),
          role: $("ae-role").value,
          store_id: Number($("ae-store").value),
          default_shift_id: Number($("ae-shift").value),
          base_salary: Number($("ae-salary").value || 35000),
          allowance: Number($("ae-allowance").value || 0),
          commission_rate: Number($("ae-comm").value || 2.0),
        }),
      });
      closeModal();
      showToast("Đã tạo tài khoản mới", "success");
      loadAdminTab();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

window.openEditEmployee = function (empId) {
  const emp = state.employees.find((x) => x.id === empId);
  if (!emp) return;
  const storeOpts = state.stores
    .map((s) => `<option value="${s.id}" ${s.id === emp.store_id ? "selected" : ""}>${escapeHtml(s.name)}</option>`)
    .join("");
  const shiftOpts = state.shifts
    .map((sh) => `<option value="${sh.id}" ${sh.id === emp.default_shift_id ? "selected" : ""}>${escapeHtml(sh.name)}</option>`)
    .join("");
  openModal(
    `Sửa tài khoản — ${emp.emp_code}`,
    `
      <form id="edit-emp-form" class="stack-md">
        <div class="grid-2">
          <div class="form-group"><label>Họ và tên</label><input id="ee-name" value="${escapeHtml(emp.full_name)}" required /></div>
          <div class="form-group">
            <label>Vai trò</label>
            <select id="ee-role">
              <option value="staff" ${emp.role === "staff" ? "selected" : ""}>Nhân viên bán hàng</option>
              <option value="manager" ${emp.role === "manager" ? "selected" : ""}>Quản lý</option>
            </select>
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Cửa hàng</label><select id="ee-store">${storeOpts}</select></div>
          <div class="form-group"><label>Ca mặc định</label><select id="ee-shift">${shiftOpts}</select></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Lương theo giờ làm (VNĐ/giờ)</label><input id="ee-salary" type="number" min="0" step="1" value="${emp.base_salary}" /></div>
          <div class="form-group"><label>Phụ cấp cố định (VNĐ)</label><input id="ee-allowance" type="number" min="0" step="1" value="${emp.allowance || 0}" /></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Hoa hồng (%)</label><input id="ee-comm" type="number" min="0" max="50" step="any" value="${emp.commission_rate}" /></div>
          <div class="form-group">
            <label>Trạng thái</label>
            <select id="ee-status">
              <option value="active" ${emp.status === "active" ? "selected" : ""}>Hoạt động</option>
              <option value="inactive" ${emp.status === "inactive" ? "selected" : ""}>Tạm khóa</option>
            </select>
          </div>
        </div>
        <div class="form-group"><label>Đặt lại PIN (bỏ trống nếu giữ nguyên)</label><input id="ee-pin" placeholder="PIN mới" /></div>
        <button type="submit" class="btn btn-primary">Cập nhật</button>
      </form>
    `
  );
  $("edit-emp-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = {
      full_name: $("ee-name").value.trim(),
      role: $("ee-role").value,
      store_id: Number($("ee-store").value),
      default_shift_id: Number($("ee-shift").value),
      base_salary: Number($("ee-salary").value || 0),
      allowance: Number($("ee-allowance").value || 0),
      commission_rate: Number($("ee-comm").value || 0),
      status: $("ee-status").value,
    };
    const newPin = $("ee-pin").value.trim();
    if (newPin) payload.pin = newPin;
    try {
      await api(`/api/employees/${empId}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      closeModal();
      showToast("Đã cập nhật nhân viên", "success");
      loadAdminTab();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
};

function openStoreModal(store = null) {
  const isEdit = Boolean(store);
  openModal(
    isEdit ? `Sửa cửa hàng — ${store.code}` : "Thêm cửa hàng / Điểm bán",
    `
      <form id="store-form" class="stack-md">
        <div class="grid-2">
          <div class="form-group"><label>Mã cửa hàng</label><input id="as-code" placeholder="CH03" value="${escapeHtml(store?.code || "")}" required /></div>
          <div class="form-group"><label>Tên cửa hàng</label><input id="as-name" value="${escapeHtml(store?.name || "")}" required /></div>
        </div>
        <div class="form-group"><label>Địa chỉ</label><input id="as-addr" value="${escapeHtml(store?.address || "")}" required /></div>
        <div class="grid-2">
          <div class="form-group"><label>Vĩ độ (Lat)</label><input id="as-lat" type="number" step="any" value="${store ? store.lat : 10.7769}" required /></div>
          <div class="form-group"><label>Kinh độ (Lng)</label><input id="as-lng" type="number" step="any" value="${store ? store.lng : 106.7009}" required /></div>
        </div>
        <div class="form-group"><label>Bán kính cho phép (mét)</label><input id="as-rad" type="number" min="50" max="5000" step="1" value="${store ? store.radius_m : 300}" required /></div>
        <button type="submit" class="btn btn-primary">${isEdit ? "Cập nhật cửa hàng" : "Lưu cửa hàng"}</button>
      </form>
    `
  );
  $("store-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api(isEdit ? `/api/stores/${store.id}` : "/api/stores", {
        method: isEdit ? "PATCH" : "POST",
        body: JSON.stringify({
          code: $("as-code").value.trim(),
          name: $("as-name").value.trim(),
          address: $("as-addr").value.trim(),
          lat: Number($("as-lat").value),
          lng: Number($("as-lng").value),
          radius_m: Number($("as-rad").value),
        }),
      });
      closeModal();
      showToast(isEdit ? "Đã cập nhật cửa hàng" : "Đã thêm cửa hàng mới", "success");
      await loadAdminTab();
      populateSelectors();
      const myStore = state.stores.find((s) => s.id === state.user.store_id);
      if (myStore) $("header-store-info").textContent = myStore.name;
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

function openAddStoreModal() {
  openStoreModal(null);
}

window.openEditStoreModal = function (storeId) {
  const store = state.stores.find((s) => s.id === storeId);
  if (store) openStoreModal(store);
};

window.confirmDeleteStore = function (storeId) {
  const store = state.stores.find((s) => s.id === storeId);
  if (!store) return;
  openModal(
    "Xác nhận xóa cửa hàng",
    `
      <div class="stack-md">
        <p>Bạn có chắc muốn xóa cửa hàng <strong>${escapeHtml(store.code)} — ${escapeHtml(store.name)}</strong>?</p>
        <p class="muted">Lưu ý: Không thể xóa nếu cửa hàng đang có nhân viên hoặc dữ liệu chấm công.</p>
        <div class="btn-row">
          <button type="button" class="btn btn-danger" id="btn-confirm-del-store">Xóa cửa hàng</button>
          <button type="button" class="btn btn-outline" onclick="closeModal()">Hủy</button>
        </div>
      </div>
    `
  );
  $("btn-confirm-del-store").addEventListener("click", async () => {
    try {
      await api(`/api/stores/${storeId}`, { method: "DELETE" });
      closeModal();
      showToast("Đã xóa cửa hàng", "success");
      await loadAdminTab();
      populateSelectors();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
};

function openShiftModal(shift = null) {
  const isEdit = Boolean(shift);
  openModal(
    isEdit ? `Sửa ca làm việc — ${shift.code}` : "Thêm ca làm việc",
    `
      <form id="shift-form" class="stack-md">
        <div class="grid-2">
          <div class="form-group"><label>Mã ca</label><input id="ash-code" placeholder="CA_DEM" value="${escapeHtml(shift?.code || "")}" required /></div>
          <div class="form-group"><label>Tên ca</label><input id="ash-name" placeholder="Ca Tăng Cường" value="${escapeHtml(shift?.name || "")}" required /></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Giờ bắt đầu</label><input id="ash-start" type="time" value="${escapeHtml(shift?.start_time || "09:00")}" required /></div>
          <div class="form-group"><label>Giờ kết thúc</label><input id="ash-end" type="time" value="${escapeHtml(shift?.end_time || "13:00")}" required /></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Cho phép đi trễ (phút)</label><input id="ash-grace" type="number" min="0" max="120" step="1" value="${shift ? shift.grace_minutes : 10}" required /></div>
          <div class="form-group"><label>Số giờ chuẩn</label><input id="ash-hours" type="number" min="0.5" max="24" step="any" value="${shift ? shift.standard_hours : 4.0}" required /></div>
        </div>
        <button type="submit" class="btn btn-primary">${isEdit ? "Cập nhật ca làm việc" : "Lưu ca làm việc"}</button>
      </form>
    `
  );
  $("shift-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api(isEdit ? `/api/shifts/${shift.id}` : "/api/shifts", {
        method: isEdit ? "PATCH" : "POST",
        body: JSON.stringify({
          code: $("ash-code").value.trim(),
          name: $("ash-name").value.trim(),
          start_time: $("ash-start").value,
          end_time: $("ash-end").value,
          grace_minutes: Number($("ash-grace").value),
          standard_hours: Number($("ash-hours").value),
        }),
      });
      closeModal();
      showToast(isEdit ? "Đã cập nhật ca làm việc" : "Đã thêm ca làm việc", "success");
      await loadAdminTab();
      populateSelectors();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

function openAddShiftModal() {
  openShiftModal(null);
}

window.openEditShiftModal = function (shiftId) {
  const shift = state.shifts.find((sh) => sh.id === shiftId);
  if (shift) openShiftModal(shift);
};

window.confirmDeleteShift = function (shiftId) {
  const shift = state.shifts.find((sh) => sh.id === shiftId);
  if (!shift) return;
  openModal(
    "Xác nhận xóa ca làm việc",
    `
      <div class="stack-md">
        <p>Bạn có chắc muốn xóa ca <strong>${escapeHtml(shift.name)} (${escapeHtml(shift.code)})</strong>?</p>
        <p class="muted">Lưu ý: Không thể xóa nếu ca đang được gán cho nhân viên, chấm công hoặc đơn từ.</p>
        <div class="btn-row">
          <button type="button" class="btn btn-danger" id="btn-confirm-del-shift">Xóa ca làm việc</button>
          <button type="button" class="btn btn-outline" onclick="closeModal()">Hủy</button>
        </div>
      </div>
    `
  );
  $("btn-confirm-del-shift").addEventListener("click", async () => {
    try {
      await api(`/api/shifts/${shiftId}`, { method: "DELETE" });
      closeModal();
      showToast("Đã xóa ca làm việc", "success");
      await loadAdminTab();
      populateSelectors();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
};

// -------------------- Init & Event Binding --------------------

async function init() {
  $("login-form").addEventListener("submit", handleLogin);
  $("logout-btn").addEventListener("click", () => logout(true));
  $("modal-close").addEventListener("click", closeModal);
  $("modal-backdrop").addEventListener("click", (e) => {
    if (e.target === $("modal-backdrop")) closeModal();
  });

  document.querySelectorAll(".nav-tab, .mobile-nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("ci-store").addEventListener("change", updateGpsDisplay);
  $("btn-get-gps").addEventListener("click", getRealGps);
  $("btn-sim-gps").addEventListener("click", simulateStoreGps);
  $("btn-mobile-cam").addEventListener("click", () => $("cam-file-input").click());
  $("cam-file-input").addEventListener("change", handlePhotoFileInput);
  $("btn-start-cam").addEventListener("click", startCamera);
  $("btn-snap-cam").addEventListener("click", snapPhoto);
  $("btn-clear-cam").addEventListener("click", clearPhoto);
  $("btn-check-in").addEventListener("click", doCheckIn);
  $("btn-check-out").addEventListener("click", doCheckOut);
  $("btn-refresh-today").addEventListener("click", loadTodayCheckin);

  $("btn-refresh-dash").addEventListener("click", loadDashboard);
  $("btn-filter-logs").addEventListener("click", loadAttendanceLogs);
  $("btn-clear-date").addEventListener("click", () => {
    $("logs-date").value = "";
    loadAttendanceLogs();
  });
  $("btn-export-logs-xlsx").addEventListener("click", exportLogsXlsx);

  $("btn-load-payroll").addEventListener("click", loadPayroll);
  $("btn-open-add-bonus").addEventListener("click", openAddBonusModal);
  $("btn-export-xlsx").addEventListener("click", exportPayrollXlsx);

  $("leave-form").addEventListener("submit", submitLeaveRequest);
  $("btn-refresh-leaves").addEventListener("click", loadLeaves);

  $("btn-open-add-bonus-admin").addEventListener("click", openAddBonusModal);
  $("btn-open-add-emp").addEventListener("click", openAddEmployeeModal);
  $("btn-open-add-store").addEventListener("click", openAddStoreModal);
  $("btn-open-add-shift").addEventListener("click", openAddShiftModal);

  await loadBootstrap();
  if (state.token) {
    try {
      await enterApp();
    } catch {
      logout(false);
    }
  }
}

let deferredPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
  if ($("btn-install-pwa")) {
    $("btn-install-pwa").classList.remove("hidden");
  }
});

if ($("btn-install-pwa")) {
  $("btn-install-pwa").addEventListener("click", async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    $("btn-install-pwa").classList.add("hidden");
  });
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

init();
