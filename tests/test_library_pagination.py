import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from tangerine_photo_assistant.large_library_benchmark import generate_synthetic_catalog
from tangerine_photo_assistant.queries.library import album_selection_index, query_library_captures


class LibraryPaginationTests(unittest.TestCase):
    def test_resume_finds_exact_page_even_for_hidden_group_members(self):
        with TemporaryDirectory() as temporary:
            path = Path(temporary) / "catalog.sqlite3"
            generate_synthetic_catalog(path, 150)
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("UPDATE event_captures SET event_id=1 WHERE capture_id IN (1,2,3)")
            index = album_selection_index(path, 1)
            self.assertEqual(len(index["ids"]), 33)
            self.assertNotEqual(index["scope"], album_selection_index(path, 2)["scope"])
            for sort in ("oldest", "name", "newest", "rating"):
                for folded in (True, False):
                    query = {"album_id": 1, "sort": sort, "collapse_groups": folded, "search": "IMG"}
                    all_rows = query_library_captures(path, 100, 0, **query)["items"]
                    for wanted in (1, 2, 3, 145):
                        rank = next(i for i, row in enumerate(all_rows) if wanted in row["selection_capture_ids"])
                        start = rank // 4 * 4
                        page = query_library_captures(path, 4, 500, locate_id=wanted, **query)
                        self.assertEqual(page["offset"], start)
                        self.assertEqual(page["items"], all_rows[start:start+4])
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("UPDATE events SET proposed_name='renamed' WHERE id=1")
                db.execute("DELETE FROM event_captures WHERE capture_id=1")
            updated = album_selection_index(path, 1)
            self.assertEqual(index["scope"], updated["scope"])
            self.assertNotIn(1, updated["ids"])
            page = query_library_captures(path, 5, 500, album_id=1, locate_id=1)
            self.assertEqual(page["offset"], 30)
            self.assertEqual(len(page["items"]), 2)
            self.assertEqual(query_library_captures(
                path, 5, 500, album_id=1, locate_id=2, search="no such photo"
            )["offset"], 0)
            with self.assertRaises(ValueError):
                query_library_captures(path, 5, 0, locate_id=2)
            with self.assertRaises(ValueError):
                album_selection_index(path, 999)

    def test_equal_rating_and_time_have_stable_id_order(self):
        with TemporaryDirectory() as temporary:
            database = Path(temporary) / "catalog.sqlite3"
            generate_synthetic_catalog(database, 100)
            with closing(sqlite3.connect(database)) as connection, connection:
                connection.execute("UPDATE captures SET captured_at='2026-01-01'")
                connection.execute("DELETE FROM capture_reviews")
                expected = [row[0] for row in connection.execute("SELECT id FROM captures ORDER BY id DESC")]
            actual = []
            for offset in range(0, len(expected), 7):
                page = query_library_captures(database, 7, offset, sort="rating")
                actual.extend(item["id"] for item in page["items"])
            self.assertEqual(actual, expected)

    def test_page_hydration_preserves_order_filters_counts_and_fields(self):
        with TemporaryDirectory() as temporary:
            database = Path(temporary) / "catalog.sqlite3"
            generate_synthetic_catalog(database, 200)
            with closing(sqlite3.connect(database)) as connection, connection:
                connection.execute("UPDATE files SET present=0 WHERE id%17=0")
                connection.execute("UPDATE captures SET captured_at=NULL WHERE id%11=0")
            for sort in ("newest", "oldest", "name", "rating"):
                for filters in ({}, {"album_id": 1}, {"model_problem": "噪点"},
                                {"rating": 4}, {"quality": "low"},
                                {"search": "IMG_00000"}, {"selection": "picked"}):
                    with self.subTest(sort=sort, filters=filters):
                        whole = query_library_captures(database, 300, 0, sort=sort, **filters)
                        for offset in (0, 7, max(0, whole["count"]-4), whole["count"]+1):
                            page = query_library_captures(database, 7, offset, sort=sort, **filters)
                            self.assertEqual(page["count"], whole["count"])
                            self.assertEqual(page["items"], whole["items"][offset:offset+7])


if __name__ == "__main__":
    unittest.main()
