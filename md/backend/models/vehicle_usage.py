from core.database import Base
from sqlalchemy import Column, DateTime, Integer, String


class VehicleUsage(Base):
    """Hiệu suất sử dụng xe — sheet "Hiệu suất sử dụng xe": lần cập nhật ODO gần nhất của từng
    xe, dùng để phát hiện xe nằm bãi lâu (không chạy nên ODO không đổi)."""

    __tablename__ = "vehicle_usage"

    id = Column(Integer, primary_key=True, index=True)
    plate_number = Column(String, index=True, nullable=False)
    status = Column(String, index=True)
    load_capacity = Column(String)
    brand = Column(String)
    manufacture_year = Column(Integer)
    manager_unit = Column(String)
    odo = Column(Integer)
    odo_update_date = Column(DateTime, nullable=True)
    fleet_team = Column(String)
    # Số ngày nằm Sheet tự tính lúc xuất file — chỉ dùng dự phòng khi thiếu ngày cập nhật ODO.
    idle_days = Column(Integer, nullable=True)
    usage_status = Column(String)
