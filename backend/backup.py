"""Automated gzipped JSON database backup and restore utility for CreditRisk-X."""
import argparse
from datetime import datetime, timezone
import gzip
import hashlib
import hmac
import json
import os
from pathlib import Path
import tempfile
from typing import Any, Dict, List, Optional, Union

import config
import database


def get_backup_dir(output_dir: Optional[Union[str, Path]] = None) -> Path:
    """Resolve and create the target backup directory."""
    raw = output_dir if output_dir is not None else os.getenv("BACKUP_DIR", config.BACKUP_DIR)
    target = Path(raw).expanduser().resolve()
    target.mkdir(parents=True, exist_ok=True)
    return target


def _get_retention(retention: Optional[int] = None) -> int:
    if retention is not None:
        return max(1, int(retention))
    raw = os.getenv("BACKUP_RETENTION_COUNT", str(config.BACKUP_RETENTION_COUNT))
    try:
        return max(1, int(raw))
    except ValueError:
        return 7


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sorted_backup_files(target_dir: Path) -> List[Path]:
    files = [p for p in target_dir.glob("*.json.gz") if p.is_file()]
    files.sort(key=lambda p: (p.stat().st_mtime_ns, p.name), reverse=True)
    return files


def create_backup(
    output_dir: Optional[Union[str, Path]] = None,
    retention: Optional[int] = None,
) -> Dict[str, Any]:
    """Create a gzipped JSON snapshot of all tables with a .sha256 sidecar and prune old backups."""
    target_dir = get_backup_dir(output_dir)
    keep_count = _get_retention(retention)

    now = datetime.now(timezone.utc)
    created_at_iso = now.replace(tzinfo=None).isoformat()
    filename = f"abhaya_backup_{now.strftime('%Y%m%d_%H%M%S_%f')}.json.gz"
    gz_path = target_dir / filename
    sha_path = Path(f"{gz_path}.sha256")

    snapshot = database.export_all_tables_snapshot()
    sensitive_user_fields = {
        "password_hash",
        "password",
        "secret",
        "token",
        "api_key",
        "reset_token",
        "verification_token",
    }
    if isinstance(snapshot.get("users"), list):
        snapshot["users"] = [
            {k: v for k, v in row.items() if k.lower() not in sensitive_user_fields}
            for row in snapshot["users"]
            if isinstance(row, dict)
        ]
    source = "mysql" if database.get_db() is not None else "memory"

    payload = {
        "version": 1,
        "created_at": created_at_iso,
        "source": source,
        "tables": snapshot,
    }
    raw_json = json.dumps(payload, default=str, separators=(",", ":")).encode("utf-8")
    compressed = gzip.compress(raw_json, compresslevel=6)
    digest = _sha256_bytes(compressed)

    gz_path.write_bytes(compressed)
    sha_path.write_text(f"{digest}  {gz_path.name}\n", encoding="utf-8")

    pruned = 0
    existing = _sorted_backup_files(target_dir)
    for old_file in existing[keep_count:]:
        try:
            old_sha = Path(f"{old_file}.sha256")
            if old_sha.is_file():
                old_sha.unlink()
            old_file.unlink()
            pruned += 1
        except OSError:
            pass

    return {
        "backup_file": str(gz_path),
        "filename": gz_path.name,
        "sha256": digest,
        "table_counts": {table: len(rows) for table, rows in snapshot.items()},
        "source": source,
        "created_at": created_at_iso,
        "pruned": pruned,
        "size_bytes": len(compressed),
    }


def list_backups(output_dir: Optional[Union[str, Path]] = None) -> List[Dict[str, Any]]:
    """List available backup snapshots sorted newest first."""
    target_dir = get_backup_dir(output_dir)
    items: List[Dict[str, Any]] = []
    for gz_path in _sorted_backup_files(target_dir):
        sha_path = Path(f"{gz_path}.sha256")
        sha_val = ""
        if sha_path.is_file():
            try:
                sha_val = sha_path.read_text(encoding="utf-8").strip().split()[0]
            except (OSError, IndexError):
                sha_val = ""
        stat = gz_path.stat()
        items.append(
            {
                "filename": gz_path.name,
                "backup_file": str(gz_path),
                "size_bytes": stat.st_size,
                "created_at": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc)
                .replace(tzinfo=None)
                .isoformat(),
                "sha256": sha_val,
            }
        )
    return items


