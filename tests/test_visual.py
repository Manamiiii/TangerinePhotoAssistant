import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from PIL import Image

from tangerine_photo_assistant.database import connect
from tangerine_photo_assistant.grouping import (
    restore_similarity_grouping,
    save_manual_similarity_grouping,
    set_similarity_override,
)
from tangerine_photo_assistant.inventory import scan_library
from tangerine_photo_assistant.pairing import rebuild_captures
from tangerine_photo_assistant.queries.similarity import (
    query_similarity_group,
    query_similarity_groups,
)
from tangerine_photo_assistant.settings import Settings
from tangerine_photo_assistant.similarity_batch import low_risk_preview
from tangerine_photo_assistant.structure import consecutive_stems, plan_bursts, rebuild_structure
from tangerine_photo_assistant.visual import (
    analyze_visuals,
    build_visual_fingerprints,
    find_exact_duplicates,
    fingerprint_image,
    hamming_distance,
    rebuild_similarity_groups,
)


def settings_for(root: Path) -> Settings:
    originals = root / "originals"
    originals.mkdir()
    return Settings(
        originals=originals,
        workspace=root / "workspace",
        cache_root=root / "cache",
        cache_max_size_gb=40,
        offline_only=True,
        read_only=True,
        allow_move=False,
        allow_delete=False,
        allow_original_metadata_write=False,
        raw_extensions=(".raf",),
        exiftool=None,
        metadata_batch_size=8,
        burst_time_gap_seconds=3.0,
    )


def save_image(path: Path, color: tuple[int, int, int], accent: int = 0) -> None:
    image = Image.new("RGB", (64, 48), color)
    for x in range(8 + accent, 28 + accent):
        for y in range(10, 38):
            image.putpixel((x, y), (245, 245, 245))
    image.save(path, quality=95)


