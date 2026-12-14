from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from uuid import uuid4

from .database import transaction
from .inventory import utc_now


class AlbumError(ValueError):
    pass


class AlbumNotFoundError(AlbumError):
    pass


class AlbumConflictError(AlbumError):
    pass


@contextmanager
def _album_transaction(connection: sqlite3.Connection) -> Iterator[None]:
    """Match the former route helpers, including callers with pending setup writes."""
    if not connection.in_transaction:
        with transaction(connection):
            yield
        return
    try:
        yield
    except BaseException:
        connection.rollback()
        raise
    else:
        connection.commit()


def _require_album_type(connection: sqlite3.Connection, category: str) -> None:
    if connection.execute(
        "SELECT 1 FROM album_types WHERE name=?", (category,)
    ).fetchone() is None:
        raise AlbumError("相册类型不存在")


def update_album(
    connection: sqlite3.Connection,
    album_id: int,
    name: str,
    category: str,
    status: str,
    accessory_keys: Sequence[str] | None = None,
) -> dict[str, int | str]:
    name = name.strip()
    category = category.strip()
    if not name or len(name) > 180:
        raise AlbumError("相册名称必须为1到180个字符")
    if status not in {"proposed", "confirmed"}:
        raise AlbumError("相册状态不受支持")
    _require_album_type(connection, category)
    clean_accessory_keys = None
    if accessory_keys is not None:
        clean_accessory_keys = sorted({key.strip() for key in accessory_keys if key.strip()})
        if len(clean_accessory_keys) > 100 or any(len(key) > 300 for key in clean_accessory_keys):
            raise AlbumError("相册附件选择无效")
    with _album_transaction(connection):
        cursor = connection.execute(
            """UPDATE events
               SET proposed_name=?, category=?, status=?, updated_at=?
               WHERE id=?""",
            (name, category, status, utc_now(), album_id),
        )
        if cursor.rowcount == 0:
            raise AlbumNotFoundError("相册不存在")
        if clean_accessory_keys is not None:
            connection.execute(
                "DELETE FROM event_equipment WHERE event_id=? AND equipment_kind='accessory'",
                (album_id,),
            )
            connection.executemany(
                """INSERT INTO event_equipment(
                       event_id, equipment_kind, equipment_key, source, created_at
                   ) VALUES (?, 'accessory', ?, 'manual', ?)""",
                ((album_id, key, utc_now()) for key in clean_accessory_keys),
            )
    return {"id": album_id, "status": "saved"}


def create_album(
    connection: sqlite3.Connection, name: str, category: str
) -> dict[str, int | str]:
    name = name.strip()
    category = category.strip()
    if not name:
        raise AlbumError("相册名称不能为空")
    _require_album_type(connection, category)
    now = utc_now()
    with _album_transaction(connection):
        cursor = connection.execute(
            """INSERT INTO events(
                   event_key, proposed_name, category, date_label, start_at,
                   end_at, capture_count, status, confidence, reason_json,
                   created_at, updated_at
               ) VALUES (?, ?, ?, NULL, NULL, NULL, 0, 'confirmed', 1.0, ?, ?, ?)""",
            (
                f"manual-album:{uuid4().hex}",
                name,
                category,
                json.dumps({"method": "manual", "legacy_buckets": []}, ensure_ascii=False),
                now,
                now,
            ),
        )
    return {"id": int(cursor.lastrowid), "name": name, "category": category}


def save_collection(
    connection: sqlite3.Connection, name: str, album_ids: Sequence[int],
    collection_id: int | None = None, revision: int | None = None,
) -> dict[str, int]:
    name = name.strip()
    if not name or len(name) > 100:
        raise AlbumError("相册集名称必须为 1 到 100 个字符")
    if len(set(album_ids)) != len(album_ids):
        raise AlbumError("相册不能重复加入")
    try:
        with _album_transaction(connection):
            if collection_id is None:
                cursor = connection.execute("INSERT INTO album_collections(name) VALUES (?)", (name,))
                collection_id = int(cursor.lastrowid)
            else:
                cursor = connection.execute(
                    """UPDATE album_collections SET name=?, revision=revision+1
                       WHERE id=? AND revision=?""", (name, collection_id, revision),
                )
                if not cursor.rowcount:
                    raise AlbumConflictError("相册集已更改或解散，请刷新后重试")
                connection.execute(
                    "DELETE FROM album_collection_members WHERE collection_id=?", (collection_id,)
                )
            for album_id in album_ids:
                cursor = connection.execute(
                    """INSERT INTO album_collection_members(event_id, collection_id)
                       SELECT id, ? FROM events WHERE id=? AND status='confirmed'""",
                    (collection_id, album_id),
                )
                if not cursor.rowcount:
                    raise AlbumError("请先确认相册仍然存在且已确认")
    except sqlite3.IntegrityError as exc:
        raise AlbumConflictError("相册集名称重复，或相册已加入其他相册集") from exc
    return {"id": collection_id, "revision": (revision or 0) + 1}


