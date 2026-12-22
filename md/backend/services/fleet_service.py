import json
import calendar
from datetime import date, datetime, timedelta

from core.timezone import HANOI_TZ, now_hanoi
from models.app_settings import AppSettings
from models.maintenance_record import MaintenanceRecord
from models.monthly_snapshot import MonthlyFleetSnapshot
from models.vehicle import Vehicle
from models.vehicle_maintenance_status import VehicleMaintenanceStatus
from models.vehicle_usage import VehicleUsage
from models.weekly_snapshot import WeeklyFleetSnapshot
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

DOC_EXPIRY_FIELDS = [
    ("inspection_expiry", "Hạn đăng kiểm"),
    ("road_fee_expiry", "Hạn phí đường bộ"),
    ("registration_expiry", "Hạn giấy thế chấp"),
    ("civil_insurance_expiry", "Hạn BH dân sự"),
    ("physical_insurance_expiry", "Hạn BH vật chất"),
    ("decal_expiry", "Hạn phù hiệu"),
]

# Ngưỡng xe nằm bãi — khớp đúng công thức cột "Trạng thái" trong sheet "Hiệu suất sử dụng xe":
# 1-5 ngày bình thường, 6-15 ngày "Yêu cầu hoạt động", trên 15 ngày "Bắt buộc hoạt động".
IDLE_WARN_AFTER_DAYS = 5
IDLE_CRITICAL_AFTER_DAYS = 15
IDLE_COUNTED_STATUSES = (
    "Hoạt động",
    "Chưa HĐ",
)  # sheet chỉ tính ngày nằm cho 2 tình trạng này


def _fmt_number(value: float) -> str:
    """Định dạng số theo quy chuẩn hiển thị #.### (dấu chấm ngăn hàng nghìn)."""
    return f"{round(value):,}".replace(",", ".")


ROADSIDE_KEYWORDS = ["cứu hộ", "cứu pan", "dọc đường", "lưu động", "kéo xe"]


def get_settings(db: Session) -> AppSettings:
    settings = db.query(AppSettings).filter(AppSettings.id == 1).first()
    if not settings:
        settings = AppSettings(id=1)
        db.add(settings)
        db.commit()
        db.refresh(settings)
    return settings


def update_settings(db: Session, data: dict) -> AppSettings:
    settings = get_settings(db)
    for key, value in data.items():
        setattr(settings, key, value)
    db.commit()
    db.refresh(settings)
    return settings


def _days_remaining(raw_value: str | None) -> int | None:
    """Số ngày còn lại tới hạn. Giá trị chữ (vd "hết hạn") coi như đã quá hạn."""
    if not raw_value:
        return None
    text = raw_value.strip()
    expiry_date = None
    # Dữ liệu thật lưu theo str(datetime) từ Excel ("%Y-%m-%d %H:%M:%S"); giữ thêm
    # vài dạng khác để không vỡ nếu nguồn dữ liệu đổi format sau này.
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d", "%d/%m/%Y %H:%M:%S", "%d/%m/%Y"):
        try:
            expiry_date = datetime.strptime(text, fmt)
            break
        except ValueError:
            continue
    if expiry_date is None:
        return -1
    return (expiry_date.date() - now_hanoi().date()).days


def get_fleet_stats(db: Session) -> dict:
    settings = get_settings(db)
    total_vehicles = db.query(func.count(Vehicle.id)).scalar() or 0
    active_vehicles = (
        db.query(func.count(Vehicle.id)).filter(Vehicle.status == "Hoạt động").scalar()
        or 0
    )
    total_records = db.query(func.count(MaintenanceRecord.id)).scalar() or 0
    total_cost = (
        db.query(func.coalesce(func.sum(MaintenanceRecord.cost), 0)).scalar() or 0
    )

    compliance_rows = (
        db.query(MaintenanceRecord.compliance_check, func.count(MaintenanceRecord.id))
        .group_by(MaintenanceRecord.compliance_check)
        .all()
    )
    correct_count = next(
        (c for label, c in compliance_rows if label == "Đúng định mức"), 0
    )
    checked_total = sum(c for label, c in compliance_rows if label)
    compliance_rate = (
        round(correct_count / checked_total * 100, 1) if checked_total else 0.0
    )

    due_for_maintenance = (
        db.query(func.count(VehicleMaintenanceStatus.id))
        .filter(
            (VehicleMaintenanceStatus.alert_status == "Đến kỳ BD")
            | (VehicleMaintenanceStatus.remaining_odo <= settings.due_threshold_km)
        )
        .scalar()
        or 0
    )

    def _breakdown(column):
        rows = (
            db.query(
                column,
                func.count(MaintenanceRecord.id),
                func.coalesce(func.sum(MaintenanceRecord.cost), 0),
            )
            .filter(column.isnot(None))
            .group_by(column)
            .order_by(func.sum(MaintenanceRecord.cost).desc())
            .all()
        )
        return [
            {"label": label, "count": count, "total_cost": cost}
            for label, count, cost in rows
        ]

    cost_by_area = _breakdown(MaintenanceRecord.area)
    cost_by_garage = _breakdown(MaintenanceRecord.garage)
    records_by_week = sorted(
        _breakdown(MaintenanceRecord.week), key=lambda r: r["label"]
    )
    compliance_breakdown = [
        {"label": label or "Chưa kiểm tra", "count": count, "total_cost": 0}
        for label, count in compliance_rows
    ]

    expiring_documents = _count_expiring_documents(
        db, settings.expiry_alert_window_days
    )

    return {
        "total_vehicles": total_vehicles,
        "active_vehicles": active_vehicles,
        "total_records": total_records,
        "total_cost": total_cost,
        "compliance_rate": compliance_rate,
        "due_for_maintenance": due_for_maintenance,
        "expiring_documents": expiring_documents,
        "cost_by_area": cost_by_area,
        "cost_by_garage": cost_by_garage,
        "records_by_week": records_by_week,
        "compliance_breakdown": compliance_breakdown,
    }


