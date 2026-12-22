// Chế độ "bản xem online" chỉ-đọc, không đăng nhập: build với VITE_STATIC_SNAPSHOT=1, mọi lời
// gọi API GET được trả lời từ các file JSON dựng sẵn. Lọc/phân trang làm lại ở client cho khớp
// đúng logic fleet_service.py, để các màn hình không cần biết đang chạy chế độ nào.
//   - Realtime: VITE_SNAPSHOT_URL trỏ tới backend (".../api/v1/public/snapshot", xem
//     backend/api/public.py) — backend tính lại sau mỗi lần đồng bộ Sheet 60s.
//   - Realtime KHÔNG cần server: VITE_LIVE_SHEET_URL = link export xlsx của Google Sheet —
//     public/live-sheet-worker.js tự tải Sheet mỗi 60s và chạy code Python backend ngay trong
//     trình duyệt (Pyodide). Trong lúc chờ lần tính đầu, hiển thị /snapshot/*.json đi kèm bản build.
//   - Có đăng nhập (VITE_VAULT=1): như trên nhưng dữ liệu đóng gói + link Sheet nằm trong vault
//     mã hoá, chỉ có sau khi đăng nhập (xem vault.js -> setVaultData).
//   - Đứng yên: để trống -> đọc /snapshot/*.json đi kèm bản build (export_static_snapshot.py).
export const IS_STATIC = import.meta.env.VITE_STATIC_SNAPSHOT === '1';
export const IS_VAULT = IS_STATIC && import.meta.env.VITE_VAULT === '1';
const SNAPSHOT_BASE = import.meta.env.VITE_SNAPSHOT_URL || '/snapshot';
let liveSheetUrl = import.meta.env.VITE_LIVE_SHEET_URL || '';
export const IS_LIVE = Boolean(IS_VAULT || liveSheetUrl || import.meta.env.VITE_SNAPSHOT_URL);
const POLL_INTERVAL_MS = 60_000;
const WARMUP_RETRY_MS = 3_000;
const WARMUP_MAX_TRIES = 60; // ~3 phút — đủ cho Render free ngủ dậy + đồng bộ lần đầu

export const STATIC_USER = { id: 0, email: '', full_name: 'Khách xem', role: 'viewer', status: 'active' };

const READ_ONLY_MESSAGE = 'Bản online không có máy chủ để lưu thao tác này — vui lòng nhập trực tiếp vào Google Sheet, dashboard tự cập nhật sau khoảng 1 phút.';
let cache = new Map();
let liveSnapshot = null; // kết quả mới nhất từ live-sheet-worker / vault — ưu tiên hơn file
let activeWorker = null;
let refreshWaiters = []; // các lời gọi "cập nhật ngay" đang chờ lần đọc Sheet kế tiếp xong
const SETTINGS_OVERRIDE_KEY = 'fleet_settings_override';

// Cài đặt admin sửa trên bản online không có server để lưu chung — lưu trong trình duyệt này.
function getSettingsOverride() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_OVERRIDE_KEY) || 'null');
  } catch {
    return null;
  }
}

function requestWorker(message) {
  if (!activeWorker) return Promise.reject(new Error(READ_ONLY_MESSAGE));
  return new Promise((resolve, reject) => {
    refreshWaiters.push({ resolve, reject });
    activeWorker.postMessage(message);
  });
}

async function writeFleet(path, method, body) {
  if (path === 'sync' && method === 'POST') {
    const snapshot = await requestWorker({ type: 'refresh' });
    return snapshot['sync-status'];
  }
  if (path === 'settings' && method === 'PUT') {
    const merged = { ...(await load('settings')), ...body };
    localStorage.setItem(SETTINGS_OVERRIDE_KEY, JSON.stringify(merged));
    const snapshot = await requestWorker({ type: 'settings', settings: merged });
    return snapshot.settings;
  }
  throw new Error(READ_ONLY_MESSAGE);
}

/** Nạp dữ liệu vừa giải mã từ vault (sau đăng nhập); null = đăng xuất. */
export function setVaultData(data) {
  liveSnapshot = data ? data.snapshot : null;
  liveSheetUrl = data ? data.sheetUrl : '';
  cache = new Map();
}

