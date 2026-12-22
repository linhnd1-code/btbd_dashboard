"""Dữ liệu công khai CHỈ-ĐỌC cho bản "xem online" (không đăng nhập).

Toàn bộ dữ liệu được tính sẵn thành JSON ngay sau mỗi lần đồng bộ Google Sheet (60s/lần, xem
main.py) rồi giữ trong RAM — request của người xem chỉ trả lại bytes có sẵn, không truy vấn DB,
nên dù nhiều người cùng mở cũng không làm chậm vòng đồng bộ.

Tái dùng chính các hàm route trong api/fleet.py để JSON đi qua đúng Pydantic schema, khớp 100%
với response mà frontend đang parse. API /fleet/* có đăng nhập vẫn giữ nguyên, không bị mở ra.
"""

import json
from datetime import datetime, timezone

from api import fleet as fleet_api
from fastapi import APIRouter, HTTPException, Response
from fastapi.encoders import jsonable_encoder
from sqlalchemy.orm import Session

ALERTS_MAX_LIMIT = 100  # frontend tự cắt theo limit từng màn hình yêu cầu
RECORDS_ALL = 1_000_000

router = APIRouter()

# Thay nguyên dict (không sửa tại chỗ) để request đang đọc không bao giờ thấy bản ghi dở dang.
_SNAPSHOT: dict[str, bytes] = {}


def build_snapshot(db: Session) -> dict[str, object]:
    vehicles = fleet_api.get_vehicles(status=None, brand=None, search=None, db=db)[
        "data"
    ]
    plates = [v.plate_number for v in vehicles]
    records = fleet_api.get_records(
        page=1, page_size=RECORDS_ALL, plate_number=None, area=None, week=None, db=db
    )["data"]
    data = {
        "stats": fleet_api.get_stats(db=db),
        "vehicles": {"data": vehicles},
        "documents": fleet_api.get_documents(doc_type=None, db=db),
        "maintenance-schedule": fleet_api.get_maintenance_schedule(db=db),
        "settings": fleet_api.get_settings(db=db),
        "health-scores": fleet_api.get_health_scores(db=db),
        "smart-alerts": fleet_api.get_smart_alerts(db=db),
        "roadside-incidents": fleet_api.get_roadside_incidents(db=db),
        "overview-extra": fleet_api.get_overview_extra(db=db),
        "maintenance-track": fleet_api.get_maintenance_track(db=db),
        "repair-track": fleet_api.get_repair_track(db=db),
        "performance": fleet_api.get_performance(db=db),
        "idle-vehicles": fleet_api.get_idle_vehicles(db=db),
        "sync-status": fleet_api.get_sync_status(),
        "alerts": fleet_api.get_alerts(limit=ALERTS_MAX_LIMIT, db=db),
        "reports-week": fleet_api.get_reports(period="week", db=db),
        "reports-month": fleet_api.get_reports(period="month", db=db),
        "compare": fleet_api.get_compare(plates=",".join(plates), db=db),
    }
    snapshot = {name: payload["data"] for name, payload in data.items()}
    snapshot["records"] = records.items
    snapshot["vehicle-lookup"] = {
        p: fleet_api.get_vehicle_lookup(plate_number=p, db=db)["data"] for p in plates
    }
    snapshot["meta"] = {
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "vehicles": len(plates),
        "records": len(records.items),
    }
    return jsonable_encoder(snapshot)


def rebuild_snapshot(db: Session) -> None:
    global _SNAPSHOT
    snapshot = build_snapshot(db)
    _SNAPSHOT = {
        name: json.dumps(value, ensure_ascii=False).encode("utf-8")
        for name, value in snapshot.items()
    }


def has_snapshot() -> bool:
    return bool(_SNAPSHOT)


@router.get("/snapshot/{name}.json")
def get_snapshot_file(name: str):
    body = _SNAPSHOT.get(name)
    if body is None:
        if not _SNAPSHOT:
            # Máy chủ vừa khởi động (Render free ngủ dậy), chưa đồng bộ xong lần đầu — frontend tự thử lại.
            raise HTTPException(
                status_code=503, detail="Đang tải dữ liệu, thử lại sau ít giây"
            )
        raise HTTPException(status_code=404, detail="Không có dữ liệu này")
    return Response(
        content=body,
        media_type="application/json",
        headers={"Cache-Control": "no-store"},
    )