def _count_expiring_documents(db: Session, window_days: int) -> int:
    vehicles = db.query(Vehicle).all()
    count = 0
    for vehicle in vehicles:
        for field_name, _ in DOC_EXPIRY_FIELDS:
            days = _days_remaining(getattr(vehicle, field_name))
            if days is not None and days <= window_days:
                count += 1
                break
    return count


def get_maintenance_records(
    db: Session,
    page: int,
    page_size: int,
    plate_number: str | None = None,
    area: str | None = None,
    week: str | None = None,
) -> dict:
    query = db.query(MaintenanceRecord)
    if plate_number:
        query = query.filter(MaintenanceRecord.plate_number.ilike(f"%{plate_number}%"))
    if area:
        query = query.filter(MaintenanceRecord.area == area)
    if week:
        query = query.filter(MaintenanceRecord.week == week)

    total = query.count()
    items = (
        query.order_by(MaintenanceRecord.entry_date.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
        .all()
    )
    return {"items": items, "total": total, "page": page, "page_size": page_size}


def get_vehicles(
    db: Session,
    status: str | None = None,
    brand: str | None = None,
    search: str | None = None,
) -> list[Vehicle]:
    query = db.query(Vehicle)
    if status:
        query = query.filter(Vehicle.status == status)
    if brand:
        query = query.filter(Vehicle.brand == brand)
    if search:
        query = query.filter(Vehicle.plate_number.ilike(f"%{search}%"))
    return query.order_by(Vehicle.plate_number).all()


def _doc_status(days: int | None, window_days: int) -> str:
    if days is None:
        return "ok"
    if days < 0:
        return "expired"
    if days <= window_days:
        return "soon"
    return "ok"


def get_all_documents(db: Session, doc_type: str | None = None) -> list[dict]:
    settings = get_settings(db)
    vehicles = db.query(Vehicle).all()
    rows = []
    for vehicle in vehicles:
        for field_name, label in DOC_EXPIRY_FIELDS:
            if doc_type and doc_type != label:
                continue
            raw_value = getattr(vehicle, field_name)
            if not raw_value:
                continue
            days = _days_remaining(raw_value)
            rows.append(
                {
                    "plate_number": vehicle.plate_number,
                    "manager_unit": vehicle.manager_unit,
                    "brand": vehicle.brand,
                    "doc_type": label,
                    "expiry_raw": raw_value,
                    "days_remaining": days,
                    "doc_status": _doc_status(days, settings.expiry_alert_window_days),
                }
            )
    rows.sort(key=lambda r: (r["days_remaining"] is None, r["days_remaining"]))
    return rows


def _schedule_status(
    remaining_odo: int | None, alert_status: str | None, due_km: int, upcoming_km: int
) -> str:
    if remaining_odo is not None and remaining_odo < 0:
        return "overdue"
    if alert_status == "Đến kỳ BD" or (
        remaining_odo is not None and remaining_odo <= due_km
    ):
        return "due"
    if remaining_odo is not None and remaining_odo <= upcoming_km:
        return "upcoming"
    return "ok"


def get_maintenance_schedule(db: Session) -> list[dict]:
    settings = get_settings(db)
    rows = db.query(VehicleMaintenanceStatus).all()
    result = [
        {
            "plate_number": r.plate_number,
            "status": r.status,
            "brand": r.brand,
            "manager_unit": r.manager_unit,
            "current_odo": r.current_odo,
            "next_maintenance_odo": r.next_maintenance_odo,
            "remaining_odo": r.remaining_odo,
            "alert_status": r.alert_status,
            "schedule_status": _schedule_status(
                r.remaining_odo,
                r.alert_status,
                settings.due_threshold_km,
                settings.upcoming_threshold_km,
            ),
            "note": r.note,
        }
        for r in rows
    ]
    result.sort(key=lambda r: (r["remaining_odo"] is None, r["remaining_odo"]))
    return result


def get_vehicle_lookup(db: Session, plate_number: str) -> dict | None:
    settings = get_settings(db)
    vehicle = db.query(Vehicle).filter(Vehicle.plate_number == plate_number).first()
    if not vehicle and len(plate_number) >= 4:
        # Cho phép tra cứu bằng vài số cuối của biển số, không chỉ khớp tuyệt đối.
        matches = (
            db.query(Vehicle)
            .filter(Vehicle.plate_number.ilike(f"%{plate_number}"))
            .all()
        )
        if len(matches) == 1:
            vehicle = matches[0]
        elif len(matches) > 1:
            plates = ", ".join(m.plate_number for m in matches[:8])
            raise ValueError(
                f"Có {len(matches)} biển số khớp với '{plate_number}': {plates} — vui lòng nhập đầy đủ hơn hoặc chọn từ gợi ý"
            )
    if not vehicle:
        return None

    documents = []
    for field_name, label in DOC_EXPIRY_FIELDS:
        raw_value = getattr(vehicle, field_name)
        if not raw_value:
            continue
        days = _days_remaining(raw_value)
        documents.append(
            {
                "plate_number": vehicle.plate_number,
                "manager_unit": vehicle.manager_unit,
                "brand": vehicle.brand,
                "doc_type": label,
                "expiry_raw": raw_value,
                "days_remaining": days,
                "doc_status": _doc_status(days, settings.expiry_alert_window_days),
            }
        )

    status_row = (
        db.query(VehicleMaintenanceStatus)
        .filter(VehicleMaintenanceStatus.plate_number == plate_number)
        .first()
    )
    maintenance_status = None
    if status_row:
        maintenance_status = {
            "plate_number": status_row.plate_number,
            "status": status_row.status,
            "brand": status_row.brand,
            "manager_unit": status_row.manager_unit,
            "current_odo": status_row.current_odo,
            "next_maintenance_odo": status_row.next_maintenance_odo,
            "remaining_odo": status_row.remaining_odo,
            "alert_status": status_row.alert_status,
            "schedule_status": _schedule_status(
                status_row.remaining_odo,
                status_row.alert_status,
                settings.due_threshold_km,
                settings.upcoming_threshold_km,
            ),
            "note": status_row.note,
        }

    # Toàn bộ lịch sử BD/SC của xe (không giới hạn) — hồ sơ chi tiết cần đủ để theo dõi các kỳ BD.
    recent_records = (
        db.query(MaintenanceRecord)
        .filter(MaintenanceRecord.plate_number == plate_number)
        .order_by(MaintenanceRecord.entry_date.desc())
        .all()
    )

    return {
        "vehicle": vehicle,
        "documents": documents,
        "maintenance_status": maintenance_status,
        "recent_records": recent_records,
    }


def get_fleet_alerts(db: Session, limit: int = 20) -> dict:
    settings = get_settings(db)
    maintenance_due = (
        db.query(VehicleMaintenanceStatus)
        .filter(VehicleMaintenanceStatus.remaining_odo.isnot(None))
        .order_by(VehicleMaintenanceStatus.remaining_odo.asc())
        .limit(limit)
        .all()
    )

    document_expiring = []
    vehicles = db.query(Vehicle).all()
    for vehicle in vehicles:
        for field_name, label in DOC_EXPIRY_FIELDS:
            raw_value = getattr(vehicle, field_name)
            days = _days_remaining(raw_value)
            if days is not None and days <= settings.expiry_alert_window_days:
                document_expiring.append(
                    {
                        "plate_number": vehicle.plate_number,
                        "manager_unit": vehicle.manager_unit,
                        "doc_type": label,
                        "expiry_raw": raw_value,
                        "days_remaining": days,
                    }
                )
    document_expiring.sort(
        key=lambda d: (d["days_remaining"] is None, d["days_remaining"])
    )

    return {
        "maintenance_due": maintenance_due,
        "document_expiring": document_expiring[:limit],
    }


# ── Điểm sức khỏe xe ──
# Công thức minh bạch dựa hoàn toàn trên dữ liệu thật (không phải AI):
#   40% Tuân thủ bảo dưỡng (% "Đúng định mức" trong các lượt BTBD của xe)
#   25% Tần suất sửa chữa (ít lượt "Sửa chữa" hơn trung bình đội xe -> điểm cao hơn)
#   20% Tình trạng BD hiện tại (không quá hạn ODO bảo dưỡng)
#   15% Hồ sơ giấy tờ (không có giấy tờ hết hạn/sắp hết hạn)
def get_health_scores(db: Session) -> list[dict]:
    settings = get_settings(db)
    vehicles = db.query(Vehicle).all()
    schedules = {s.plate_number: s for s in db.query(VehicleMaintenanceStatus).all()}
    records = db.query(MaintenanceRecord).all()

    by_plate: dict[str, list[MaintenanceRecord]] = {}
    for r in records:
        by_plate.setdefault(r.plate_number, []).append(r)
    repair_counts = [
        sum(1 for r in recs if r.work_type and "Sửa chữa" in r.work_type)
        for recs in by_plate.values()
    ]
    avg_repairs = (sum(repair_counts) / len(repair_counts)) if repair_counts else 0

    results = []
    for vehicle in vehicles:
        recs = by_plate.get(vehicle.plate_number, [])
        checked = [r for r in recs if r.compliance_check]
        compliance_score = (
            100
            * sum(1 for r in checked if r.compliance_check == "Đúng định mức")
            / len(checked)
            if checked
            else 80.0
        )

        repair_count = sum(1 for r in recs if r.work_type and "Sửa chữa" in r.work_type)
        freq_score = (
            100.0
            if avg_repairs == 0
            else max(0.0, min(100.0, 100 - (repair_count - avg_repairs) * 15))
        )

        schedule = schedules.get(vehicle.plate_number)
        if (
            schedule
            and schedule.remaining_odo is not None
            and schedule.remaining_odo < 0
        ):
            bd_score = max(0.0, 100 + schedule.remaining_odo / 100)
        else:
            bd_score = 100.0

        doc_issue = False
        for field_name, _ in DOC_EXPIRY_FIELDS:
            days = _days_remaining(getattr(vehicle, field_name))
            if days is not None and days <= settings.expiry_alert_window_days:
                doc_issue = True
                break
        doc_score = 40.0 if doc_issue else 100.0

        score = round(
            compliance_score * 0.40
            + freq_score * 0.25
            + bd_score * 0.20
            + doc_score * 0.15
        )
        score = max(0, min(100, score))
        results.append(
            {
                "plate_number": vehicle.plate_number,
                "brand": vehicle.brand,
                "manager_unit": vehicle.manager_unit,
                "status": vehicle.status,
                "score": score,
                "compliance_score": round(compliance_score),
                "freq_score": round(freq_score),
                "bd_score": round(bd_score),
                "doc_score": round(doc_score),
                "repair_count": repair_count,
                "total_cost": sum(r.cost or 0 for r in recs),
            }
        )
    results.sort(key=lambda r: r["score"])
    return results


# ── Cảnh báo tổng hợp (rule-based, KHÔNG phải AI/machine learning) ──
def get_smart_alerts(db: Session) -> list[dict]:
    records = db.query(MaintenanceRecord).all()
    by_plate: dict[str, list[MaintenanceRecord]] = {}
    for r in records:
        by_plate.setdefault(r.plate_number, []).append(r)

    costs = [r.cost for r in records if r.cost]
    avg_cost = sum(costs) / len(costs) if costs else 0

    alerts = []
    for plate, recs in by_plate.items():
        total_cost = sum(r.cost or 0 for r in recs)
        repair_count = sum(1 for r in recs if r.work_type and "Sửa chữa" in r.work_type)
        if len(recs) >= 5 and avg_cost and total_cost / len(recs) > avg_cost * 1.8:
            alerts.append(
                {
                    "plate_number": plate,
                    "severity": "critical",
                    "title": "Chi phí BTBD cao bất thường",
                    "body": f"Chi phí trung bình mỗi lượt ({_fmt_number(total_cost / len(recs))} đ) cao hơn 1,8 lần trung bình đội xe.",
                }
            )
        if repair_count >= 6:
            alerts.append(
                {
                    "plate_number": plate,
                    "severity": "warning",
                    "title": "Sửa chữa lặp lại nhiều lần",
                    "body": f"Xe đã có {repair_count} lượt sửa chữa trong dữ liệu hiện có.",
                }
            )

    schedules = db.query(VehicleMaintenanceStatus).all()
    for s in schedules:
        if s.remaining_odo is not None and s.remaining_odo < -1000:
            alerts.append(
                {
                    "plate_number": s.plate_number,
                    "severity": "critical",
                    "title": "Quá hạn bảo dưỡng nhiều",
                    "body": f"Đã vượt mốc bảo dưỡng {_fmt_number(abs(s.remaining_odo))} km, cần đưa vào xưởng ngay.",
                }
            )

    vehicles = db.query(Vehicle).all()
    for vehicle in vehicles:
        expired_docs = [
            label
            for field_name, label in DOC_EXPIRY_FIELDS
            if (d := _days_remaining(getattr(vehicle, field_name))) is not None
            and d < 0
        ]
        if len(expired_docs) >= 2:
            alerts.append(
                {
                    "plate_number": vehicle.plate_number,
                    "severity": "warning",
                    "title": "Nhiều giấy tờ đã hết hạn",
                    "body": f"Hết hạn: {', '.join(expired_docs)}.",
                }
            )

    severity_order = {"critical": 0, "warning": 1}
    alerts.sort(key=lambda a: severity_order.get(a["severity"], 2))
    return alerts


# ── Sự cố dọc đường: phát hiện bằng từ khóa trong ghi chú/chi tiết thật, không suy diễn ──
def get_roadside_incidents(db: Session) -> list[MaintenanceRecord]:
    records = db.query(MaintenanceRecord).all()
    matched = []
    for r in records:
        haystack = f"{r.note or ''} {r.detail or ''}".lower()
        if any(keyword in haystack for keyword in ROADSIDE_KEYWORDS):
            matched.append(r)
    matched.sort(key=lambda r: r.entry_date or datetime.min, reverse=True)
    return matched


def get_reports(
    db: Session,
    period: str = "week",
    start_date: date | None = None,
    end_date: date | None = None,
) -> dict:
    if period not in {"week", "month", "range"}:
        raise ValueError("Kỳ báo cáo không hợp lệ")
    if period == "range" and (not start_date or not end_date or start_date > end_date):
        raise ValueError("Khoảng ngày báo cáo không hợp lệ")
    return _build_report_data(
        db.query(MaintenanceRecord).all(), period, start_date, end_date
    )


def _iso_week_label(day: date) -> str:
    iso_year, iso_week, _ = day.isocalendar()
    return f"{iso_year}-W{iso_week:02d}"


def _snapshot_fleet_breakdown(vehicles: list[Vehicle], field: str) -> list[dict]:
    counts = {}
    for vehicle in vehicles:
        label = str(getattr(vehicle, field) or "").strip() or "Chưa phân loại"
        counts[label] = counts.get(label, 0) + 1
    total = len(vehicles)
    return [
        {
            "label": label,
            "count": count,
            "percent": (count / total) * 100 if total else 0,
        }
        for label, count in sorted(
            counts.items(), key=lambda item: (-item[1], item[0].casefold())
        )
    ]


def ensure_weekly_fleet_snapshot(db: Session, allow_backfill: bool = False) -> dict:
    """Chốt snapshot khi tuần vừa kết thúc; đã chốt thì không ghi đè."""
    now = now_hanoi()
    if now.weekday() != 6 and not allow_backfill:
        return {**get_weekly_fleet_snapshots(db), "target_week": None, "created_week": None}
    if now.weekday() == 6:
        week_end = now.date()
    else:
        week_end = now.date() - timedelta(days=now.weekday() + 1)
    week_label = _iso_week_label(week_end)
    existing = db.query(WeeklyFleetSnapshot).filter(
        WeeklyFleetSnapshot.week_label == week_label
    ).first()
    if existing:
        return {
            **get_weekly_fleet_snapshots(db),
            "target_week": week_label,
            "created_week": None,
        }

    vehicles = {
        vehicle.plate_number: vehicle
        for vehicle in db.query(Vehicle).all()
        if vehicle.plate_number
    }.values()
    vehicles = list(vehicles)
    status_counts = {}
    inactive_vehicles = []
    for vehicle in vehicles:
        status = (vehicle.status or "Không rõ").strip()
        status_counts[status] = status_counts.get(status, 0) + 1
        if status != "Hoạt động":
            inactive_vehicles.append(
                {
                    "plate_number": vehicle.plate_number,
                    "status": status,
                    "brand": vehicle.brand,
                    "vehicle_model": vehicle.vehicle_model,
                    "load_capacity": vehicle.load_capacity,
                    "manager_unit": vehicle.manager_unit,
                }
            )

    snapshot = WeeklyFleetSnapshot(
        week_label=week_label,
        frozen_at=now.replace(tzinfo=None),
        fleet_size=len(vehicles),
        status_counts=json.dumps(status_counts, ensure_ascii=False),
        inactive_plates=json.dumps(
            sorted(vehicle["plate_number"] for vehicle in inactive_vehicles),
            ensure_ascii=False,
        ),
        inactive_vehicles=json.dumps(
            sorted(inactive_vehicles, key=lambda vehicle: vehicle["plate_number"]),
            ensure_ascii=False,
        ),
        fleet_breakdown=json.dumps(
            {
                field: _snapshot_fleet_breakdown(vehicles, field)
                for field in ("brand", "manager_unit", "fleet_team")
            },
            ensure_ascii=False,
        ),
    )
    db.add(snapshot)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        existing = db.query(WeeklyFleetSnapshot).filter(
            WeeklyFleetSnapshot.week_label == week_label
        ).first()
        if not existing:
            raise
        return {
            **get_weekly_fleet_snapshots(db),
            "target_week": week_label,
            "created_week": None,
        }
    db.refresh(snapshot)
    return {
        **get_weekly_fleet_snapshots(db),
        "target_week": week_label,
        "created_week": week_label,
    }


def get_weekly_fleet_snapshots(db: Session) -> dict:
    rows = db.query(WeeklyFleetSnapshot).order_by(
        WeeklyFleetSnapshot.week_label.desc()
    ).all()
    snapshots = []
    for row in rows:
        snapshots.append({
            "week_label": row.week_label,
            "frozen_at": row.frozen_at.replace(tzinfo=HANOI_TZ).isoformat(),
            "fleet_size": row.fleet_size,
            "status_counts": json.loads(row.status_counts or "{}"),
            "inactive_plates": json.loads(row.inactive_plates or "[]"),
            "inactive_vehicles": json.loads(
                getattr(row, "inactive_vehicles", None) or "[]"
            ),
            "fleet_breakdown": json.loads(
                getattr(row, "fleet_breakdown", None) or "{}"
            ),
        })
    return {"snapshots": snapshots}


def ensure_monthly_fleet_snapshot(db: Session, allow_backfill: bool = False) -> dict:
    """Chốt snapshot vào ngày cuối tháng; chốt bù không ghi đè kỳ đã có."""
    now = now_hanoi()
    last_day = calendar.monthrange(now.year, now.month)[1]
    if now.day != last_day and not allow_backfill:
        return {**get_monthly_fleet_snapshots(db), "target_month": None, "created_month": None}

    if now.day == last_day:
        target_date = now.date()
    else:
        first_this_month = now.date().replace(day=1)
        target_date = first_this_month - timedelta(days=1)
    month_label = target_date.strftime("%Y-%m")

    existing = db.query(MonthlyFleetSnapshot).filter(
        MonthlyFleetSnapshot.month_label == month_label
    ).first()
    if existing:
        return {
            **get_monthly_fleet_snapshots(db),
            "target_month": month_label,
            "created_month": None,
        }

    vehicles = [
        vehicle
        for vehicle in db.query(Vehicle).all()
        if vehicle.plate_number
    ]
    status_counts = {}
    inactive_vehicles = []
    for vehicle in vehicles:
        status = (vehicle.status or "Không rõ").strip()
        status_counts[status] = status_counts.get(status, 0) + 1
        if status != "Hoạt động":
            inactive_vehicles.append(
                {
                    "plate_number": vehicle.plate_number,
                    "status": status,
                    "brand": vehicle.brand,
                    "vehicle_model": vehicle.vehicle_model,
                    "load_capacity": vehicle.load_capacity,
                    "manager_unit": vehicle.manager_unit,
                }
            )

    snapshot = MonthlyFleetSnapshot(
        month_label=month_label,
        frozen_at=now.replace(tzinfo=None),
        fleet_size=len(vehicles),
        status_counts=json.dumps(status_counts, ensure_ascii=False),
        inactive_plates=json.dumps(
            sorted(vehicle["plate_number"] for vehicle in inactive_vehicles),
            ensure_ascii=False,
        ),
        inactive_vehicles=json.dumps(
            sorted(inactive_vehicles, key=lambda vehicle: vehicle["plate_number"]),
            ensure_ascii=False,
        ),
        fleet_breakdown=json.dumps(
            {
                field: _snapshot_fleet_breakdown(vehicles, field)
                for field in ("brand", "manager_unit", "fleet_team")
            },
            ensure_ascii=False,
        ),
    )
    db.add(snapshot)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        existing = db.query(MonthlyFleetSnapshot).filter(
            MonthlyFleetSnapshot.month_label == month_label
        ).first()
        if not existing:
            raise
        return {
            **get_monthly_fleet_snapshots(db),
            "target_month": month_label,
            "created_month": None,
        }
    db.refresh(snapshot)
    return {
        **get_monthly_fleet_snapshots(db),
        "target_month": month_label,
        "created_month": month_label,
    }


def get_monthly_fleet_snapshots(db: Session) -> dict:
    rows = db.query(MonthlyFleetSnapshot).order_by(
        MonthlyFleetSnapshot.month_label.desc()
    ).all()
    snapshots = []
    for row in rows:
        snapshots.append(
            {
                "month_label": row.month_label,
                "frozen_at": row.frozen_at.replace(tzinfo=HANOI_TZ).isoformat(),
                "fleet_size": row.fleet_size,
                "status_counts": json.loads(row.status_counts or "{}"),
                "inactive_plates": json.loads(row.inactive_plates or "[]"),
                "inactive_vehicles": json.loads(
                    getattr(row, "inactive_vehicles", None) or "[]"
                ),
                "fleet_breakdown": json.loads(
                    getattr(row, "fleet_breakdown", None) or "{}"
                ),
            }
        )
    return {"snapshots": snapshots}


REPORT_SPECIAL_CATEGORIES = {
    "roadside": "Sự cố sửa chữa dọc đường",
    "leak_repair": "Kiểm tra - Sửa chữa chống dột",
}


def _report_period_key(record: MaintenanceRecord, period: str) -> str | None:
    if not record.exit_date:
        return None
    if period == "week":
        iso_year, iso_week, _ = record.exit_date.isocalendar()
        return f"{iso_year}-W{iso_week:02d}"
    if period == "month":
        return record.exit_date.strftime("%Y-%m")
    return record.exit_date.strftime("%Y-%m-%d")


def _report_categories(record: MaintenanceRecord) -> list[str]:
    note = (record.note or "").lower()
    if "hư hỏng dọc đường" in note:
        return [REPORT_SPECIAL_CATEGORIES["roadside"]]
    if "chống dột" in note:
        return [REPORT_SPECIAL_CATEGORIES["leak_repair"]]

    work_type = (record.work_type or "").lower()
    categories = [
        label
        for needles, label in (
            (("bảo dưỡng",), "Bảo dưỡng"),
            (("sửa chữa",), "Sửa chữa"),
            (("ắc quy", "acquy"), "Acquy"),
            (("thay lốp",), "Thay lốp"),
        )
        if any(needle in work_type for needle in needles)
    ]
    return categories or ["Khác"]


def _report_record_data(record: MaintenanceRecord) -> dict:
    return {
        "id": record.id,
        "plate_number": record.plate_number,
        "vehicle_info": record.vehicle_info,
        "manufacture_year": record.manufacture_year,
        "odo": record.odo,
        "odo_target": record.odo_target,
        "odo_overdue": record.odo_overdue,
        "compliance_check": record.compliance_check,
        "entry_date": record.entry_date,
        "exit_date": record.exit_date,
        "work_type": record.work_type,
        "detail": record.detail,
        "note": record.note,
        "garage": record.garage,
        "managing_department": record.managing_department,
        "cost": record.cost,
    }


def _build_report_data(
    records: list[MaintenanceRecord],
    period: str,
    start_date: date | None = None,
    end_date: date | None = None,
) -> dict:
    if period == "range" and (
        start_date is None or end_date is None or start_date > end_date
    ):
        raise ValueError("Khoảng ngày báo cáo không hợp lệ")
    grouped_period = "day" if period == "range" else period
    groups: dict[str, dict] = {}
    for record in records:
        if period == "range":
            exit_day = record.exit_date.date() if record.exit_date else None
            if not exit_day or exit_day < start_date or exit_day > end_date:
                continue
        label = _report_period_key(record, grouped_period)
        if not label:
            continue

        group = groups.setdefault(
            label,
            {
                "count": 0,
                "total_cost": 0,
                "category_totals": {},
                "vehicle_plates": set(),
                "department_costs": {},
                "garage_costs": {},
                "garage_counts": {},
                "category_records": {},
                "maintenance_records": [],
                "roadside_records": [],
                "leak_records": [],
            },
        )
        group["count"] += 1
        categories = _report_categories(record)
        report_cost = record.cost or 0
        group["total_cost"] += report_cost
        if record.plate_number:
            group["vehicle_plates"].add(record.plate_number)
        department = (record.managing_department or "").strip() or "Chưa phân loại"
        group["department_costs"][department] = (
            group["department_costs"].get(department, 0) + report_cost
        )
        garage = (record.garage or "").strip() or "Chưa phân loại"
        group["garage_costs"][garage] = (
            group["garage_costs"].get(garage, 0) + report_cost
        )
        group["garage_counts"][garage] = group["garage_counts"].get(garage, 0) + 1
        shares = [report_cost // len(categories)] * len(categories)
        for index in range(report_cost - sum(shares)):
            shares[index] += 1
        record_data = _report_record_data(record)
        for category, share in zip(categories, shares):
            total = group["category_totals"].setdefault(
                category, {"count": 0, "total_cost": 0}
            )
            total["count"] += 1
            total["total_cost"] += share
            group["category_records"].setdefault(category, []).append(
                {**record_data, "category_cost": share}
            )

        if "Bảo dưỡng" in categories:
            group["maintenance_records"].append(_report_record_data(record))
        if categories == [REPORT_SPECIAL_CATEGORIES["roadside"]]:
            group["roadside_records"].append(_report_record_data(record))
        elif categories == [REPORT_SPECIAL_CATEGORIES["leak_repair"]]:
            group["leak_records"].append(_report_record_data(record))

    labels = sorted(groups)
    rows = []
    details = {}
    for label in labels:
        group = groups[label]
        category_totals = group["category_totals"]
        rows.append(
            {
                "label": label,
                "count": group["count"],
                "total_cost": group["total_cost"],
                "vehicle_count": len(group["vehicle_plates"]),
                "category_costs": {
                    name: values["total_cost"]
                    for name, values in category_totals.items()
                },
                "category_counts": {
                    name: values["count"] for name, values in category_totals.items()
                },
                "department_costs": group["department_costs"],
                "garage_costs": group["garage_costs"],
                "garage_counts": group["garage_counts"],
                "maintenance_count": category_totals.get("Bảo dưỡng", {}).get(
                    "count", 0
                ),
                "repair_count": category_totals.get("Sửa chữa", {}).get("count", 0),
                "battery_count": category_totals.get("Acquy", {}).get("count", 0),
                "tire_count": category_totals.get("Thay lốp", {}).get("count", 0),
                "other_count": category_totals.get("Khác", {}).get("count", 0),
                "roadside_count": category_totals.get(
                    REPORT_SPECIAL_CATEGORIES["roadside"], {}
                ).get("count", 0),
                "leak_repair_count": category_totals.get(
                    REPORT_SPECIAL_CATEGORIES["leak_repair"], {}
                ).get("count", 0),
            }
        )
        for name in ("maintenance_records", "roadside_records", "leak_records"):
            group[name].sort(
                key=lambda item: item["exit_date"]
                or item["entry_date"]
                or datetime.min,
                reverse=True,
            )
        for records_for_category in group["category_records"].values():
            records_for_category.sort(
                key=lambda item: item["exit_date"]
                or item["entry_date"]
                or datetime.min,
                reverse=True,
            )
        details[label] = {
            "categories": [
                {"label": name, **values} for name, values in category_totals.items()
            ],
            "category_records": group["category_records"],
            "roadside_records": group["roadside_records"],
            "leak_records": group["leak_records"],
            "maintenance_records": group["maintenance_records"],
        }

    report = {"period": period, "periods": labels, "rows": rows, "details": details}
    if period == "range":
        report["start_date"] = start_date.isoformat()
        report["end_date"] = end_date.isoformat()
    return report


def create_maintenance_record(db: Session, data: dict) -> MaintenanceRecord:
    record = MaintenanceRecord(**data)
    db.add(record)
    db.commit()
    db.refresh(record)
    return record


def _month_key(dt) -> str | None:
    return dt.strftime("%Y-%m") if dt else None


OVERVIEW_CATEGORIES = ["Bảo dưỡng", "Sửa chữa", "Thay lốp"]
CATEGORY_COLORS = {
    "Bảo dưỡng": "#3b82f6",
    "Sửa chữa": "#e5484d",
    "Thay lốp": "#f59e0b",
    "Khác": "#8a5cf6",
}


def get_overview_extra(db: Session) -> dict:
    now = now_hanoi().replace(tzinfo=None)
    week_start = now - timedelta(days=7)
    month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    year_start = now.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0)

    records = db.query(MaintenanceRecord).all()

    cost_this_week = sum(
        r.cost or 0 for r in records if r.entry_date and r.entry_date >= week_start
    )
    cost_this_month = sum(
        r.cost or 0 for r in records if r.entry_date and r.entry_date >= month_start
    )
    cost_this_year = sum(
        r.cost or 0 for r in records if r.entry_date and r.entry_date >= year_start
    )

    monthly_stack: dict[str, dict] = {}
    monthly_odo: dict[str, int] = {}
    for r in records:
        month = _month_key(r.entry_date)
        if not month:
            continue
        bucket = monthly_stack.setdefault(
            month, {c: 0 for c in OVERVIEW_CATEGORIES + ["Khác"]}
        )
        types = [t.strip() for t in (r.work_type or "").split(",") if t.strip()]
        matched = [c for c in OVERVIEW_CATEGORIES if c in types]
        cost_share = (r.cost or 0) / len(matched) if matched else (r.cost or 0)
        if matched:
            for cat in matched:
                bucket[cat] += cost_share
        else:
            bucket["Khác"] += cost_share
        monthly_odo[month] = monthly_odo.get(month, 0) + (r.odo or 0)

    months = sorted(monthly_stack.keys())
    monthly_category_stack = [
        {
            "label": m,
            "parts": [
                round(monthly_stack[m][c]) for c in OVERVIEW_CATEGORIES + ["Khác"]
            ],
        }
        for m in months
    ]
    monthly_odo_sum = [{"label": m, "value": monthly_odo[m]} for m in months]

    health_buckets = {
        "Khỏe mạnh (≥80)": 0,
        "Cần theo dõi (50-79)": 0,
        "Nguy cơ hỏng hóc (<50)": 0,
    }
    for row in get_health_scores(db):
        if row["score"] >= 80:
            health_buckets["Khỏe mạnh (≥80)"] += 1
        elif row["score"] >= 50:
            health_buckets["Cần theo dõi (50-79)"] += 1
        else:
            health_buckets["Nguy cơ hỏng hóc (<50)"] += 1

    return {
        "cost_this_week": cost_this_week,
        "cost_this_month": cost_this_month,
        "cost_this_year": cost_this_year,
        "monthly_category_stack": monthly_category_stack,
        "category_labels": OVERVIEW_CATEGORIES + ["Khác"],
        "category_colors": [CATEGORY_COLORS[c] for c in OVERVIEW_CATEGORIES + ["Khác"]],
        "monthly_odo_sum": monthly_odo_sum,
        "health_buckets": [{"label": k, "value": v} for k, v in health_buckets.items()],
    }


def get_maintenance_track(db: Session) -> dict:
    records = [
        r
        for r in db.query(MaintenanceRecord).all()
        if r.work_type and "Bảo dưỡng" in r.work_type
    ]
    schedules = db.query(VehicleMaintenanceStatus).all()

    compliance_rows = {}
    monthly = {}
    for r in records:
        label = r.compliance_check or "Chưa kiểm tra"
        compliance_rows[label] = compliance_rows.get(label, 0) + 1
        month = _month_key(r.entry_date)
        if not month:
            continue
        bucket = monthly.setdefault(
            month, {"count": 0, "cost": 0, "on_time": 0, "checked": 0}
        )
        bucket["count"] += 1
        bucket["cost"] += r.cost or 0
        if r.compliance_check:
            bucket["checked"] += 1
            if r.compliance_check == "Đúng định mức":
                bucket["on_time"] += 1

    months = sorted(monthly.keys())
    monthly_trend = [
        {
            "label": m,
            "on_time_rate": (
                round(monthly[m]["on_time"] / monthly[m]["checked"] * 100, 1)
                if monthly[m]["checked"]
                else 0
            ),
            "count": monthly[m]["count"],
        }
        for m in months
    ]
    monthly_cost = [{"label": m, "value": monthly[m]["cost"]} for m in months]
    monthly_count = [{"label": m, "value": monthly[m]["count"]} for m in months]

    def _deviation_by(key_fn):
        buckets = {}
        for s in schedules:
            if s.remaining_odo is None:
                continue
            key = key_fn(s) or "Không rõ"
            buckets.setdefault(key, []).append(s.remaining_odo)
        rows = [
            {"label": k, "value": round(sum(v) / len(v))} for k, v in buckets.items()
        ]
        rows.sort(key=lambda r: r["value"])
        return rows

    deviation_by_dept = _deviation_by(lambda s: s.manager_unit)
    deviation_by_brand = _deviation_by(lambda s: s.brand)

    with_odo = [s for s in schedules if s.remaining_odo is not None]
    top_late = sorted(with_odo, key=lambda s: s.remaining_odo)[:10]
    top_early = sorted(with_odo, key=lambda s: s.remaining_odo, reverse=True)[:10]

    def _row(s):
        return {
            "plate_number": s.plate_number,
            "manager_unit": s.manager_unit,
            "remaining_odo": s.remaining_odo,
            "schedule_status": _schedule_status(
                s.remaining_odo,
                s.alert_status,
                get_settings(db).due_threshold_km,
                get_settings(db).upcoming_threshold_km,
            ),
        }

    return {
        "compliance": [{"label": k, "value": v} for k, v in compliance_rows.items()],
        "monthly_trend": monthly_trend,
        "monthly_cost": monthly_cost,
        "monthly_count": monthly_count,
        "deviation_by_dept": deviation_by_dept,
        "deviation_by_brand": deviation_by_brand,
        "top_late": [_row(s) for s in top_late],
        "top_early": [_row(s) for s in top_early],
    }


def get_repair_track(db: Session) -> dict:
    records = [
        r
        for r in db.query(MaintenanceRecord).all()
        if r.work_type and "Sửa chữa" in r.work_type
    ]
    vehicles_by_plate = {v.plate_number: v for v in db.query(Vehicle).all()}

    by_dept: dict[str, int] = {}
    by_brand: dict[str, int] = {}
    by_plate: dict[str, dict] = {}
    by_category: dict[str, dict] = {}
    monthly_cost: dict[str, int] = {}
    monthly_plates: dict[str, set] = {}

    for r in records:
        cost = r.cost or 0
        dept_key = r.area or "Không rõ"
        by_dept[dept_key] = by_dept.get(dept_key, 0) + cost

        vehicle = vehicles_by_plate.get(r.plate_number)
        brand_key = (vehicle.brand if vehicle else None) or "Không rõ"
        by_brand[brand_key] = by_brand.get(brand_key, 0) + cost

        plate_bucket = by_plate.setdefault(r.plate_number, {"count": 0, "cost": 0})
        plate_bucket["count"] += 1
        plate_bucket["cost"] += cost

        for cat in (r.work_type or "Khác").split(","):
            cat = cat.strip() or "Khác"
            cat_bucket = by_category.setdefault(cat, {"count": 0, "cost": 0})
            cat_bucket["count"] += 1
            cat_bucket["cost"] += cost

        month = _month_key(r.entry_date)
        if month:
            monthly_cost[month] = monthly_cost.get(month, 0) + cost
            monthly_plates.setdefault(month, set()).add(r.plate_number)

    months = sorted(monthly_cost.keys())

    top_cost_list = sorted(
        by_plate.items(), key=lambda kv: kv[1]["cost"], reverse=True
    )[:20]
    top_freq_list = sorted(
        by_plate.items(), key=lambda kv: kv[1]["count"], reverse=True
    )[:20]

    return {
        "total_records": len(records),
        "total_cost": sum(r.cost or 0 for r in records),
        "distinct_vehicles": len(by_plate),
        "cost_by_dept": [
            {"label": k, "value": v}
            for k, v in sorted(by_dept.items(), key=lambda kv: kv[1], reverse=True)
        ],
        "cost_by_brand": [
            {"label": k, "value": v}
            for k, v in sorted(by_brand.items(), key=lambda kv: kv[1], reverse=True)
        ],
        "monthly_cost": [{"label": m, "value": monthly_cost[m]} for m in months],
        "monthly_count": [
            {"label": m, "value": len(monthly_plates[m])} for m in months
        ],
        "category_freq": [
            {"label": k, "count": v["count"], "cost": v["cost"]}
            for k, v in sorted(
                by_category.items(), key=lambda kv: kv[1]["cost"], reverse=True
            )
        ],
        "top_cost_list": [
            {"plate_number": p, "count": v["count"], "cost": v["cost"]}
            for p, v in top_cost_list
        ],
        "top_freq_list": [
            {"plate_number": p, "count": v["count"], "cost": v["cost"]}
            for p, v in top_freq_list
        ],
    }


def get_performance(db: Session) -> list[dict]:
    """
    Hiệu suất đội xe dựa trên dữ liệu thật duy nhất có sẵn cho việc này: thời gian
    xe nằm xưởng (total_hours) mỗi lượt BTBD. KHÔNG có dữ liệu tiêu hao nhiên liệu
    hay uptime% trong Sheet nguồn nên không hiển thị 2 chỉ số đó (không bịa số).
    Vài dòng có total_hours âm (lỗi giờ vào/ra trong dữ liệu gốc) bị loại khỏi tổng.
    """
    vehicles = {v.plate_number: v for v in db.query(Vehicle).all()}
    records = db.query(MaintenanceRecord).all()
    by_plate: dict[str, list[MaintenanceRecord]] = {}
    for r in records:
        by_plate.setdefault(r.plate_number, []).append(r)

    results = []
    for plate, recs in by_plate.items():
        valid_hours = [
            r.total_hours for r in recs if r.total_hours and r.total_hours > 0
        ]
        total_downtime = round(sum(valid_hours), 1) if valid_hours else 0.0
        vehicle = vehicles.get(plate)
        results.append(
            {
                "plate_number": plate,
                "brand": vehicle.brand if vehicle else None,
                "manager_unit": vehicle.manager_unit if vehicle else None,
                "visit_count": len(recs),
                "total_downtime_hours": total_downtime,
                "avg_hours_per_visit": (
                    round(total_downtime / len(valid_hours), 1) if valid_hours else None
                ),
            }
        )
    results.sort(key=lambda r: r["total_downtime_hours"], reverse=True)
    return results


def get_vehicle_compare(db: Session, plates: list[str]) -> list[dict]:
    health_by_plate = {h["plate_number"]: h for h in get_health_scores(db)}
    result = []
    for plate in plates:
        vehicle = db.query(Vehicle).filter(Vehicle.plate_number == plate).first()
        if not vehicle:
            continue
        health = health_by_plate.get(plate, {})
        result.append(
            {
                "plate_number": vehicle.plate_number,
                "brand": vehicle.brand,
                "vehicle_model": vehicle.vehicle_model,
                "status": vehicle.status,
                "odo": vehicle.odo,
                "score": health.get("score"),
                "repair_count": health.get("repair_count", 0),
                "total_cost": health.get("total_cost", 0),
            }
        )
    return result


def get_idle_vehicles(db: Session) -> list[dict]:
    """Xe nằm bãi quá IDLE_WARN_AFTER_DAYS ngày (ODO không được cập nhật), lâu nhất lên đầu.

    Tự tính lại số ngày = hôm nay - ngày cập nhật ODO (giống công thức TODAY()-H của Sheet)
    thay vì dùng con số Sheet tính sẵn lúc xuất file, để số ngày luôn đúng theo ngày xem.
    """
    today = now_hanoi().date()
    results = []
    for u in db.query(VehicleUsage).all():
        if u.status not in IDLE_COUNTED_STATUSES:
            continue
        days = (
            (today - u.odo_update_date.date()).days
            if u.odo_update_date
            else u.idle_days
        )
        if days is None or days <= IDLE_WARN_AFTER_DAYS:
            continue
        results.append(
            {
                "plate_number": u.plate_number,
                "status": u.status,
                "brand": u.brand,
                "load_capacity": u.load_capacity,
                "manager_unit": u.manager_unit,
                "fleet_team": u.fleet_team,
                "odo": u.odo,
                "odo_update_date": u.odo_update_date,
                "idle_days": days,
                "level": (
                    "Bắt buộc hoạt động"
                    if days > IDLE_CRITICAL_AFTER_DAYS
                    else "Yêu cầu hoạt động"
                ),
            }
        )
    results.sort(key=lambda r: r["idle_days"], reverse=True)
    return results