async function fetchJson(name) {
  for (let attempt = 1; ; attempt += 1) {
    const r = await fetch(`${SNAPSHOT_BASE}/${name}.json`, { cache: 'no-store' });
    if (r.ok) return r.json();
    // 503 = máy chủ vừa khởi động, chưa đồng bộ xong lần đầu — chờ rồi thử lại thay vì báo lỗi.
    if (r.status !== 503 || attempt >= WARMUP_MAX_TRIES) throw new Error(`Không tải được dữ liệu ${name}`);
    await new Promise((resolve) => setTimeout(resolve, WARMUP_RETRY_MS));
  }
}

function load(name) {
  if (liveSnapshot) {
    return name in liveSnapshot ? Promise.resolve(liveSnapshot[name]) : Promise.reject(new Error(`Không có dữ liệu ${name}`));
  }
  if (!cache.has(name)) {
    const promise = fetchJson(name);
    promise.catch(() => cache.delete(name)); // lỗi thì lần sau tải lại, không kẹt lỗi trong cache
    cache.set(name, promise);
  }
  return cache.get(name);
}

const includesCI = (value, needle) => (value || '').toLowerCase().includes(needle.toLowerCase());

function isoWeekKey(dateValue) {
  const [year, month, day] = dateValue.split('-').map(Number);
  const thursday = new Date(Date.UTC(year, month - 1, day));
  const weekday = (thursday.getUTCDay() + 6) % 7;
  thursday.setUTCDate(thursday.getUTCDate() - weekday + 3);
  const weekYear = thursday.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(weekYear, 0, 4));
  const firstWeekday = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstWeekday + 3);
  const week = 1 + Math.round((thursday - firstThursday) / 604800000);
  return `${weekYear}-W${String(week).padStart(2, '0')}`;
}

function buildReport(records, period, startDate, endDate) {
  if (period === 'range' && (!startDate || !endDate || startDate > endDate)) {
    throw new Error('Khoảng ngày báo cáo không hợp lệ');
  }

  const groups = new Map();
  for (const record of records) {
    const exitDate = String(record.exit_date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(exitDate)) continue;
    if (period === 'range' && (exitDate < startDate || exitDate > endDate)) continue;
    const label =
      period === 'week' ? isoWeekKey(exitDate) : period === 'month' ? exitDate.slice(0, 7) : exitDate;

    let group = groups.get(label);
    if (!group) {
      group = {
        count: 0,
        total_cost: 0,
        category_totals: {},
        vehicle_plates: new Set(),
        department_costs: {},
        garage_costs: {},
        garage_counts: {},
        category_records: {},
        maintenance_records: [],
        roadside_records: [],
        leak_records: [],
      };
      groups.set(label, group);
    }

    group.count += 1;
    const note = (record.note || '').toLowerCase();
    const workType = (record.work_type || '').toLowerCase();
    const categories = note.includes('hư hỏng dọc đường')
      ? ['Sự cố sửa chữa dọc đường']
      : note.includes('chống dột')
        ? ['Kiểm tra - Sửa chữa chống dột']
        : [
            ...(workType.includes('bảo dưỡng') ? ['Bảo dưỡng'] : []),
            ...(workType.includes('sửa chữa') ? ['Sửa chữa'] : []),
            ...(workType.includes('ắc quy') || workType.includes('acquy') ? ['Acquy'] : []),
            ...(workType.includes('thay lốp') ? ['Thay lốp'] : []),
          ];
    if (!categories.length) categories.push('Khác');
    const cost = Number(record.cost) || 0;
    group.total_cost += cost;
    if (record.plate_number) group.vehicle_plates.add(record.plate_number);
    const department = (record.managing_department || '').trim() || 'Chưa phân loại';
    group.department_costs[department] = (group.department_costs[department] || 0) + cost;
    const garage = (record.garage || '').trim() || 'Chưa phân loại';
    group.garage_costs[garage] = (group.garage_costs[garage] || 0) + cost;
    group.garage_counts[garage] = (group.garage_counts[garage] || 0) + 1;
    const baseShare = Math.floor(cost / categories.length);
    categories.forEach((category, index) => {
      const categoryCost = baseShare + (index < cost - baseShare * categories.length ? 1 : 0);
      const total = group.category_totals[category] || { count: 0, total_cost: 0 };
      total.count += 1;
      total.total_cost += categoryCost;
      group.category_totals[category] = total;
      if (!group.category_records[category]) group.category_records[category] = [];
      group.category_records[category].push({ ...record, category_cost: categoryCost });
    });

    if (categories.includes('Bảo dưỡng')) group.maintenance_records.push(record);
    if (categories[0] === 'Sự cố sửa chữa dọc đường') group.roadside_records.push(record);
    if (categories[0] === 'Kiểm tra - Sửa chữa chống dột') group.leak_records.push(record);
  }

  const periods = [...groups.keys()].sort();
  const rows = periods.map((label) => {
    const group = groups.get(label);
    return {
      label,
      count: group.count,
      total_cost: group.total_cost,
      vehicle_count: group.vehicle_plates.size,
      category_costs: Object.fromEntries(
        Object.entries(group.category_totals).map(([category, values]) => [category, values.total_cost]),
      ),
      category_counts: Object.fromEntries(
        Object.entries(group.category_totals).map(([category, values]) => [category, values.count]),
      ),
      department_costs: group.department_costs,
      garage_costs: group.garage_costs,
      garage_counts: group.garage_counts,
      maintenance_count: group.category_totals['Bảo dưỡng']?.count || 0,
      repair_count: group.category_totals['Sửa chữa']?.count || 0,
      battery_count: group.category_totals.Acquy?.count || 0,
      tire_count: group.category_totals['Thay lốp']?.count || 0,
      other_count: group.category_totals['Khác']?.count || 0,
      roadside_count: group.category_totals['Sự cố sửa chữa dọc đường']?.count || 0,
      leak_repair_count: group.category_totals['Kiểm tra - Sửa chữa chống dột']?.count || 0,
    };
  });
  const details = Object.fromEntries(
    periods.map((label) => {
      const group = groups.get(label);
      const sortByExitDate = (a, b) =>
        String(b.exit_date || b.entry_date || '').localeCompare(String(a.exit_date || a.entry_date || ''));
      group.roadside_records.sort(sortByExitDate);
      group.leak_records.sort(sortByExitDate);
      group.maintenance_records.sort(sortByExitDate);
      Object.values(group.category_records).forEach((categoryRecords) => categoryRecords.sort(sortByExitDate));
      return [
        label,
        {
          categories: Object.entries(group.category_totals).map(([category, values]) => ({
            label: category,
            ...values,
          })),
          category_records: group.category_records,
          roadside_records: group.roadside_records,
          leak_records: group.leak_records,
          maintenance_records: group.maintenance_records,
        },
      ];
    }),
  );
  const report = { period, periods, rows, details };
  if (period === 'range') {
    report.start_date = startDate;
    report.end_date = endDate;
  }
  return report;
}