class VisualAnalysisTests(unittest.TestCase):
    def _catalog(self, rows):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        settings = settings_for(Path(temp.name))
        db = connect(settings.database_path)
        self.addCleanup(db.close)
        for album, stem, camera, timestamp in rows:
            folder = settings.originals / "MyPhoto" / "风光" / ("2026.8.6_" + album)
            folder.mkdir(parents=True, exist_ok=True)
            save_image(folder / (stem + ".JPG"), (20, 25, 30) if camera == "A" else (160, 180, 200))
        scan_library(db, settings)
        for _, stem, camera, timestamp in rows:
            db.execute(
                "UPDATE files SET captured_at=?, camera_model=? WHERE stem=?",
                (timestamp, camera, stem),
            )
        db.commit()
        rebuild_captures(db)
        rebuild_structure(db, 3.0)
        return settings, db

    def test_album_clock_corrects_order_and_bursts_without_changing_exif(self):
        from tangerine_photo_assistant.album_routes import ClockChange
        from tangerine_photo_assistant.camera_clock import update_offsets
        from tangerine_photo_assistant.queries.library import query_library_captures

        settings, db = self._catalog([
            ("活动", "A001", "A", "2026-08-06T10:00:00"),
            ("活动", "B070", "B", "2026-08-06T09:51:36"),
            ("其他", "C071", "B", "2026-08-06T09:51:37"),
        ])
        album = db.execute("""SELECT event_id FROM event_captures ec JOIN captures c
                             ON c.id=ec.capture_id WHERE c.stem='B070'""").fetchone()[0]
        def order(collapsed=False):
            return [r["stem"] for r in query_library_captures(
                settings.database_path, 5, 0, sort="oldest", collapse_groups=collapsed)["items"]]
        self.assertEqual(order(), ["B070", "C071", "A001"])
        change = ClockChange(model="B", seconds=505, previous=0)
        update_offsets(db, album, [change])
        with self.assertRaises(ValueError):
            update_offsets(db, album, [change])
        self.assertEqual(order(), ["C071", "A001", "B070"])
        self.assertEqual(order(True), order())
        self.assertEqual(query_library_captures(
            settings.database_path, 1, 1, sort="oldest", album_id=album)["items"][0]["stem"], "B070")
        self.assertEqual(analyze_visuals(db)["captures_in_similarity_groups"], 2)
        self.assertEqual(db.execute("SELECT MAX(offset_ms) FROM burst_captures").fetchone()[0], 1000)
        self.assertEqual(db.execute("SELECT captured_at FROM captures WHERE stem='B070'").fetchone()[0],
                         "2026-08-06T09:51:36")
        update_offsets(db, album, [ClockChange(model="B", seconds=0, previous=505)])
        self.assertEqual(order()[0], "B070")
        self.assertEqual(plan_bursts(db, 3.0), [])

    def test_timeline_prefix_preserves_camera_counter_and_rollover(self):
        self.assertTrue(consecutive_stems("00012_DSCF5040", "00014_DSCF5041"))
        self.assertTrue(consecutive_stems("00015_DSC_9999", "00016_DSC_0001"))
        self.assertFalse(consecutive_stems("00012_DSCF5040", "00013_DSCF5042"))
        self.assertFalse(consecutive_stems("00012_DSCF5040", "00013_DSC_5041"))
        self.assertFalse(consecutive_stems("00012_DSCF5040", "DSCF5041"))
        self.assertFalse(consecutive_stems("00012_trip5040", "00013_trip5041"))

    def test_full_visual_refresh_joins_existing_camera_sequences_and_preserves_edits(self):
        settings, db = self._catalog([
            ("航展", "DSC001", "A", "2026-08-06T09:00:00+08:00"),
            ("航展", "DSC002", "A", "2026-08-06T09:00:02+08:00"),
            ("航展", "IMG70", "B", "2026-08-06T09:00:01"),
            ("航展", "IMG71", "B", "2026-08-06T09:00:03"),
        ])
        self.assertEqual(db.execute("SELECT COUNT(*) FROM bursts").fetchone()[0], 1)
        # Simulate a catalog last analyzed with two separate bursts.
        with patch("tangerine_photo_assistant.visual.plan_bursts") as plan:
            event, _, captures = plan_bursts(db, 3.0)[0]
            plan.return_value = [(event, "A", captures[::2]), (event, "B", captures[1::2])]
            self.assertEqual(analyze_visuals(db)["similarity_groups"], 2)
        self.assertEqual(analyze_visuals(db, limit=1)["fingerprints_considered"], 1)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM bursts").fetchone()[0], 2)
        result = analyze_visuals(db)
        self.assertEqual(result["captures_in_similarity_groups"], 4)
        self.assertEqual(result["recommended_picks"], 0)
        group = query_similarity_groups(settings.database_path, 20, 0)["items"][0]
        self.assertEqual(group["multi_camera"], 1)
        items = query_similarity_group(settings.database_path, group["id"])["items"]
        self.assertEqual([i["camera_model"] for i in items], ["A", "B", "A", "B"])
        ids = [i["capture_id"] for i in items]
        self.assertEqual([r[0] for r in db.execute(
            "SELECT offset_ms FROM burst_captures ORDER BY sequence_index"
        )], [0, 1000, 2000, 3000])
        db.execute("""INSERT INTO capture_reviews(capture_id, user_rating, user_pick, updated_at)
                      VALUES (?, 5, 1, 'now')""", (ids[0],))
        db.commit()
        save_manual_similarity_grouping(db, group["id"], [ids[:2]], ids[2:])
        self.assertEqual(analyze_visuals(db)["captures_in_similarity_groups"], 2)
        self.assertEqual([r[0] for r in db.execute(
            "SELECT capture_id FROM similarity_group_captures ORDER BY sequence_index"
        )], ids[:2])
        restore_similarity_grouping(db, ids[0])
        self.assertEqual(analyze_visuals(db)["captures_in_similarity_groups"], 4)
        self.assertEqual(tuple(db.execute(
            "SELECT user_rating,user_pick FROM capture_reviews WHERE capture_id=?", (ids[0],)
        ).fetchone()), (5, 1))
        set_similarity_override(db, ids[2], "split_before")
        self.assertEqual(analyze_visuals(db)["similarity_groups"], 2)
        self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())

    def test_cross_camera_time_boundaries_and_unknown_models(self):
        _, db = self._catalog([
            ("航展", "left", "A", "2026-08-06T09:00:00"),
            ("航展", "right", "B", "2026-08-06T09:00:03"),
            ("航展", "late", "A", "2026-08-06T09:00:06.001"),
            ("航展", "unknown", None, "2026-08-06T09:00:06.001"),
            ("另场", "different", "B", "2026-08-06T09:00:06.001"),
            ("航展", "midnight", "A", "2026-08-06T23:59:59"),
            ("航展", "tomorrow", "B", "2026-08-07T00:00:00"),
            ("航展", "A01", "A", "2026-08-07T10:00:00"),
            ("航展", "A04", "A", "2026-08-07T10:00:01"),
        ])
        self.assertEqual(analyze_visuals(db)["captures_in_similarity_groups"], 2)
        self.assertEqual([r[0] for r in db.execute(
            """SELECT stem FROM captures JOIN burst_captures ON capture_id=id ORDER BY sequence_index"""
        )], ["left", "right"])
        self.assertEqual(analyze_visuals(db, burst_time_gap_seconds=2)["candidate_bursts"], 0)

    def test_simultaneous_shots_span_number_gaps_but_do_not_force_same_camera_tail(self):
        _, db = self._catalog([
            ("航展", "A01", "A", "2026-08-06T09:00:00"),
            ("航展", "A08", "A", "2026-08-06T09:00:00"),
            ("航展", "B01", "B", "2026-08-06T09:00:00"),
            ("航展", "B09", "B", "2026-08-06T09:00:01"),
            ("航展", "B10", "B", "2026-08-06T09:00:04"),
        ])
        build_visual_fingerprints(db)
        db.execute("""UPDATE visual_fingerprints SET mean_r=0, mean_g=0, mean_b=0
                      WHERE capture_id=(SELECT id FROM captures WHERE stem='B10')""")
        db.commit()
        self.assertEqual(rebuild_similarity_groups(db)["captures_in_similarity_groups"], 4)
        db.execute("""UPDATE visual_fingerprints SET dhash64=NULL
                      WHERE capture_id=(SELECT id FROM captures WHERE stem='B01')""")
        db.commit()
        self.assertEqual(rebuild_similarity_groups(db)["captures_in_similarity_groups"], 0)

    def test_failed_publication_preserves_old_groups_and_multicam_is_not_auto_picked(self):
        settings, db = self._catalog([
            ("航展", "A01", "A", "2026-08-06T09:00:00"),
            ("航展", "B01", "B", "2026-08-06T09:00:02"),
        ])
        db.execute("""INSERT INTO quality_metrics(capture_id,source_file_id,algorithm_version,
                      technical_score,issue_json,size_bytes,modified_ns,computed_at)
                      SELECT capture_id,file_id,'test',100-10*capture_id,'[]',1,1,'now'
                      FROM capture_files""")
        db.commit()
        analyze_visuals(db)
        db.execute("UPDATE similarity_groups SET max_adjacent_hamming=0")
        db.commit()
        self.assertEqual(query_similarity_groups(settings.database_path, 20, 0)["items"][0][
            "confidence_level"
        ], "low")
        self.assertEqual(low_risk_preview(db)["group_count"], 0)
        with patch("tangerine_photo_assistant.visual.rebuild_similarity_groups",
                   side_effect=RuntimeError("interrupted")), self.assertRaisesRegex(RuntimeError, "interrupted"):
            analyze_visuals(db, burst_time_gap_seconds=1)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM burst_captures").fetchone()[0], 2)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM similarity_group_captures").fetchone()[0], 2)

    def test_new_unpaired_camera_shots_are_discovered_without_reimport(self):
        _, db = self._catalog([
            ("航展", "left", "A", "2026-08-06T09:00:00.125"),
            ("航展", "right", "B", "2026-08-06T09:00:00.625"),
        ])
        db.execute("DELETE FROM bursts")
        db.commit()
        self.assertEqual(analyze_visuals(db, limit=1)["fingerprints_considered"], 0)
        self.assertEqual(analyze_visuals(db, burst_time_gap_seconds=0.49)["candidate_bursts"], 0)
        result = analyze_visuals(db, burst_time_gap_seconds=0.5)
        self.assertEqual(result["fingerprints_updated"], 2)
        self.assertEqual(result["similarity_groups"], 1)
        self.assertEqual(db.execute("SELECT MAX(offset_ms) FROM burst_captures").fetchone()[0], 500)

    def test_fingerprint_is_stable_and_distinguishes_changed_composition(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            first = root / "first.jpg"
            copy = root / "copy.jpg"
            changed = root / "changed.jpg"
            save_image(first, (20, 30, 40))
            copy.write_bytes(first.read_bytes())
            save_image(changed, (20, 30, 40), accent=25)
            left = fingerprint_image(first)
            self.assertEqual(left, fingerprint_image(copy))
            self.assertGreater(hamming_distance(left.dhash64, fingerprint_image(changed).dhash64), 0)

    def test_duplicates_and_burst_similarity_are_persisted(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            settings = settings_for(root)
            first_dir = settings.originals / "MyPhoto" / "宝贝" / "2026.8.6_测试"
            second_dir = settings.originals / "MyPhoto" / "风光" / "2026.8.6_测试"
            first_dir.mkdir(parents=True)
            second_dir.mkdir(parents=True)
            for index, accent in enumerate((0, 1, 2), 1):
                save_image(first_dir / f"DSCF{index:04d}.JPG", (30, 80, 120), accent)
            duplicate = first_dir / "DSCF0001.JPG"
            (second_dir / "DSCF0001.JPG").write_bytes(duplicate.read_bytes())

            connection = connect(settings.database_path)
            scan_library(connection, settings)
            for index in range(1, 4):
                connection.execute(
                    "UPDATE files SET captured_at = ? WHERE parent_relative LIKE ? AND stem = ?",
                    (f"2026-08-06T10:00:0{index}", "%宝贝%", f"DSCF{index:04d}"),
                )
            connection.commit()
            rebuild_captures(connection)
            rebuild_structure(connection, settings.burst_time_gap_seconds)

            duplicate_result = find_exact_duplicates(connection)
            fingerprint_result = build_visual_fingerprints(connection)
            similarity_result = rebuild_similarity_groups(connection)

            self.assertEqual(duplicate_result["duplicate_groups"], 1)
            self.assertEqual(duplicate_result["duplicate_files"], 2)
            self.assertEqual(fingerprint_result["fingerprint_errors"], 0)
            self.assertGreaterEqual(similarity_result["similarity_groups"], 1)
            ordered_capture_ids = [
                row[0] for row in connection.execute(
                    "SELECT capture_id FROM similarity_group_captures ORDER BY sequence_index"
                )
            ]
            middle_capture_id = ordered_capture_ids[1]
            connection.execute(
                """INSERT INTO similarity_group_overrides(
                       capture_id, action, created_at, updated_at
                   ) VALUES (?, 'split_before', 'now', 'now')""",
                (middle_capture_id,),
            )
            connection.commit()
            split_result = rebuild_similarity_groups(connection)
            self.assertEqual(split_result["similarity_groups"], 1)
            split_members = [
                row[0] for row in connection.execute(
                    "SELECT capture_id FROM similarity_group_captures ORDER BY sequence_index"
                )
            ]
            self.assertEqual(split_members, ordered_capture_ids[1:])
            connection.execute(
                "UPDATE similarity_group_overrides SET action='exclude' WHERE capture_id=?",
                (middle_capture_id,),
            )
            connection.commit()
            excluded_result = rebuild_similarity_groups(connection)
            self.assertEqual(excluded_result["similarity_groups"], 0)
            connection.execute(
                "DELETE FROM similarity_group_overrides WHERE capture_id=?",
                (middle_capture_id,),
            )
            connection.commit()
            restored_result = rebuild_similarity_groups(connection)
            self.assertEqual(restored_result["similarity_groups"], 1)
            connection.executemany(
                """INSERT INTO similarity_group_overrides(
                       capture_id, action, created_at, updated_at,
                       manual_batch_key, manual_group_key
                   ) VALUES (?, 'split_before', 'now', 'now', 'manual:test', 'manual:test:a')""",
                [(ordered_capture_ids[0],), (ordered_capture_ids[2],)],
            )
            connection.execute(
                """INSERT INTO similarity_group_overrides(
                       capture_id, action, created_at, updated_at, manual_batch_key
                   ) VALUES (?, 'exclude', 'now', 'now', 'manual:test')""",
                (ordered_capture_ids[1],),
            )
            connection.commit()
            manual_result = rebuild_similarity_groups(connection)
            self.assertEqual(manual_result["similarity_groups"], 1)
            manual_members = [
                row[0] for row in connection.execute(
                    "SELECT capture_id FROM similarity_group_captures ORDER BY sequence_index"
                )
            ]
            self.assertEqual(manual_members, [ordered_capture_ids[0], ordered_capture_ids[2]])
            connection.execute(
                "DELETE FROM similarity_group_overrides WHERE manual_batch_key='manual:test'"
            )
            connection.commit()
            self.assertEqual(rebuild_similarity_groups(connection)["similarity_groups"], 1)
            event_ids = {
                row[0] for row in connection.execute("SELECT id FROM events")
            }
            burst_ids = {
                row[0] for row in connection.execute("SELECT id FROM bursts")
            }
            similarity_ids = {
                row[0] for row in connection.execute("SELECT id FROM similarity_groups")
            }
            capture_id = connection.execute(
                "SELECT id FROM captures ORDER BY id LIMIT 1"
            ).fetchone()[0]
            connection.execute(
                """INSERT INTO capture_reviews(
                       capture_id, user_rating, user_pick, user_reject, updated_at
                   ) VALUES (?, 5, 1, 0, 'now')""",
                (capture_id,),
            )
            connection.commit()

            rebuild_captures(connection)
            rebuild_structure(connection, settings.burst_time_gap_seconds)

            self.assertEqual(
                event_ids, {row[0] for row in connection.execute("SELECT id FROM events")}
            )
            self.assertEqual(
                burst_ids, {row[0] for row in connection.execute("SELECT id FROM bursts")}
            )
            self.assertEqual(
                similarity_ids,
                {row[0] for row in connection.execute("SELECT id FROM similarity_groups")},
            )
            self.assertEqual(
                connection.execute(
                    "SELECT user_rating FROM capture_reviews WHERE capture_id=?", (capture_id,)
                ).fetchone()[0],
                5,
            )
            connection.close()


if __name__ == "__main__":
    unittest.main()
