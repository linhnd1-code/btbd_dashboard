"""Đóng gói bản "xem online" tự cập nhật từ Google Sheet thành 1 file zip — tải thẳng lên
Cloudflare Pages (hoặc host tĩnh bất kỳ), không cần server/backend.

Trình duyệt người xem tự tải Sheet mỗi 60s và chạy chính code Python dưới đây bằng Pyodide
(xem frontend/public/live-sheet-worker.js). Zip kèm sẵn 1 bản dữ liệu mới nhất lúc đóng gói để
trang hiện số ngay trong lúc trình duyệt chuẩn bị lần đọc Sheet đầu tiên.

Có đăng nhập (--user): toàn bộ dữ liệu đóng gói + link Sheet được mã hoá AES-256-GCM vào
vault.bin, khoá sinh từ tên đăng nhập + mật khẩu (PBKDF2-SHA256) — xem frontend/src/fleet/vault.js.
Zip KHÔNG chứa dữ liệu/link Sheet ở dạng đọc được. Mật khẩu sinh ngẫu nhiên, chỉ in ra 1 lần.

Chạy: cd backend && python scripts/build_cloud_zip.py <file_zip_dau_ra> [--user <ten_dang_nhap>]
"""

import argparse
import base64
import gzip
import json
import os
import secrets
import shutil
import subprocess  # nosec B404 - chỉ gọi npm cố định, không nhận input ngoài
import sys
import tempfile
import zipfile
from pathlib import Path

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

BACKEND_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BACKEND_DIR.parent / "frontend"
sys.path.insert(0, str(BACKEND_DIR))
os.chdir(BACKEND_DIR)  # DATABASE_URL mặc định là đường dẫn tương đối ./internal_app.db

# main PHẢI import trước — main nạp .env (SECRET_KEY) trước khi các module khác đọc biến môi trường.
import main  # noqa: E402, F401, I001
from api.public import build_snapshot  # noqa: E402, I001
from core.database import SessionLocal  # noqa: E402, I001
from scripts.export_static_snapshot import export  # noqa: E402, I001
from services import sheet_sync  # noqa: E402, I001

# Đúng các module mà api/public.build_snapshot cần (core.security được worker thay bằng bản rỗng).
PYTHON_FILES = [
    "api/fleet.py",
    "api/public.py",
    "core/database.py",
    "core/timezone.py",
    "models/app_settings.py",
    "models/base.py",
    "models/maintenance_record.py",
    "models/vehicle.py",
    "models/vehicle_maintenance_status.py",
    "models/vehicle_usage.py",
    "schemas/fleet.py",
    "services/fleet_service.py",
    "services/sheet_sync.py",
]
PBKDF2_ITERATIONS = 600_000  # mức OWASP khuyến nghị cho PBKDF2-SHA256


def write_vault(site: Path, username: str, password: str, payload: dict) -> None:
    salt = os.urandom(16)
    key = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt + username.encode("utf-8"),  # khớp cách ghép salt ở vault.js
        iterations=PBKDF2_ITERATIONS,
    ).derive(password.encode("utf-8"))
    iv = os.urandom(12)
    plain = gzip.compress(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    (site / "vault.bin").write_bytes(AESGCM(key).encrypt(iv, plain, None))
    meta = {
        "salt": base64.b64encode(salt).decode(),
        "iv": base64.b64encode(iv).decode(),
        "iterations": PBKDF2_ITERATIONS,
    }
    (site / "vault.json").write_text(json.dumps(meta))


def build(
    zip_path: Path, username: str | None, reuse_vault_from: Path | None = None
) -> str | None:
    if username and reuse_vault_from:
        raise ValueError("Chỉ chọn --user hoặc --reuse-vault-from, không dùng cùng lúc")

    use_vault = bool(username or reuse_vault_from)
    db = SessionLocal()
    try:
        sheet_sync.sync_from_sheet(db)  # bản dữ liệu kèm zip = mới nhất lúc đóng gói
    finally:
        db.close()

    site = Path(tempfile.mkdtemp(prefix="btbd_cloud_"))
    env = {**os.environ, "VITE_STATIC_SNAPSHOT": "1"}
    if use_vault:
        env["VITE_VAULT"] = "1"
    else:
        env["VITE_LIVE_SHEET_URL"] = sheet_sync.EXPORT_URL
    npm = shutil.which("npm") or "npm"
    subprocess.run(  # nosec B603
        [npm, "run", "build", "--", "--outDir", str(site), "--emptyOutDir"],
        cwd=FRONTEND_DIR,
        env=env,
        check=True,
    )
    password = None
    if username:
        # Giữ mật khẩu cũ khi tạo lại vault (đặt BTBD_VAULT_PASSWORD), không thì sinh mới.
        password = os.environ.get("BTBD_VAULT_PASSWORD") or secrets.token_urlsafe(12)
        db = SessionLocal()
        try:
            snapshot = build_snapshot(db)
        finally:
            db.close()
        payload = {"sheetUrl": sheet_sync.EXPORT_URL, "snapshot": snapshot}
        write_vault(site, username, password, payload)
    elif reuse_vault_from:
        with zipfile.ZipFile(reuse_vault_from) as source:
            for name in ("vault.bin", "vault.json"):
                try:
                    vault_data = source.read(name)
                except KeyError as exc:
                    raise ValueError(
                        f"Gói nguồn không có file {name}: {reuse_vault_from}"
                    ) from exc
                (site / name).write_bytes(vault_data)
    else:
        export(site / "snapshot")

    for rel in PYTHON_FILES:
        target = site / "py" / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        source = (BACKEND_DIR / rel).read_text(encoding="utf-8")
        if use_vault and rel == "services/sheet_sync.py":
            # Link Sheet chỉ nằm trong vault — không để lộ ID Sheet trong mã nguồn đi kèm.
            source = source.replace(sheet_sync.SHEET_ID, "")
        target.write_text(source, encoding="utf-8")
    (site / "py" / "manifest.json").write_text(json.dumps(PYTHON_FILES))

    zip_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for file in sorted(site.rglob("*")):
            if file.is_file():
                zf.write(file, file.relative_to(site).as_posix())
    shutil.rmtree(site, ignore_errors=True)
    print(f"Đã tạo {zip_path} ({zip_path.stat().st_size // 1024} KB)")
    return password


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("zip_path", nargs="?", default="btbd-cloud.zip")
    parser.add_argument("--user", help="Bật đăng nhập với tên đăng nhập này")
    parser.add_argument(
        "--reuse-vault-from",
        type=Path,
        help="Giữ nguyên vault.bin/vault.json từ gói ZIP cũ và cập nhật snapshot, không đổi đăng nhập",
    )
    args = parser.parse_args()
    if args.user and args.reuse_vault_from:
        parser.error("--user và --reuse-vault-from không thể dùng cùng lúc")
    generated = build(
        Path(args.zip_path).resolve(),
        args.user,
        args.reuse_vault_from.resolve() if args.reuse_vault_from else None,
    )
    if generated:
        print("=" * 60)
        print(f"Tên đăng nhập: {args.user}")
        print(f"Mật khẩu (chỉ hiện 1 lần, không lưu ở đâu khác): {generated}")
        print("=" * 60)