async function lookupVehicle(plate) {
  const all = await load('vehicle-lookup');
  if (all[plate]) return all[plate];
  if (plate.length >= 4) {
    const matches = Object.keys(all).filter((p) => p.toLowerCase().endsWith(plate.toLowerCase()));
    if (matches.length === 1) return all[matches[0]];
    if (matches.length > 1) {
      throw new Error(
        `Có ${matches.length} biển số khớp với '${plate}': ${matches.slice(0, 8).join(', ')} — vui lòng nhập đầy đủ hơn hoặc chọn từ gợi ý`,
      );
    }
  }
  throw new Error('Không tìm thấy biển số này');
}

async function resolveFleet(path, q) {
  switch (path) {
    case 'alerts': {
      const limit = Number(q.get('limit') || 20);
      const a = await load('alerts');
      return { maintenance_due: a.maintenance_due.slice(0, limit), document_expiring: a.document_expiring.slice(0, limit) };
    }
    case 'vehicles': {
      const [status, brand, search] = ['status', 'brand', 'search'].map((k) => q.get(k));
      return (await load('vehicles')).filter(
        (v) => (!status || v.status === status) && (!brand || v.brand === brand) && (!search || includesCI(v.plate_number, search)),
      );
    }
    case 'documents': {
      const docType = q.get('doc_type');
      return (await load('documents')).filter((d) => !docType || d.doc_type === docType);
    }
    case 'maintenance-schedule':
      return load('maintenance-schedule');
    case 'weekly-snapshots':
      return { snapshots: [] };
    case 'monthly-snapshots':
      return { snapshots: [] };
    case 'records': {
      const page = Number(q.get('page') || 1);
      const pageSize = Number(q.get('page_size') || 20);
      const [plate, area, week] = ['plate_number', 'area', 'week'].map((k) => q.get(k));
      const rows = (await load('records')).filter(
        (r) => (!plate || includesCI(r.plate_number, plate)) && (!area || r.area === area) && (!week || r.week === week),
      );
      return { items: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, page_size: pageSize };
    }
    case 'reports': {
      const period = q.get('period');
      if (period === 'range' || period === 'week' || period === 'month') {
        return buildReport(
          await load('records'),
          period,
          q.get('start_date'),
          q.get('end_date'),
        );
      }
      return load(period === 'month' ? 'reports-month' : 'reports-week');
    }
    case 'compare': {
      const plates = (q.get('plates') || '').split(',').map((p) => p.trim()).filter(Boolean);
      const byPlate = new Map((await load('compare')).map((r) => [r.plate_number, r]));
      return plates.map((p) => byPlate.get(p)).filter(Boolean);
    }
    default:
      if (path.startsWith('vehicle/')) return lookupVehicle(decodeURIComponent(path.slice('vehicle/'.length)));
      return load(path);
  }
}

