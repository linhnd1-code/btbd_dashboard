from datetime import datetime
from zoneinfo import ZoneInfo

from core.database import Base
from models.vehicle import Vehicle
from services import fleet_service
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool


def test_weekly_snapshot_freezes_fleet_data_and_does_not_overwrite(monkeypatch):
    frozen_at = datetime(2026, 12, 27, 23, 59, tzinfo=ZoneInfo("Asia/Ho_Chi_Minh"))
    monkeypatch.setattr(fleet_service, "now_hanoi", lambda: frozen_at)
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)

    with Session(engine) as db:
        db.add_all(
            [
                Vehicle(
                    plate_number="A",
                    status="Hoạt động",
                    brand="Isuzu",
                    manager_unit="M12",
                    fleet_team="Đội 1",
                ),
                Vehicle(
                    plate_number="B",
                    status="Sửa chữa",
                    brand="Hino",
                    manager_unit="M12",
                    fleet_team="Đội 2",
                ),
            ]
        )
        db.commit()

        result = fleet_service.ensure_weekly_fleet_snapshot(db)

        assert result["created_week"] == "2026-W52"
        snapshot = result["snapshots"][0]
        assert snapshot["fleet_size"] == 2
        assert snapshot["status_counts"] == {"Hoạt động": 1, "Sửa chữa": 1}
        assert snapshot["inactive_vehicles"][0]["plate_number"] == "B"
        assert snapshot["inactive_vehicles"][0]["status"] == "Sửa chữa"
        assert snapshot["fleet_breakdown"]["brand"] == [
            {"label": "Hino", "count": 1, "percent": 50.0},
            {"label": "Isuzu", "count": 1, "percent": 50.0},
        ]

        db.query(Vehicle).filter(Vehicle.plate_number == "B").update(
            {Vehicle.status: "Hoạt động"}
        )
        db.commit()
        rerun = fleet_service.ensure_weekly_fleet_snapshot(db, allow_backfill=True)

        assert rerun["created_week"] is None
        assert rerun["snapshots"][0]["status_counts"] == {
            "Hoạt động": 1,
            "Sửa chữa": 1,
        }

    engine.dispose()


def test_automatic_snapshot_waits_until_sunday(monkeypatch):
    monday = datetime(2026, 12, 21, 23, 59, tzinfo=ZoneInfo("Asia/Ho_Chi_Minh"))
    monkeypatch.setattr(fleet_service, "now_hanoi", lambda: monday)
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)

    with Session(engine) as db:
        result = fleet_service.ensure_weekly_fleet_snapshot(db)

    assert result["snapshots"] == []
    assert result["created_week"] is None
    engine.dispose()


def test_monthly_snapshot_freezes_on_month_end_and_does_not_overwrite(monkeypatch):
    frozen_at = datetime(2026, 12, 31, 23, 59, tzinfo=ZoneInfo("Asia/Ho_Chi_Minh"))
    monkeypatch.setattr(fleet_service, "now_hanoi", lambda: frozen_at)
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)

    with Session(engine) as db:
        db.add_all(
            [
                Vehicle(
                    plate_number="A",
                    status="Hoạt động",
                    brand="Isuzu",
                    manager_unit="M12",
                    fleet_team="Đội 1",
                ),
                Vehicle(
                    plate_number="B",
                    status="Sửa chữa",
                    brand="Hino",
                    manager_unit="M12",
                    fleet_team="Đội 2",
                ),
            ]
        )
        db.commit()

        result = fleet_service.ensure_monthly_fleet_snapshot(db)

        assert result["created_month"] == "2026-12"
        snapshot = result["snapshots"][0]
        assert snapshot["fleet_size"] == 2
        assert snapshot["status_counts"] == {"Hoạt động": 1, "Sửa chữa": 1}
        assert snapshot["inactive_plates"] == ["B"]

        db.query(Vehicle).filter(Vehicle.plate_number == "B").update(
            {Vehicle.status: "Hoạt động"}
        )
        db.commit()
        rerun = fleet_service.ensure_monthly_fleet_snapshot(db, allow_backfill=True)

        assert rerun["created_month"] is None
        assert rerun["snapshots"][0]["status_counts"] == {
            "Hoạt động": 1,
            "Sửa chữa": 1,
        }

    engine.dispose()