def _resolve_safe_backup_path(
    backup_path: Union[str, Path],
    base_dir: Optional[Union[str, Path]] = None,
) -> Path:
    raw_path = Path(backup_path)
    if ".." in raw_path.parts:
        raise ValueError("Invalid backup path: path traversal is not allowed.")

    allowed_base = get_backup_dir(base_dir)
    if raw_path.is_absolute():
        resolved = raw_path.resolve()
        if base_dir is not None:
            if not resolved.is_relative_to(allowed_base):
                raise ValueError("Invalid backup path: outside backup directory.")
        else:
            temp_root = Path(tempfile.gettempdir()).resolve()
            if not (
                resolved.is_relative_to(allowed_base)
                or (resolved.is_relative_to(temp_root) and resolved.name.endswith(".json.gz"))
            ):
                raise ValueError("Invalid backup path: outside allowed backup directory.")
    else:
        resolved = (allowed_base / raw_path).resolve()
        if not resolved.is_relative_to(allowed_base):
            raise ValueError("Invalid backup path: outside backup directory.")

    if not resolved.name.endswith(".json.gz"):
        raise ValueError("Invalid backup file extension; expected .json.gz.")
    if not resolved.is_file():
        raise FileNotFoundError(f"Backup file not found: {resolved}")
    return resolved


def restore_backup(
    backup_path: Union[str, Path],
    base_dir: Optional[Union[str, Path]] = None,
) -> Dict[str, Any]:
    """Validate path safety and SHA-256 sidecar, then restore tables snapshot."""
    resolved = _resolve_safe_backup_path(backup_path, base_dir=base_dir)
    compressed = resolved.read_bytes()

    sha_path = Path(f"{resolved}.sha256")
    if sha_path.is_file():
        parts = sha_path.read_text(encoding="utf-8").strip().split()
        if not parts:
            raise ValueError("Backup checksum sidecar is empty.")
        expected_digest = parts[0].lower()
        actual_digest = _sha256_bytes(compressed).lower()
        if not hmac.compare_digest(actual_digest, expected_digest):
            raise ValueError("Backup checksum verification failed.")

    raw_json = gzip.decompress(compressed).decode("utf-8")
    payload = json.loads(raw_json)
    tables = payload.get("tables")
    if not isinstance(tables, dict):
        raise ValueError("Backup payload missing 'tables' dictionary.")

    # Backup snapshots strip password_hash; rehydrate from existing DB user or empty string
    # so database.restore_tables_snapshot() can restore non-secret user metadata safely.
    if isinstance(tables.get("users"), list):
        rehydrated_users = []
        for row in tables["users"]:
            if not isinstance(row, dict):
                continue
            item = dict(row)
            if "password_hash" not in item:
                existing = database.get_user_by_email(item.get("email", "")) if item.get("email") else None
                item["password_hash"] = existing.get("password_hash", "") if isinstance(existing, dict) else ""
            rehydrated_users.append(item)
        tables["users"] = rehydrated_users

    counts = database.restore_tables_snapshot(tables)
    return {
        "restored": True,
        "backup_file": str(resolved),
        "table_counts": counts,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Abhaya database backup & restore CLI")
    parser.add_argument("--dir", dest="output_dir", default=None, help="Backup directory")
    parser.add_argument("--retention", type=int, default=None, help="Number of backups to retain")
    parser.add_argument("--list", action="store_true", help="List existing backups")
    parser.add_argument("--restore", dest="restore_path", default=None, help="Restore from backup file")
    args = parser.parse_args()

    if args.list:
        print(json.dumps({"backups": list_backups(args.output_dir)}, indent=2))
    elif args.restore_path:
        print(json.dumps(restore_backup(args.restore_path, base_dir=args.output_dir), indent=2))
    else:
        print(json.dumps(create_backup(output_dir=args.output_dir, retention=args.retention), indent=2))


if __name__ == "__main__":
    main()
