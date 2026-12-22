"""
Đồng bộ dữ liệu đội xe trực tiếp từ Google Sheet (không cần service account):
Sheet đã được chia sẻ "Anyone with the link can view" nên có thể tải toàn bộ
workbook (mọi tab) qua URL export XLSX công khai, rồi đọc bằng openpyxl.

Vẫn giữ nguyên cách map cột (theo vị trí) như fleet_parser.py — cấu trúc cột
trong Sheet không đổi, chỉ số dòng dữ liệu tăng theo thời gian.
"""

import io
import time
from datetime import datetime

import openpyxl
import requests
from core.timezone import now_hanoi

SHEET_ID = "1E_fYmNK3TIEMt3xz7JTwG5kmttz_lKbr8xtWRYTDQOY"
EXPORT_URL = f"https://docs.google.com/spreadsheets/d/{SHEET_ID}/export?format=xlsx"

SHEET_MAINTENANCE_LOG = "Lịch sử Bảo dưỡng - sửa chữa"
SHEET_VEHICLES = "Data xe"
SHEET_MAINTENANCE_STATUS = "Data BTBD"
SHEET_VEHICLE_USAGE = "Hiệu suất sử dụng xe"

LAST_SYNC_STATUS: dict = {
    "synced_at": None,
    "records": None,
    "vehicles": None,
    "statuses": None,
    "error": None,
}

# Ngưỡng tối thiểu để coi 1 lần tải là "hợp lệ" — thấp hơn NHIỀU so với quy mô thật hiện tại
# (~200 xe, ~3000+ nhật ký) nhưng đủ cao để bắt được trường hợp Google trả về file xlsx
# rút gọn/lỗi khi bị rate-limit hoặc mạng chập chờn (mở được bằng openpyxl, không ném lỗi,
# nhưng chỉ có vài dòng) — xem ghi chú ở sync_from_sheet().
MIN_EXPECTED_VEHICLES = 50
MIN_EXPECTED_RECORDS = 200

# Quan sát thực tế (2026-08-12): Google đôi khi trả về file xlsx export RÚT GỌN (mở được bằng
# openpyxl, không lỗi, nhưng gần như trống) dù request không hề timeout — nghi do sheet quá lớn
# (~14.500 dòng) khiến Google trả bản đang tạo dở/cache lỗi khi bị polling liên tục mỗi 60s.
# Hiện tượng này có vẻ NHẤT THỜI (thử lại sau vài giây thường ra dữ liệu đủ) nên retry vài lần
# trước khi bỏ cuộc, thay vì huỷ đồng bộ ngay ở lần thử đầu.
MAX_FETCH_ATTEMPTS = 3
RETRY_DELAY_SECONDS = 8


def _to_str(value) -> str | None:
    if value is None:
        return None
    s = str(value).strip()
    return s or None


def _to_int(value) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value)
    try:
        return int(str(value).replace(",", "").replace(".", "").strip())
    except ValueError:
        return None


def _to_float(value) -> float | None:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(str(value).replace(",", "").strip())
    except ValueError:
        return None


def _to_datetime(value) -> datetime | None:
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value
    text = str(value).strip()
    for fmt in ("%d/%m/%Y %H:%M:%S", "%d/%m/%Y"):
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            continue
    return None


def fetch_workbook() -> openpyxl.Workbook:
    # Sheet log đã phình to tới hàng chục nghìn dòng — 30s từng đủ khi sheet còn nhỏ (~3000 dòng)
    # nhưng giờ hay bị "Read timed out" giữa lúc export/tải file lớn hơn. Tăng lên 90s.
    response = requests.get(EXPORT_URL, timeout=90)
    response.raise_for_status()
    return openpyxl.load_workbook(io.BytesIO(response.content), data_only=True)


