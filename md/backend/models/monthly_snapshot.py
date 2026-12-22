from core.database import Base
from sqlalchemy import Column, DateTime, Integer, String, Text, UniqueConstraint


class MonthlyFleetSnapshot(Base):
    __tablename__ = "monthly_fleet_snapshots"
    __table_args__ = (
        UniqueConstraint("month_label", name="uq_monthly_fleet_snapshot_month"),
    )

    id = Column(Integer, primary_key=True)
    month_label = Column(String(20), nullable=False, index=True)
    frozen_at = Column(DateTime, nullable=False)
    fleet_size = Column(Integer, nullable=False, default=0)
    status_counts = Column(Text, nullable=False, default="{}")
    inactive_plates = Column(Text, nullable=False, default="[]")
    inactive_vehicles = Column(Text, nullable=False, default="[]")
    fleet_breakdown = Column(Text, nullable=False, default="{}")
