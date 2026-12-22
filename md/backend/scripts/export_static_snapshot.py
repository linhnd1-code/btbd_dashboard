"""Xuất toàn bộ dữ liệu công khai (xem api/public.py) ra file JSON tĩnh.

Dùng khi cần 1 bản "xem online" đứng yên, không có backend (VD upload thẳng lên Cloudflare
Pages): frontend build với VITE_STATIC_SNAPSHOT=1 đọc /snapshot/*.json. Bản realtime trên Render
không cần script này — backend tự tính lại dữ liệu sau mỗi lần đồng bộ Sheet.

Chạy: cd backend && python scripts/export_static_snapshot.py <thu_muc_dich>
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

# main PHẢI import trước — main nạp .env (SECRET_KEY) trước khi các module khác đọc biến môi trường.
import main  # noqa: E402, F401, I001
from api.public import build_snapshot  # noqa: E402, I001
from core.database import SessionLocal  # noqa: E402, I001


def export(out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    db = SessionLocal()
    try:
        snapshot = build_snapshot(db)
    finally:
        db.close()
    for name, value in snapshot.items():
        (out_dir / f"{name}.json").write_text(
            json.dumps(value, ensure_ascii=False), encoding="utf-8"
        )
    print(f"Đã xuất {len(snapshot)} file -> {out_dir} ({snapshot['meta']})")


if __name__ == "__main__":
    export(Path(sys.argv[1]) if len(sys.argv) > 1 else Path("snapshot"))