/** Thay cho apiFetch khi IS_STATIC — trả về cùng dạng `{ status, data }` như backend. */
export async function staticFetch(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const parsed = new URL(url, window.location.origin);
  const match = parsed.pathname.match(/\/fleet\/(.+)$/);
  if (!match) throw new Error(READ_ONLY_MESSAGE);
  if (method !== 'GET') {
    const body = options.body ? JSON.parse(options.body) : undefined;
    return { status: 'success', message: 'OK', data: await writeFleet(match[1], method, body) };
  }
  return { status: 'success', message: 'OK', data: await resolveFleet(match[1], parsed.searchParams) };
}

export function fetchSnapshotMeta() {
  return load('meta');
}

function watchSheetInBrowser(onUpdate) {
  let meta = null;
  let stopped = false;
  let gotLive = false;
  const settingsPromise = load('settings')
    .then((bundled) => ({ ...bundled, ...(getSettingsOverride() || {}) }))
    .catch(() => getSettingsOverride());
  load('meta')
    .then((bundled) => {
      if (!stopped && !gotLive) onUpdate((meta = { ...bundled, pending: true }));
    })
    .catch(() => {});
  const worker = new Worker('/live-sheet-worker.js');
  worker.onmessage = ({ data }) => {
    if (stopped) return;
    const waiters = refreshWaiters;
    refreshWaiters = [];
    if (data.type === 'snapshot') {
      gotLive = true;
      liveSnapshot = data.snapshot;
      cache = new Map();
      onUpdate((meta = { ...data.snapshot.meta }));
      waiters.forEach((w) => w.resolve(data.snapshot));
    } else if (data.type === 'error') {
      onUpdate((meta = { ...(meta || {}), pending: false, error: data.message }));
      waiters.forEach((w) => w.reject(new Error(data.message)));
    }
  };
  activeWorker = worker;
  settingsPromise.then((settings) => {
    if (!stopped) worker.postMessage({ type: 'start', sheetUrl: liveSheetUrl, settings });
  });
  return () => {
    stopped = true;
    worker.terminate();
    if (activeWorker === worker) activeWorker = null;
    refreshWaiters.forEach((w) => w.reject(new Error('Đã dừng đọc Google Sheet')));
    refreshWaiters = [];
  };
}

/**
 * Hỏi meta mỗi 60s; khi backend có bản mới (exported_at đổi) thì bỏ cache và gọi onUpdate để
 * layout render lại các trang với số mới. Bản đứng yên (không có backend) thì meta không bao giờ đổi.
 * Trả về hàm huỷ theo dõi.
 */
export function watchSnapshot(onUpdate) {
  if (liveSheetUrl) return watchSheetInBrowser(onUpdate);
  let current = null;
  let stopped = false;
  async function check() {
    try {
      const meta = await fetchJson('meta');
      if (stopped) return;
      if (current && meta.exported_at !== current) {
        cache = new Map([['meta', Promise.resolve(meta)]]);
      }
      if (meta.exported_at !== current) {
        current = meta.exported_at;
        onUpdate(meta);
      }
    } catch {
      // mất mạng/máy chủ ngủ tạm thời — giữ số cũ, lần hỏi sau thử lại
    }
  }
  check();
  const id = setInterval(check, POLL_INTERVAL_MS);
  return () => {
    stopped = true;
    clearInterval(id);
  };
}
