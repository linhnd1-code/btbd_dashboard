// Web Worker cho bản "xem online không cần server": tự tải Google Sheet mỗi 60s và chạy CHÍNH
// code Python của backend (sheet_sync + fleet_service + api/public.build_snapshot) ngay trong
// trình duyệt bằng Pyodide — số liệu khớp 100% bản chạy server, không phải viết lại logic sang JS.
// Mã nguồn Python được build_cloud_zip.py chép vào /py/ (kèm py/manifest.json).
/* global importScripts, loadPyodide */
const PYODIDE_URL = 'https://cdn.jsdelivr.net/pyodide/v0.27.7/full/pyodide.js';
const REFRESH_INTERVAL_MS = 60_000;

const BOOTSTRAP = `
import io, json, os, sys, types
os.environ["DATABASE_URL"] = "sqlite:////tmp/fleet.db"
sys.path.insert(0, "/app")

# Bản xem công khai không có đăng nhập — thay core.security (jose/bcrypt) bằng bản rỗng.
_security = types.ModuleType("core.security")
_security.get_current_user = lambda: None
_security.require_roles = lambda *roles: (lambda: None)
sys.modules["core.security"] = _security

import openpyxl
import models.app_settings, models.maintenance_record, models.vehicle, models.vehicle_maintenance_status, models.vehicle_usage
from core.database import Base, SessionLocal, engine
from services import sheet_sync
from api.public import build_snapshot

Base.metadata.create_all(bind=engine)
sheet_sync.MAX_FETCH_ATTEMPTS = 1  # worker tự thử lại ở vòng 60s sau, không sleep chặn

def apply_settings(settings_json):
    # Cài đặt (ngưỡng cảnh báo...) nằm trong DB của máy đóng gói, không có trong Sheet —
    # nạp lại từ snapshot đi kèm để bản online tính giống hệt.
    from services import fleet_service
    db = SessionLocal()
    try:
        fleet_service.update_settings(db, json.loads(settings_json))
    finally:
        db.close()

def refresh(path):
    sheet_sync.fetch_workbook = lambda: openpyxl.load_workbook(path, data_only=True)
    db = SessionLocal()
    try:
        sheet_sync.sync_from_sheet(db)
        return json.dumps(build_snapshot(db), ensure_ascii=False)
    finally:
        db.close()
`;

let pyodide = null;

async function init(settings) {
  importScripts(PYODIDE_URL);
  pyodide = await loadPyodide();
  await pyodide.loadPackage(['sqlalchemy', 'pydantic', 'micropip', 'tzdata', 'requests']);
  const micropip = pyodide.pyimport('micropip');
  await micropip.install(['openpyxl==3.1.5', 'fastapi==0.115.6']);

  const files = await (await fetch('/py/manifest.json')).json();
  for (const file of files) {
    const text = await (await fetch(`/py/${file}`)).text();
    const dir = `/app/${file}`.split('/').slice(0, -1).join('/');
    pyodide.FS.mkdirTree(dir);
    pyodide.FS.writeFile(`/app/${file}`, text);
  }
  pyodide.runPython(BOOTSTRAP);
  if (settings) pyodide.globals.get('apply_settings')(JSON.stringify(settings));
}

async function refreshOnce(sheetUrl) {
  const started = Date.now();
  try {
    const response = await fetch(`${sheetUrl}${sheetUrl.includes('?') ? '&' : '?'}_=${started}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Google Sheet trả về lỗi ${response.status}`);
    pyodide.FS.writeFile('/tmp/sheet.xlsx', new Uint8Array(await response.arrayBuffer()));
    const json = pyodide.globals.get('refresh')('/tmp/sheet.xlsx');
    postMessage({ type: 'snapshot', snapshot: JSON.parse(json), tookMs: Date.now() - started });
  } catch (err) {
    postMessage({ type: 'error', message: String(err.message || err).split('\n').slice(-2).join(' ') });
  }
}

let wakeUp = null; // gọi để bỏ qua thời gian chờ còn lại và đọc Sheet ngay (admin bấm cập nhật)
let pendingSettings = null;

self.onmessage = async (event) => {
  if (event.data?.type === 'refresh') {
    wakeUp?.();
    return;
  }
  if (event.data?.type === 'settings') {
    pendingSettings = event.data.settings;
    wakeUp?.();
    return;
  }
  if (event.data?.type !== 'start') return;
  const { sheetUrl, settings } = event.data;
  try {
    await init(settings);
  } catch (err) {
    postMessage({ type: 'error', message: `Không khởi động được bộ đọc Sheet: ${err.message || err}` });
    return;
  }
  // Đếm 60s tính từ lúc xong lần trước — máy yếu xử lý chậm cũng không bị chồng nhiều lần.
  for (;;) {
    if (pendingSettings) {
      pyodide.globals.get('apply_settings')(JSON.stringify(pendingSettings));
      pendingSettings = null;
    }
    await refreshOnce(sheetUrl);
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, REFRESH_INTERVAL_MS);
      wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    wakeUp = null;
  }
};
