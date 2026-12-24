from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from ..database import connect_readonly


def query_albums(
    database_path: Path, limit: int, offset: int, pending_album_id: int | None = None,
    collection_id: int | None = None,
) -> dict[str, Any]:
    connection = connect_readonly(database_path)
    try:
        scope = "e.status != 'archived'"
        params = ()
        if collection_id is not None:
            scope += " AND e.id IN (SELECT event_id FROM album_collection_members WHERE collection_id=?)"
            params = (collection_id,)
        total = connection.execute(f"SELECT COUNT(*) FROM events e WHERE {scope}", params).fetchone()[0]
        # file_id is NOT NULL. Build a membership list once instead of scanning
        # the capture-first primary key for every file of every album.
        rows = connection.execute(
            f"""
            SELECT
                e.id, e.proposed_name, e.category, e.date_label, e.start_at, e.end_at,
                e.capture_count, e.status, e.confidence, e.reason_json,
                (SELECT COUNT(*) FROM album_files af WHERE af.event_id=e.id
                 AND af.file_id NOT IN (SELECT file_id FROM capture_files)) AS attachment_count,
                (SELECT COUNT(*) FROM album_files af JOIN files f ON f.id=af.file_id
                 WHERE af.event_id=e.id AND REPLACE(f.relative_path,char(92),'/') LIKE '待整理/%'
                 AND af.file_id NOT IN (SELECT file_id FROM capture_files)) AS inbox_attachment_count,
                COUNT(DISTINCT es.parent_relative) AS source_count,
                COUNT(DISTINCT b.id) AS burst_count,
                COALESCE(MAX(b.capture_count), 0) AS largest_burst,
                (SELECT COUNT(*) FROM event_equipment ee
                 WHERE ee.event_id=e.id AND ee.equipment_kind='accessory') AS equipment_count,
                (SELECT COUNT(*) FROM event_captures ec JOIN captures c ON c.id=ec.capture_id
                 WHERE ec.event_id=e.id AND (
                     REPLACE(c.parent_relative, char(92), '/') LIKE '待整理/%'
                     OR c.parent_relative='待整理')) AS inbox_capture_count
            FROM events e
            LEFT JOIN event_sources es ON es.event_id = e.id
            LEFT JOIN bursts b ON b.event_id = e.id
            WHERE {scope}
            GROUP BY e.id
            ORDER BY e.start_at IS NULL, e.start_at DESC, e.id DESC
            LIMIT ? OFFSET ?
            """,
            (*params, limit, offset),
        ).fetchall()
        items: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            item['archive_state'] = (
                'pending' if row['id'] == pending_album_id else
                'empty' if not row['capture_count'] and not row['attachment_count'] else
                'filed' if not row['inbox_capture_count'] and not row['inbox_attachment_count'] else
                'inbox' if row['inbox_capture_count'] + row['inbox_attachment_count'] == row['capture_count'] + row['attachment_count'] else 'mixed'
            )
            item["reason"] = json.loads(item.pop("reason_json"))
            item["sources"] = [
                source[0]
                for source in connection.execute(
                    """
                    SELECT parent_relative FROM event_sources
                    WHERE event_id = ? ORDER BY parent_relative
                    """,
                    (row["id"],),
                )
            ]
            item["equipment_keys"] = [
                equipment[0]
                for equipment in connection.execute(
                    """SELECT equipment_key FROM event_equipment
                       WHERE event_id=? AND equipment_kind='accessory'
                       ORDER BY equipment_key""",
                    (row["id"],),
                )
            ]
            items.append(item)
        return {"count": total, "limit": limit, "offset": offset, "items": items}
    finally:
        connection.close()