def parse_maintenance_records(ws) -> list[dict]:
    records = []
    for row in ws.iter_rows(min_row=2, values_only=True):
        if not row or len(row) < 20 or not row[0]:
            continue
        records.append(
            {
                "plate_number": _to_str(row[0]),
                "vehicle_info": _to_str(row[1]),
                "manufacture_year": _to_int(row[2]),
                "odo": _to_int(row[3]),
                "odo_target": _to_int(row[4]),
                "entry_date": _to_datetime(row[5]),
                "work_type": _to_str(row[6]),
                "maintenance_category": _to_str(row[7]),
                "detail": _to_str(row[8]),
                "garage": _to_str(row[9]),
                "expected_finish_date": _to_datetime(row[10]),
                "exit_date": _to_datetime(row[11]),
                "total_hours": _to_float(row[12]),
                "note": _to_str(row[13]),
                "cost": _to_int(row[14]),
                "managing_department": _to_str(row[15]),
                "area": _to_str(row[16]),
                "week": _to_str(row[17]),
                "odo_overdue": _to_int(row[18]),
                "compliance_check": _to_str(row[19]),
            }
        )
    return records


# Sheet "Data xe" hay được chèn/bớt cột (lỗi thật 2026-11: lệch cột khiến toàn bộ hạn giấy tờ
# và ODO đọc nhầm cột khác) — nên dò cột theo TÊN TIÊU ĐỀ, không theo vị trí. Mỗi trường liệt kê
# các tên tiêu đề có thể gặp (đã chuẩn hoá: chữ thường, gộp khoảng trắng/xuống dòng). Tiêu đề trùng
# tên thì lấy cột ĐẦU TIÊN, trừ các trường trong VEHICLE_LAST_MATCH_FIELDS lấy cột CUỐI — "Đội xe"
# đầu tiên (cột AD) chỉ lặp lại "Quản lý", cột "Đội xe" thật nằm sau (AQ, khớp 100% sheet Hiệu suất).
VEHICLE_COLUMNS = {
    "status": ["tình trạng"],
    "plate_number": ["biển số"],
    "load_capacity": ["tải trọng"],
    "brand": ["hãng xe"],
    "vehicle_model": ["model"],
    "manufacture_year": ["năm sx"],
    "manager_unit": ["quản lý"],
    "fleet_team": ["đội xe"],
    "lifespan_year": ["niên hạn"],
    "operation_date": ["ngày hoạt động"],
    "years_used": ["năm đã sd"],
    "registration_number": ["số giấy đăng ký"],
    "registration_date": ["ngày cấp đăng kí", "ngày cấp đăng ký"],
    "chassis_number": ["số khung"],
    "engine_number": ["số máy"],
    "inspection_code": ["mã đăng kiểm"],
    "management_number": ["số quản lý"],
    "receipt_date": ["ngày nhận xe"],
    "inspection_expiry": ["hạn đăng kiểm"],
    "road_fee_expiry": ["hạn phí đ. bộ", "hạn phí đường bộ"],
    "registration_expiry": ["hạn giấy thế chấp", "hạn giấy đăng ký"],
    "civil_insurance_expiry": ["hạn bh dân sự"],
    "physical_insurance_expiry": ["hạn bh vật chất"],
    "decal_expiry": ["hạn phù hiệu"],
    "odo": ["số odo"],
    "insurance_provider": ["ncc bảo hiểm"],
}
VEHICLE_INT_FIELDS = {"manufacture_year", "odo"}
VEHICLE_DATETIME_FIELDS = {"operation_date"}
VEHICLE_LAST_MATCH_FIELDS = {"fleet_team"}
VEHICLE_REQUIRED_FIELDS = {"plate_number", "status", "inspection_expiry", "odo"}


def _normalize_header(value) -> str:
    return " ".join(str(value or "").split()).lower()


def _locate_columns(
    header_row, spec: dict[str, list[str]], last_match: set[str] = frozenset()
) -> dict[str, int]:
    first_index: dict[str, int] = {}
    last_index: dict[str, int] = {}
    for i, value in enumerate(header_row):
        first_index.setdefault(_normalize_header(value), i)
        last_index[_normalize_header(value)] = i
    located = {}
    for field, aliases in spec.items():
        index = last_index if field in last_match else first_index
        for alias in aliases:
            if alias in index:
                located[field] = index[alias]
                break
    return located