def dissolve_collection(connection: sqlite3.Connection, collection_id: int, revision: int) -> None:
    with _album_transaction(connection):
        cursor = connection.execute(
            "DELETE FROM album_collections WHERE id=? AND revision=?", (collection_id, revision)
        )
        if not cursor.rowcount:
            raise AlbumConflictError("相册集已更改或解散，请刷新后重试")


def create_album_type(connection: sqlite3.Connection, name: str) -> dict[str, int | str]:
    name = name.strip()
    if not name:
        raise AlbumError("相册类型名称不能为空")
    try:
        with _album_transaction(connection):
            connection.execute(
                """INSERT INTO album_types(name, sort_order, built_in, created_at)
                   VALUES (?, 100, 0, ?)""",
                (name, utc_now()),
            )
    except sqlite3.IntegrityError as exc:
        raise AlbumConflictError("同名相册类型已经存在") from exc
    return {"name": name, "built_in": 0}


def rename_album_type(
    connection: sqlite3.Connection, name: str, next_name: str
) -> dict[str, int | str]:
    next_name = next_name.strip()
    if not next_name:
        raise AlbumError("相册类型名称不能为空")
    row = connection.execute(
        "SELECT built_in FROM album_types WHERE name=?", (name,)
    ).fetchone()
    if row is None:
        raise AlbumNotFoundError("相册类型不存在")
    if row["built_in"]:
        raise AlbumConflictError("内置相册类型不能改名")
    if connection.execute(
        "SELECT 1 FROM album_types WHERE name=?", (next_name,)
    ).fetchone():
        raise AlbumConflictError("同名相册类型已经存在")
    now = utc_now()
    with _album_transaction(connection):
        connection.execute(
            "UPDATE events SET category=?, updated_at=? WHERE category=?",
            (next_name, now, name),
        )
        connection.execute("UPDATE album_types SET name=? WHERE name=?", (next_name, name))
    return {"name": next_name, "previous_name": name, "built_in": 0}


def delete_album_type(connection: sqlite3.Connection, name: str) -> dict[str, str]:
    row = connection.execute(
        "SELECT built_in FROM album_types WHERE name=?", (name,)
    ).fetchone()
    if row is None:
        raise AlbumNotFoundError("相册类型不存在")
    if row["built_in"]:
        raise AlbumConflictError("内置相册类型不能删除")
    if connection.execute(
        "SELECT 1 FROM events WHERE category=? LIMIT 1", (name,)
    ).fetchone():
        raise AlbumConflictError("该类型仍被相册使用")
    with _album_transaction(connection):
        connection.execute("DELETE FROM album_types WHERE name=?", (name,))
    return {"name": name, "status": "deleted"}


