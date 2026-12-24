import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock

from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_webapp import settings_for

from tangerine_photo_assistant.album_routes import create_album_router
from tangerine_photo_assistant.albums import assign_captures_to_album, create_album
from tangerine_photo_assistant.database import connect, connect_readonly
from tangerine_photo_assistant.inventory import scan_library
from tangerine_photo_assistant.pairing import rebuild_captures
from tangerine_photo_assistant.queries.library import query_library_captures, query_library_filters


class CollectionTests(unittest.TestCase):
    def test_upgrade_membership_pagination_and_dissolve(self):
        with TemporaryDirectory() as directory:
            settings = settings_for(Path(directory))
            path = settings.database_path
            with closing(connect(path)) as db:
                for i in range(3):
                    (settings.originals / f"sample{i}.jpg").write_bytes(b"jpeg")
                    (settings.originals / f"sample{i}.raf").write_bytes(b"raw")
                scan_library(db, settings)
                rebuild_captures(db)
                ids = [create_album(db, name, "日常")["id"] for name in ("a", "b", "c")]
                for i, album in enumerate(ids, 1):
                    assign_captures_to_album(db, album, [i])
                db.execute("DROP TABLE album_collection_members")
                db.execute("DROP TABLE album_collections")
                db.execute("UPDATE schema_info SET version=36")
                db.commit()
            connect(path).close()
            backup, = settings.workspace.rglob("*-from36-*.sqlite3")
            with closing(connect_readonly(backup)) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM event_captures").fetchone()[0], 3)
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            app = FastAPI()
            app.include_router(create_album_router(lambda: settings, Mock()))
            url = "/api/album-collections"
            with TestClient(app) as client:
                body = {"name": "trip", "album_ids": ids[:2]}
                result = client.post(url, json=body)
                self.assertEqual(result.status_code, 201, result.text)
                group = result.json()["id"]
                item = f"{url}/{group}"
                listing = [client.get(f"/api/albums?limit=1&offset={offset}&collection_id={group}").json()
                           for offset in (0, 1)]
                self.assertEqual(listing[0]["count"], 2)
                self.assertEqual({p["items"][0]["id"] for p in listing}, set(ids[:2]))
                single = query_library_captures(path, 12, 0, capture_id=2)
                self.assertEqual([photo["id"] for photo in single["items"]], [2])
                self.assertEqual(client.post(url, json={**body, "name": "other"}).status_code, 409)
                self.assertEqual(len(query_library_filters(path)["collections"]), 1)
                for folded in (False, True):
                    trace = []
                    pages = [query_library_captures(
                        path, 1, offset, collection_id=group, collapse_groups=folded,
                        trace=trace.append,
                    ) for offset in (0, 1)]
                    self.assertEqual({p["items"][0]["album_id"] for p in pages}, set(ids[:2]))
                    self.assertEqual(pages[0]["count"], 2)
                    self.assertEqual([p["items"][0]["size_bytes"] for p in pages], [7, 7])
                    self.assertTrue(any("CROSS JOIN files member_file" in sql for sql in trace))
                with self.assertRaises(ValueError):
                    query_library_captures(path, 10, 0, album_id=ids[0], collection_id=group)
                invalid = {"name": "changed", "revision": 1, "album_ids": [ids[2], 99999]}
                self.assertEqual(client.put(item, json=invalid).status_code, 422)
                self.assertEqual(query_library_captures(path, 10, 0, collection_id=group)["count"], 2)
                edit = {**invalid, "album_ids": [ids[2]]}
                self.assertEqual(client.put(item, json=edit).status_code, 200)
                self.assertEqual(client.put(item, json=edit).status_code, 409)
                self.assertEqual(client.delete(item + "?revision=1").status_code, 409)
                self.assertEqual(query_library_captures(path, 10, 0, collection_id=group)["count"], 1)
                self.assertEqual(client.delete(item + "?revision=2").status_code, 200)
                self.assertEqual(query_library_captures(path, 10, 0, collection_id=group)["count"], 0)
                self.assertEqual(query_library_captures(path, 10, 0)["count"], 3)
                self.assertEqual(len(query_library_filters(path)["albums"]), 3)