def parse_vehicles(ws) -> list[dict]:
    rows = ws.iter_rows(values_only=True)
    columns = _locate_columns(
        next(rows, ()), VEHICLE_COLUMNS, VEHICLE_LAST_MATCH_FIELDS
    )
    missing = VEHICLE_REQUIRED_FIELDS - columns.keys()
    if missing:
        # Thiếu cột bắt buộc = Sheet đổi tiêu đề — huỷ đồng bộ còn hơn ghi dữ liệu sai vào DB.
        raise ValueError(
            f"Sheet '{SHEET_VEHICLES}' thiếu cột: {', '.join(sorted(missing))}"
        )

    vehicles = []
    for row in rows:
        if not row:
            continue
        cell = {f: (row[i] if i < len(row) else None) for f, i in columns.items()}
        if not cell.get("plate_number"):
            continue
        vehicle = {f: None for f in VEHICLE_COLUMNS}
        for field, value in cell.items():
            if field in VEHICLE_INT_FIELDS:
                vehicle[field] = _to_int(value)
            elif field in VEHICLE_DATETIME_FIELDS:
                vehicle[field] = _to_datetime(value)
            else:
                vehicle[field] = _to_str(value)
        vehicles.append(vehicle)
    return vehicles


def parse_maintenance_status(ws) -> list[dict]:
    statuses = []
    for row in ws.iter_rows(min_row=2, values_only=True):
        if not row or len(row) < 21 or not row[1]:
            continue
        statuses.append(
            {
                "plate_number": _to_str(row[1]),
                "status": _to_str(row[0]),
                "load_capacity": _to_str(row[2]),
                "brand": _to_str(row[3]),
                "vehicle_model": _to_str(row[4]),
                "manager_unit": _to_str(row[5]),
                "manufacture_year": _to_int(row[6]),
                "current_odo": _to_int(row[7]),
                "odo_update_date": _to_datetime(row[8]),
                "last_maintenance_odo": _to_int(row[9]),
                "last_maintenance_date": _to_datetime(row[10]),
                "last_maintenance_odo_target": _to_int(row[11]),
                "next_maintenance_odo": _to_int(row[13]) if len(row) > 13 else None,
                "remaining_odo": _to_int(row[14]) if len(row) > 14 else None,
                "alert_status": _to_str(row[15]) if len(row) > 15 else None,
                "battery_replace_date": _to_str(row[16]) if len(row) > 16 else None,
                "tire_odo": _to_int(row[17]) if len(row) > 17 else None,
                "tire_replace_date": _to_str(row[18]) if len(row) > 18 else None,
                "tire_used_km": _to_int(row[19]) if len(row) > 19 else None,
                "battery_date": _to_str(row[20]) if len(row) > 20 else None,
                "note": _to_str(row[21]) if len(row) > 21 else None,
            }
        )
    return statuses


def parse_vehicle_usage(ws) -> list[dict]:
    usage = []
    for row in ws.iter_rows(min_row=2, values_only=True):
        if not row or len(row) < 11 or not row[1]:
            continue
        usage.append(
            {
                "plate_number": _to_str(row[1]),
                "status": _to_str(row[0]),
                "load_capacity": _to_str(row[2]),
                "brand": _to_str(row[3]),
                "manufacture_year": _to_int(row[4]),
                "manager_unit": _to_str(row[5]),
                "odo": _to_int(row[6]),
                "odo_update_date": _to_datetime(row[7]),
                "fleet_team": _to_str(row[8]),
                "idle_days": _to_int(row[9]),
                "usage_status": _to_str(row[10]),
            }
        )
    return usage


