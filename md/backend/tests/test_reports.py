from datetime import date, datetime
from types import SimpleNamespace

from services.fleet_service import _build_report_data


def _record(
    week,
    exit_date,
    note,
    work_type,
    cost,
    plate,
    department=None,
    vehicle_info=None,
    manufacture_year=None,
    odo=None,
    odo_target=None,
    odo_overdue=None,
    compliance_check=None,
    garage=None,
):
    return SimpleNamespace(
        id=plate,
        plate_number=plate,
        vehicle_info=vehicle_info,
        manufacture_year=manufacture_year,
        odo=odo,
        odo_target=odo_target,
        odo_overdue=odo_overdue,
        compliance_check=compliance_check,
        entry_date=None,
        exit_date=exit_date,
        work_type=work_type,
        detail=None,
        note=note,
        garage=garage,
        managing_department=department,
        cost=cost,
        week=week,
    )


def test_weekly_and_monthly_reports_use_exit_date():
    records = [
        _record(
            "2026-W48",
            datetime(2026, 11, 29),
            "Hư hỏng dọc đường",
            "Sửa chữa",
            100,
            "A",
            garage="An Sương",
        ),
        _record(
            "2026-W48",
            datetime(2026, 11, 30),
            "Chống dột: xử lý thùng xe",
            "Sửa chữa",
            200,
            "B",
            garage="Tiền Lân",
        ),
        _record(
            "2026-W48",
            datetime(2026, 12, 1),
            None,
            "Bảo dưỡng, Sửa chữa",
            101,
            "C",
            vehicle_info="1900 - Isuzu",
            manufacture_year=2020,
            odo=220818,
            odo_target=220000,
            odo_overdue=-818,
            compliance_check="Đúng định mức",
            garage="Tiền Lân",
        ),
    ]

    weekly = _build_report_data(records, "week")
    assert weekly["periods"] == ["2026-W48", "2026-W49"]
    weekly_w48 = weekly["rows"][0]
    assert weekly_w48["label"] == "2026-W48"
    assert weekly_w48["total_cost"] == 100
    assert weekly_w48["roadside_count"] == 1
    assert weekly_w48["category_counts"]["Sự cố sửa chữa dọc đường"] == 1
    assert weekly_w48["category_costs"]["Sự cố sửa chữa dọc đường"] == 100
    assert weekly_w48["garage_costs"] == {"An Sương": 100}
    assert weekly_w48["garage_counts"] == {"An Sương": 1}
    assert weekly["details"]["2026-W48"]["roadside_records"][0]["plate_number"] == "A"
    weekly_w49 = weekly["rows"][1]
    assert weekly_w49["total_cost"] == 301
    assert weekly_w49["leak_repair_count"] == 1
    assert weekly_w49["category_costs"]["Kiểm tra - Sửa chữa chống dột"] == 200
    assert weekly["details"]["2026-W49"]["leak_records"][0]["plate_number"] == "B"
    maintenance_record = weekly["details"]["2026-W49"]["maintenance_records"][0]
    assert maintenance_record["plate_number"] == "C"
    assert maintenance_record["vehicle_info"] == "1900 - Isuzu"
    assert maintenance_record["manufacture_year"] == 2020
    assert maintenance_record["odo"] == 220818
    assert maintenance_record["odo_target"] == 220000
    assert maintenance_record["odo_overdue"] == -818
    assert maintenance_record["compliance_check"] == "Đúng định mức"
    assert weekly_w49["garage_costs"] == {"Tiền Lân": 301}
    assert weekly_w49["garage_counts"] == {"Tiền Lân": 2}

    monthly = _build_report_data(records, "month")
    assert monthly["periods"] == ["2026-11", "2026-12"]
    assert monthly["rows"][0]["total_cost"] == 300
    assert monthly["rows"][1]["total_cost"] == 101


def test_custom_date_range_filters_inclusively_by_exit_date():
    records = [
        _record("2026-W48", datetime(2026, 11, 29), None, "Sửa chữa", 50, "BEFORE"),
        _record("2026-W48", datetime(2026, 11, 30), None, "Sửa chữa", 100, "START"),
        _record("2026-W48", datetime(2026, 12, 1), None, "Bảo dưỡng", 200, "END"),
        _record("2026-W48", datetime(2026, 12, 2), None, "Sửa chữa", 500, "AFTER"),
        _record("2026-W48", None, None, "Sửa chữa", 900, "NO-EXIT"),
    ]

    report = _build_report_data(records, "range", date(2026, 11, 30), date(2026, 12, 1))

    assert report["period"] == "range"
    assert report["periods"] == ["2026-11-30", "2026-12-01"]
    assert [row["total_cost"] for row in report["rows"]] == [100, 200]
    assert report["start_date"] == "2026-11-30"
    assert report["end_date"] == "2026-12-01"


def test_report_includes_cost_categories_and_unique_vehicle_count():
    records = [
        _record(
            "2026-W48",
            datetime(2026, 11, 30),
            None,
            "Bảo dưỡng, Acquy, Thay lốp",
            100,
            "A",
            "HCM20",
        ),
        _record(
            "2026-W48",
            datetime(2026, 12, 1),
            None,
            "Sửa chữa",
            50,
            "A",
            "KA HCM",
        ),
    ]

    report = _build_report_data(records, "week")
    week = report["rows"][0]

    assert week["label"] == "2026-W49"
    assert week["total_cost"] == 150
    assert week["vehicle_count"] == 1
    assert week["category_costs"] == {
        "Bảo dưỡng": 34,
        "Acquy": 33,
        "Thay lốp": 33,
        "Sửa chữa": 50,
    }
    assert {
        category: [record["category_cost"] for record in records]
        for category, records in report["details"]["2026-W49"][
            "category_records"
        ].items()
    } == {
        "Bảo dưỡng": [34],
        "Acquy": [33],
        "Thay lốp": [33],
        "Sửa chữa": [50],
    }
    assert week["department_costs"] == {"HCM20": 100, "KA HCM": 50}
    assert week["garage_costs"] == {"Chưa phân loại": 150}
    assert week["garage_counts"] == {"Chưa phân loại": 2}