def assign_captures_to_album(
    connection: sqlite3.Connection, album_id: int, capture_ids: Sequence[int]
) -> int:
    ordered_ids = sorted(set(capture_ids))
    if not ordered_ids:
        return 0
    if connection.execute(
        "SELECT 1 FROM events WHERE id=? AND status!='archived'", (album_id,)
    ).fetchone() is None:
        raise AlbumError("目标相册不存在")
    placeholders = ",".join("?" for _ in ordered_ids)
    existing_ids = {
        row[0]
        for row in connection.execute(
            f"SELECT id FROM captures WHERE id IN ({placeholders})", ordered_ids
        )
    }
    if len(existing_ids) != len(ordered_ids):
        raise AlbumError("选择中包含不存在的照片")
    affected = {
        row[0]
        for row in connection.execute(
            f"SELECT DISTINCT event_id FROM event_captures WHERE capture_id IN ({placeholders})",
            ordered_ids,
        )
    }
    now = utc_now()
    with _album_transaction(connection):
        conflict = connection.execute(
            f"""SELECT b.id FROM bursts b
                WHERE EXISTS(SELECT 1 FROM burst_captures selected
                             WHERE selected.burst_id=b.id AND selected.capture_id IN ({placeholders}))
                  AND EXISTS(SELECT 1 FROM burst_captures remaining
                             WHERE remaining.burst_id=b.id AND remaining.capture_id NOT IN ({placeholders})
                             AND NOT EXISTS(SELECT 1 FROM event_captures ec
                                            WHERE ec.capture_id=remaining.capture_id AND ec.event_id=?))
                  AND EXISTS(SELECT 1 FROM burst_captures moving
                             WHERE moving.burst_id=b.id AND moving.capture_id IN ({placeholders})
                             AND NOT EXISTS(SELECT 1 FROM event_captures ec
                                            WHERE ec.capture_id=moving.capture_id AND ec.event_id=?))
                LIMIT 1""",
            (*ordered_ids, *ordered_ids, album_id, *ordered_ids, album_id),
        ).fetchone()
        if conflict is not None:
            raise AlbumConflictError("选择包含连拍候选的一部分，请选择完整候选，或先调整分组后再移动相册")
        connection.execute(
            f"DELETE FROM event_captures WHERE capture_id IN ({placeholders})", ordered_ids
        )
        next_sequence = connection.execute(
            "SELECT COALESCE(MAX(sequence_index), -1) + 1 FROM event_captures WHERE event_id=?",
            (album_id,),
        ).fetchone()[0]
        connection.executemany(
            "INSERT INTO event_captures(event_id, capture_id, sequence_index) VALUES (?, ?, ?)",
            (
                (album_id, capture_id, next_sequence + index)
                for index, capture_id in enumerate(ordered_ids)
            ),
        )
        # Imported companion files follow the selected photo family into its new album.
        connection.execute(
            f'''UPDATE album_files SET event_id=? WHERE file_id IN (
                SELECT companion.id FROM files companion JOIN files photo
                  ON companion.parent_relative=photo.parent_relative AND (
                    companion.stem=photo.stem COLLATE NOCASE OR
                    (companion.media_kind='other' AND companion.stem=photo.file_name COLLATE NOCASE))
                JOIN capture_files cf ON cf.file_id=photo.id WHERE cf.capture_id IN ({placeholders}))''',
            (album_id, *ordered_ids),
        )
        affected.add(album_id)
        for affected_id in affected:
            # Transfer complete burst candidates without rebuilding their similarity
            # groups or losing manual selection. Partial transfers are rejected above.
            connection.execute(
                """UPDATE bursts SET event_id=? WHERE event_id=?
                   AND EXISTS(SELECT 1 FROM burst_captures bc WHERE bc.burst_id=bursts.id)
                   AND NOT EXISTS(
                       SELECT 1 FROM burst_captures bc WHERE bc.burst_id=bursts.id
                       AND NOT EXISTS(SELECT 1 FROM event_captures ec
                                      WHERE ec.capture_id=bc.capture_id AND ec.event_id=?))""",
                (album_id, affected_id, album_id),
            )
            connection.execute("DELETE FROM event_sources WHERE event_id=?", (affected_id,))
            connection.execute(
                """INSERT INTO event_sources(event_id, parent_relative)
                   SELECT ?, c.parent_relative FROM event_captures ec
                   JOIN captures c ON c.id=ec.capture_id
                   WHERE ec.event_id=? GROUP BY c.parent_relative
                   UNION SELECT ?, f.parent_relative FROM album_files af
                   JOIN files f ON f.id=af.file_id WHERE af.event_id=?""",
                (affected_id, affected_id, affected_id, affected_id),
            )
            connection.execute(
                """UPDATE events SET
                       capture_count=(SELECT COUNT(*) FROM event_captures WHERE event_id=?),
                       start_at=(SELECT MIN(c.captured_at) FROM event_captures ec JOIN captures c ON c.id=ec.capture_id WHERE ec.event_id=?),
                       end_at=(SELECT MAX(c.captured_at) FROM event_captures ec JOIN captures c ON c.id=ec.capture_id WHERE ec.event_id=?),
                       status=CASE WHEN id=? THEN 'confirmed' ELSE status END,
                       updated_at=? WHERE id=?""",
                (affected_id, affected_id, affected_id, album_id, now, affected_id),
            )
            if affected_id != album_id:
                # Retain history; only hide exhausted, unconfirmed automatic suggestions.
                # User-created/confirmed empty albums may be intentional placeholders.
                connection.execute(
                    """UPDATE events SET status='archived' WHERE id=? AND status='proposed'
                       AND capture_count=0 AND event_key NOT LIKE 'manual-album:%'
                       AND json_extract(reason_json, '$.method') IN (
                           'directory_date_and_title', 'capture_date_and_source_title',
                           'source_directory_only')
                       AND NOT EXISTS(SELECT 1 FROM bursts WHERE event_id=events.id)
                       AND NOT EXISTS(SELECT 1 FROM event_equipment WHERE event_id=events.id)""",
                    (affected_id,),
                )
    return len(ordered_ids)