def sync_from_sheet(db) -> dict:
    """Tải trực tiếp từ Google Sheet (link công khai) và nạp lại toàn bộ 3 bảng dữ liệu."""
    from models.maintenance_record import MaintenanceRecord
    from models.vehicle import Vehicle
    from models.vehicle_maintenance_status import VehicleMaintenanceStatus
    from models.vehicle_usage import VehicleUsage

    # BẢO VỆ DỮ LIỆU — lỗi thật đã xảy ra (2026-08-12): Google đôi khi trả về file xlsx bị
    # rút gọn/lỗi (nghi do sheet đã phình to ~14.500 dòng, bị polling mỗi 60s). openpyxl vẫn mở
    # được file đó mà KHÔNG ném lỗi — chỉ parse ra rất ít dòng. Hiện tượng này có vẻ NHẤT THỜI
    # (lần gọi tay ngay sau đó thường ra đủ dữ liệu), nên thử lại vài lần trước khi bỏ cuộc, và
    # dù thử lại hết vẫn không đủ thì HUỶ đồng bộ (raise) trước khi đụng tới DB — tuyệt đối không
    # DELETE + INSERT bằng dữ liệu rác, vì 1 lần tải hỏng từng xoá sạch dữ liệu thật đang có.
    records, vehicles, statuses, usage = [], [], [], None
    failure_reason = None
    for attempt in range(1, MAX_FETCH_ATTEMPTS + 1):
        workbook = fetch_workbook()
        records = parse_maintenance_records(workbook[SHEET_MAINTENANCE_LOG])
        vehicles = parse_vehicles(workbook[SHEET_VEHICLES])
        statuses = parse_maintenance_status(workbook[SHEET_MAINTENANCE_STATUS])
        # Sheet mới thêm (2026-11) — thiếu thì bỏ qua, không làm hỏng đồng bộ 3 sheet chính.
        usage = (
            parse_vehicle_usage(workbook[SHEET_VEHICLE_USAGE])
            if SHEET_VEHICLE_USAGE in workbook.sheetnames
            else None
        )

        if (
            len(vehicles) >= MIN_EXPECTED_VEHICLES
            and len(records) >= MIN_EXPECTED_RECORDS
        ):
            failure_reason = None
            break

        failure_reason = f"vehicles={len(vehicles)}, records={len(records)}"
        if attempt < MAX_FETCH_ATTEMPTS:
            print(
                f"[sheet_sync] Lần thử {attempt}/{MAX_FETCH_ATTEMPTS} ra dữ liệu bất thường ít ({failure_reason}) — thử lại sau {RETRY_DELAY_SECONDS}s"
            )
            time.sleep(RETRY_DELAY_SECONDS)

    if failure_reason:
        raise ValueError(
            f"Dữ liệu tải về bất thường ít hơn dự kiến sau {MAX_FETCH_ATTEMPTS} lần thử ({failure_reason}) "
            "— huỷ đồng bộ để tránh xoá nhầm dữ liệu thật đang có trong DB."
        )

    db.query(MaintenanceRecord).delete()
    db.query(Vehicle).delete()
    db.query(VehicleMaintenanceStatus).delete()

    if records:
        db.bulk_insert_mappings(MaintenanceRecord, records)
    if vehicles:
        db.bulk_insert_mappings(Vehicle, vehicles)
    if statuses:
        db.bulk_insert_mappings(VehicleMaintenanceStatus, statuses)
    if usage is not None:
        db.query(VehicleUsage).delete()
        if usage:
            db.bulk_insert_mappings(VehicleUsage, usage)
    db.commit()

    result = {
        "records": len(records),
        "vehicles": len(vehicles),
        "statuses": len(statuses),
        "usage": len(usage) if usage is not None else None,
        "synced_at": now_hanoi().isoformat(),
    }
    LAST_SYNC_STATUS.update(result)
    LAST_SYNC_STATUS["error"] = None
    return result


def record_sync_error(message: str) -> None:
    LAST_SYNC_STATUS["error"] = message
