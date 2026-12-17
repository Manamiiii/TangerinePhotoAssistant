"""Album-local offsets for comparisons only. Never update stored EXIF times."""
from datetime import datetime, timedelta
from sqlite3 import Connection

from .database import transaction


def offsets(db: Connection) -> dict:
    # A read-only catalog query can run before the first writable upgrade.
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='camera_offsets'").fetchone():
        return {}
    return {(r[0], r[1]): r[2] for r in db.execute(
        "SELECT event_id, model, seconds FROM camera_offsets"
    )}


def shifted(value: str | None, seconds: int) -> str | None:
    if not value or not seconds:
        return value
    try:
        local = datetime.fromisoformat(value).replace(tzinfo=None)
        return (local + timedelta(seconds=seconds)).isoformat(sep=value[10:11] or "T")
    except (ValueError, OverflowError):
        return value


def album_clocks(db: Connection, album_id: int) -> list[dict]:
    if not db.execute("SELECT 1 FROM events WHERE id=? AND status!='archived'", (album_id,)).fetchone():
        raise ValueError("相册不存在")
    saved = offsets(db)
    models = db.execute("""
        SELECT TRIM(f.camera_model) AS model, COUNT(DISTINCT ec.capture_id) AS n
        FROM event_captures ec JOIN capture_files cf ON cf.capture_id=ec.capture_id
        JOIN files f ON f.id=cf.file_id
        WHERE ec.event_id=? AND f.present=1 AND TRIM(f.camera_model)!=''
        GROUP BY model ORDER BY model""", (album_id,))
    return [{"model": m, "count": n, "seconds": saved.get((album_id, m), 0)} for m, n in models]


def update_offsets(db: Connection, album_id: int, changes: list) -> list[dict]:
    with transaction(db):
        current = {r["model"]: r["seconds"] for r in album_clocks(db, album_id)}
        for change in changes:
            if current.get(change.model) != change.previous:
                raise ValueError("相机或校时记录已变化，请重新读取")
            if change.seconds:
                db.execute("""INSERT INTO camera_offsets VALUES (?,?,?)
                    ON CONFLICT(event_id,model) DO UPDATE SET seconds=excluded.seconds""",
                    (album_id, change.model, change.seconds))
            else:
                db.execute("DELETE FROM camera_offsets WHERE event_id=? AND model=?",
                           (album_id, change.model))
    return album_clocks(db, album_id)
