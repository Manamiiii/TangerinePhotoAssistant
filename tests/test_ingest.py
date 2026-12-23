import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from threading import Event
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from tangerine_photo_assistant import album_archive, ingest
from tangerine_photo_assistant.database import connect
from tangerine_photo_assistant.inventory import scan_library
from tangerine_photo_assistant.queries.albums import query_albums
from tangerine_photo_assistant.settings import Settings, write_safe_config
from tangerine_photo_assistant.webapp import ScanTaskManager, create_app


class ImportTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.source = self.root / 'card'
        self.source.mkdir()
        self.photos = self.root / 'photos'
        self.photos.mkdir()
        self.config = self.root / 'config.toml'
        write_safe_config(self.config, self.photos, self.root / 'workspace', self.root / 'cache')
        self.settings = Settings.load(self.config)
        self.db = connect(self.settings.database_path)
        self.addCleanup(self.db.close)
        Image.new('RGB', (12, 12), 'red').save(self.source / 'A.JPG')
        (self.source / 'A.RAF').write_bytes(b'fake-raw')
        (self.source / 'A.xmp').write_bytes(b'<original-sidecar/>')
        (self.source / 'B.MOV').write_bytes(b'video-original')
        (self.source / 'B.LRF').write_bytes(b'preview-original')
        (self.source / 'ignore.exe').write_bytes(b'never-copy')

    def preview(self, source=None):
        job = ingest.new_job(self.db, self.settings, str(source or self.source))
        ingest.inspect(self.db, self.settings, job, lambda *_: None)
        return job

    def copy_index(self, job, album_id=None):
        ingest.prepare(self.db, self.settings, job, album_id, 'Test album', '日常')
        ingest.copy_files(self.db, self.settings, job, lambda *_: None)
        ingest.index_files(self.db, self.settings, job, lambda *_: None)

    def test_complete_flow_preserves_sources_and_archives_video_sidecars(self):
        original = {p.name:p.read_bytes() for p in self.source.iterdir()}
        unrelated = self.photos / '待整理' / 'other' / 'untouched.JPG'
        unrelated.parent.mkdir(parents=True)
        Image.new('RGB', (16,16), 'blue').save(unrelated)
        job = self.preview()
        self.assertEqual(job['ignored'], ['ignore.exe'])
        self.copy_index(job)
        self.assertEqual(job['capture_count'], 1)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM files').fetchone()[0], 5)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM album_files').fetchone()[0], 5)
        plan = album_archive.preview(self.db, self.settings, job['album_id'])
        self.assertEqual(plan['attachment_count'], 3)
        album_archive.prepare(self.db,self.settings,plan['id'],'归档 Test album')
        album_archive.execute(self.db,self.settings,plan,lambda *_:None)
        self.assertEqual(original, {p.name:p.read_bytes() for p in self.source.iterdir()})
        for item in plan['items']:
            self.assertFalse(Path(item['source']).exists())
            self.assertEqual(Path(item['target']).read_bytes(), original[Path(item['target']).name])
        self.assertTrue(unrelated.exists())
        self.assertEqual(query_albums(self.settings.database_path,20,0)['items'][0]['archive_state'],'filed')
        self.assertEqual(self.db.execute('PRAGMA foreign_key_check').fetchall(),[])

    def test_selected_jpegs_use_external_raw_and_keep_folder_albums(self):
        selected = self.root / 'selected'
        for folder, name in [('Day/A','00001_X'), ('Day/B','Y')]:
            (selected / folder).mkdir(parents=True)
            Image.new('RGB',(8,8)).save(selected / folder / (name+'.JPG'))
        raw = self.source/'series'/'00001_X.RAF'
        raw.parent.mkdir()
        raw.write_bytes(b'unique')
        (self.source/'Y.RAF').write_bytes(b'one')
        (raw.parent/'Y.NEF').write_bytes(b'two')
        job = ingest.new_job(self.db, self.settings, str(selected), str(self.source), True)
        ingest.inspect(self.db, self.settings, job, lambda *_: None)
        self.assertEqual((job['matched_raw'],job['ambiguous_raw']), (1,1))
        self.assertEqual(len(job['items']),3)
        self.assertFalse((selected/'Day/A/00001_X.RAF').exists())
        self.copy_index(job)
        self.assertEqual(raw.read_bytes(), b'unique')
        self.assertEqual(job['capture_count'], 2)
        for key, folder in job['folders'].items():
            plan = album_archive.preview(self.db, self.settings, folder['id'])
            self.assertEqual(plan['capture_count'], 1)
            self.assertEqual(plan['file_count'], 2 if key.endswith('A') else 1)
        again = ingest.new_job(self.db, self.settings, str(selected), str(self.source), True)
        ingest.inspect(self.db, self.settings, again, lambda *_: None)
        self.assertEqual(again['folders'], {})
        self.assertEqual(again['duplicate_count'], 3)

    def test_pair_report_is_complete_read_only_and_excludes_absolute_paths(self):
        selected = self.root / "picks"
        selected.mkdir()
        for i in range(42):
            Image.new("RGB", (8, 8)).save(selected / f"pick{i}.jpg")
        (self.source / "pick0.NEF").write_bytes(b"raw")
        (self.source / "pick1.NEF").write_bytes(b"candidate1")
        (self.source / "pick1.RAF").write_bytes(b"candidate2")
        job = ingest.new_job(self.db, self.settings, str(selected), str(self.source))
        ingest.inspect(self.db, self.settings, job, lambda *_: None)
        with TestClient(create_app(self.config), base_url="http://127.0.0.1") as client:
            response = client.get(f'/api/imports/{job["id"]}/pairing.txt')
            self.assertEqual(response.status_code, 200)
            self.assertIn("attachment", response.headers["content-disposition"])
            self.assertNotIn(str(self.root), response.text)
            self.assertIn("仅文件名匹配", response.text)
            self.assertIn("pick1.RAF", response.text)
            self.assertIn("pick1.NEF", response.text)
            self.assertIn("pick41.jpg", response.text)
            self.assertEqual(response.text.count("未找到 RAW"), 40)
            self.assertEqual(ingest.load(self.db, job["id"]), job)
            self.assertEqual(len(list(selected.iterdir())), 42)

    def test_reused_number_must_match_the_jpeg_beside_the_raw(self):
        selected = self.root / "picked"
        selected.mkdir()
        pick = selected / "A.JPG"
        Image.new("RGB", (12, 12), "blue").save(pick)

        def check():
            job = ingest.new_job(self.db, self.settings, str(selected), str(self.source))
            ingest.inspect(self.db, self.settings, job, lambda *_: None)
            return job

        rejected = check()
        self.assertEqual(rejected["ambiguous_raw"], 1)
        self.assertEqual(len(rejected["items"]), 1)
        pick.write_bytes((self.source / "A.JPG").read_bytes())
        paired = check()
        self.assertEqual(paired["matched_raw"], 1)
        self.assertEqual(paired["filename_only"], 0)

    def test_pool_cannot_be_library_and_cannot_import_unselected_files(self):
        with self.assertRaises(ValueError):
            ingest.new_job(self.db, self.settings, str(self.source), str(self.photos))
        selected = self.source/'picked'
        selected.mkdir()
        Image.new('RGB',(8,8)).save(selected/'unknown.jpg')
        job = ingest.new_job(self.db, self.settings, str(selected), str(self.source))
        ingest.inspect(self.db, self.settings, job, lambda *_: None)
        self.assertEqual(job['missing_raw'],1)
        self.assertEqual(len(job['items']),1)

    def test_large_manifest_groups_companions_even_when_listed_apart(self):
        files = [{'relative': f'{i}.{ext}', 'duplicate_path': None}
                 for ext in ('jpg', 'nef') for i in range(11139)]
        ordered, count = ingest._plan_batches(files, {'.jpg', '.nef'})
        self.assertEqual(count, 3)
        self.assertEqual([sum(i['batch'] == n for i in ordered) for n in (1, 2, 3)],
                         [10000, 10000, 2278])
        for a, b in zip(ordered[::2], ordered[1::2], strict=True):
            self.assertEqual(a['batch'], b['batch'])
            self.assertEqual(a['relative'][:-4], b['relative'][:-4])

    def test_split_keeps_companions_and_resumes_from_persisted_receipts(self):
        (self.source/'A.JPG.xmp').write_bytes(b'sidecar')
        with patch.object(ingest, 'BATCH_FILES', 4):
            job = self.preview()
        self.assertEqual(job['batch_count'], 2)
        self.assertEqual([i['batch'] for i in job['items']], [1,1,1,1,2,2])
        self.assertEqual(job['required_bytes'], 2*job['total_bytes'])
        ingest.prepare(self.db,self.settings,job,None,'Split','日常')

        def stop(index, total, phase, done, size):
            if index == 4 and '复制校验' in phase:
                raise OSError('interrupted')

        with self.assertRaisesRegex(OSError,'interrupted'):
            ingest.copy_files(self.db,self.settings,job,stop)
        job = ingest.load(self.db,job['id'])
        first = Path(job['items'][0]['target'])
        stamp = first.stat().st_ino
        self.assertFalse(Path(job['items'][4]['target']).exists())
        ingest.copy_files(self.db,self.settings,job,lambda *_:None)
        self.assertEqual(first.stat().st_ino,stamp)
        ingest.index_files(self.db,self.settings,job,lambda *_:None)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM import_checkpoints').fetchone()[0],0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM scan_runs').fetchone()[0],2)
        self.assertEqual(job['file_count'],6)

    def test_resume_rechecks_source_even_if_its_size_and_timestamp_are_unchanged(self):
        job = self.preview()
        ingest.prepare(self.db, self.settings, job, None, "Recover", "日常")

        def stop(index, total, phase, done, size):
            if index == 1 and "复制校验" in phase:
                raise OSError("interrupted")

        with self.assertRaises(OSError):
            ingest.copy_files(self.db, self.settings, job, stop)
        job = ingest.load(self.db, job["id"])
        item = job["items"][0]
        source = Path(item["source"])
        original = source.read_bytes()
        source.write_bytes(b"!" * len(original))
        os.utime(source, ns=(item["mtime"], item["mtime"]))
        with self.assertRaisesRegex(ValueError, "来源内容变化"):
            ingest.copy_files(self.db, self.settings, job, lambda *_: None)
        self.assertEqual(Path(item["target"]).read_bytes(), original)

    def test_partial_file_checkpoint_and_changed_copy_conflict(self):
        job = self.preview()
        ingest.prepare(self.db,self.settings,job,None,'Retry','日常')
        with self.assertRaises(OSError):
            ingest.copy_files(self.db,self.settings,job,lambda *_: (_ for _ in ()).throw(OSError()))
        job = ingest.load(self.db,job['id'])
        ingest.copy_files(self.db,self.settings,job,lambda *_:None)
        target = Path(job['items'][0]['target'])
        target.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, '目标冲突'):
            ingest.copy_files(self.db,self.settings,job,lambda *_:None)
        self.assertEqual(target.read_bytes(),b'changed')

    def test_schema37_upgrade_keeps_existing_job_and_verified_backup(self):
        job = self.preview()
        self.db.executescript("""DROP TABLE import_checkpoints; DROP TABLE camera_offsets;
                                  UPDATE schema_info SET version=37;""")
        upgraded = connect(self.settings.database_path)
        self.addCleanup(upgraded.close)
        self.assertEqual(ingest.load(upgraded, job['id']),job)
        self.assertEqual(upgraded.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
        self.assertEqual(upgraded.execute('PRAGMA foreign_key_check').fetchall(), [])
        self.assertEqual(len(list(self.settings.workspace.rglob('*pre-schema38-from37*'))),1)

    def test_duplicate_family_does_not_split_pair_and_reimport_skips(self):
        job = self.preview(); self.copy_index(job)
        again = self.preview()
        self.assertEqual(again['duplicate_count'],5)
        with self.assertRaises(ValueError):
            ingest.prepare(self.db,self.settings,again,None,'Other','日常')
        (self.source/'A.RAF').write_bytes(b'new RAW content')
        changed = self.preview()
        self.assertEqual(changed['duplicate_count'],2)
        self.assertTrue(all(not i['skip'] for i in changed['items'] if Path(i['source']).stem=='A'))

    def test_changed_source_and_foreign_target_block_and_resume(self):
        job=self.preview()
        ingest.prepare(self.db,self.settings,job,None,'Test album','日常')
        item=job['items'][0]; target=Path(item['target']);target.parent.mkdir(parents=True)
        target.write_bytes(b'foreign')
        with self.assertRaisesRegex(ValueError,'目标冲突'):
            ingest.copy_files(self.db,self.settings,job,lambda *_:None)
        self.assertEqual(target.read_bytes(),b'foreign')
        target.unlink()
        original=Path(item['source']).read_bytes()
        Path(item['source']).write_bytes(b'changed')
        with self.assertRaises(ValueError):
            ingest.copy_files(self.db,self.settings,job,lambda *_:None)
        Path(item['source']).write_bytes(original)
        import os
        os.utime(item['source'],ns=(item['mtime'],item['mtime']))
        ingest.copy_files(self.db,self.settings,job,lambda *_:None)
        restored=ingest.load(self.db,job['id'])
        ingest.index_files(self.db,self.settings,restored,lambda *_:None)
        count=self.db.execute('SELECT COUNT(*) FROM captures').fetchone()[0]
        ingest.index_files(self.db,self.settings,restored,lambda *_:None)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM captures').fetchone()[0],count)

    def test_inbox_batch_can_be_adopted_without_copying(self):
        inbox=self.photos/'待整理'/'video-batch';inbox.mkdir(parents=True)
        (inbox/'clip.MOV').write_bytes(b'clip')
        job=self.preview(inbox);self.copy_index(job)
        self.assertEqual(job['destination'],str(inbox))
        self.assertEqual(job['capture_count'],0)
        self.assertEqual(query_albums(self.settings.database_path,20,0)['items'][0]['archive_state'],'inbox')
        plan=album_archive.preview(self.db,self.settings,job['album_id'])
        self.assertEqual(len(plan['items']),1)

    def test_paths_links_and_indexed_inbox_are_rejected(self):
        for path in [self.photos,self.photos/'待整理',self.settings.workspace,self.root]:
            path.mkdir(exist_ok=True)
            with self.assertRaises(ValueError): ingest.new_job(self.db,self.settings,str(path))
        with patch.object(Path,'is_junction',return_value=True), self.assertRaises(ValueError):
            self.preview()
        inbox=self.photos/'待整理'/'old';inbox.mkdir(parents=True)
        Image.new('RGB',(8,8)).save(inbox/'old.JPG')
        scan_library(self.db,self.settings)
        from tangerine_photo_assistant.pairing import rebuild_captures
        rebuild_captures(self.db)
        job=ingest.new_job(self.db,self.settings,str(inbox))
        with self.assertRaisesRegex(ValueError,'已有入库照片'):
            ingest.inspect(self.db,self.settings,job,lambda *_:None)

    def test_original_jpeg_requires_session_and_matches_the_indexed_file(self):
        job = self.preview()
        self.copy_index(job)
        cid = self.db.execute("SELECT capture_id FROM event_captures WHERE event_id=?",
                              (job["album_id"],)).fetchone()[0]
        path = Path(self.db.execute(
            "SELECT f.path FROM files f JOIN capture_files cf ON cf.file_id=f.id "
            "WHERE cf.capture_id=? AND cf.role='jpeg'", (cid,)
        ).fetchone()[0])
        with TestClient(create_app(self.config), base_url='http://127.0.0.1') as client:
            session = client.get('/api/session').json()
            headers = {session['header']: session['token']}
            url = f'/api/captures/{cid}/original.jpg'
            self.assertEqual(client.get(url).status_code, 403)
            result = client.get(url, headers=headers)
            self.assertEqual(result.status_code, 200, result.text if not result.is_success else '')
            self.assertEqual(result.content, (self.source / 'A.JPG').read_bytes())
            self.assertEqual(result.headers['content-type'], 'image/jpeg')
            self.assertIn('no-store', result.headers['cache-control'])
            path.write_bytes(b'changed after indexing')
            self.assertEqual(client.get(url, headers=headers).status_code, 404)
            path.unlink()
            self.assertEqual(client.get(url, headers=headers).status_code, 404)

    def test_other_filed_album_can_be_reviewed_through_import_and_archive(self):
        # Two already filed albums. Appending to the second must also lock its old photos.
        def filed(name, color):
            source = self.root / name
            source.mkdir()
            Image.new('RGB', (24, 24), color).save(source / 'photo.jpg')
            job = self.preview(source)
            self.copy_index(job)
            album = job['album_id']
            self.db.execute("UPDATE events SET proposed_name=? WHERE id=?", (name, album))
            self.db.commit()
            plan = album_archive.preview(self.db, self.settings, album)
            album_archive.prepare(self.db, self.settings, plan['id'], '归档 ' + name)
            album_archive.execute(self.db, self.settings, plan, lambda *_: None)
            return album, self.db.execute(
                'SELECT capture_id FROM event_captures WHERE event_id=?', (album,)
            ).fetchone()[0]

        other, free = filed('Other', 'blue')
        target, busy = filed('Target', 'green')
        job = self.preview()
        with TestClient(create_app(self.config), base_url='http://127.0.0.1') as client:
            session = client.get('/api/session').json()
            headers = {session['header']: session['token']}

            def wait_complete():
                for _ in range(500):
                    task = client.get('/api/tasks/current').json()
                    if task['status'] != 'running':
                        self.assertEqual(task['status'], 'complete', task)
                        return
                    time.sleep(.01)
                self.fail('worker still active')

            def review_while_running(module, method, url, payload, stars):
                started, release = Event(), Event()
                original = getattr(module, method)

                def hold(*args, **kwargs):
                    started.set()
                    if not release.wait(15):
                        raise TimeoutError()
                    return original(*args, **kwargs)

                with patch.object(module, method, hold):
                    try:
                        response = client.post(url, json=payload, headers=headers)
                        self.assertEqual(response.status_code, 202, response.text)
                        self.assertTrue(started.wait(10))
                        self.assertEqual(response.json()['review_locked_album_ids'], [target])
                        path = f'/api/reviews/{free}'
                        self.assertEqual(client.get(f'/api/captures/{free}/original.jpg',
                                                    headers=headers).status_code, 200)
                        self.assertEqual(client.put(path, json={'user_rating': 1}).status_code, 403)
                        ok = client.put(path, json={'user_rating': stars}, headers=headers)
                        self.assertEqual(ok.status_code, 200, ok.text)
                        ok = client.put('/api/reviews/batch', headers=headers,
                                        json={'capture_ids': [free], 'selection': 'picked'})
                        self.assertEqual(ok.status_code, 200, ok.text)
                        self.assertEqual(client.put(f'/api/reviews/{busy}', headers=headers,
                                                    json={'user_rating': 1}).status_code, 409)
                        mixed = client.put('/api/reviews/batch', headers=headers,
                                           json={'capture_ids': [free, busy], 'rating': 1})
                        self.assertEqual(mixed.status_code, 409)
                        self.assertEqual(client.post('/api/scan', json={'album_id': other},
                                                     headers=headers).status_code, 409)
                    finally:
                        release.set()
                    wait_complete()
                self.assertEqual(tuple(self.db.execute(
                    'SELECT user_rating,user_pick FROM capture_reviews WHERE capture_id=?', (free,)
                ).fetchone()), (stars, 1))
                self.assertIsNone(self.db.execute(
                    'SELECT 1 FROM capture_reviews WHERE capture_id=?', (busy,)
                ).fetchone())

            review_while_running(ingest, 'index_files', f'/api/imports/{job["id"]}/start',
                                 {'confirmed': True, 'album_id': target}, 4)
            plan = album_archive.preview(self.db, self.settings, target)
            review_while_running(album_archive, 'execute', f'/api/albums/{target}/archive/execute',
                                 {'plan_id': plan['id'], 'confirmation': '归档 Target'}, 5)
            self.assertEqual(client.put(f'/api/reviews/{busy}', headers=headers,
                                        json={'user_rating': 3}).status_code, 200)

    def test_api_recovery_auth_and_write_exclusion(self):
        job=self.preview()
        ingest.prepare(self.db,self.settings,job,None,'Test album','日常')
        manager=ScanTaskManager(self.settings)
        self.assertEqual(manager.snapshot()['status'],'paused')
        with TestClient(create_app(self.config),base_url='http://127.0.0.1') as client:
            self.assertEqual(client.post('/api/imports/check',json={'source':str(self.source)}).status_code,403)
            session=client.get('/api/session').json();headers={session['header']:session['token']}
            self.assertEqual(client.put('/api/reviews/1',json={'user_rating':5},headers=headers).status_code,409)
            self.assertEqual(client.post('/api/scan',json={'album_id':job['album_id']},headers=headers).status_code,409)
            self.assertEqual(client.post(f'/api/imports/{job["id"]}/start',json={'confirmed':False},headers=headers).status_code,422)
            response=client.post(f'/api/imports/{job["id"]}/start',json={'confirmed':True},headers=headers)
            self.assertEqual(response.status_code,202,response.text)
            for _ in range(100):
                state=client.get('/api/tasks/current').json()
                if state['status']!='running':break
                time.sleep(.05)
            self.assertEqual(state['status'],'complete',state)
            detail=client.get(f'/api/imports/{job["id"]}?limit=2').json()
            self.assertEqual(len(detail['items']),2)
            self.assertEqual(client.get(f'/api/albums/{job["album_id"]}/files').json()['count'],3)
            self.assertNotIn('capture_ids_before',detail)
            self.assertEqual(json.loads(self.db.execute('SELECT data_json FROM import_jobs').fetchone()[0])['state'],'ready')

    def test_scanned_unassigned_video_can_be_adopted_and_keeps_sources_after_rebuild(self):
        inbox = self.photos / '待整理' / 'old-video'
        inbox.mkdir(parents=True)
        video = inbox / 'clip.MOV'
        video.write_bytes(b'old video')
        scan_library(self.db, self.settings)
        video.write_bytes(b'updated unassigned video')
        job = self.preview(inbox)
        self.copy_index(job)
        row = self.db.execute('SELECT size_bytes FROM files WHERE path=?', (str(video),)).fetchone()
        self.assertEqual(row[0], video.stat().st_size)
        from tangerine_photo_assistant.structure import rebuild_structure
        rebuild_structure(self.db, self.settings.burst_time_gap_seconds)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM event_sources WHERE event_id=?',
                                        (job['album_id'],)).fetchone()[0], 1)
        self.assertEqual(len(album_archive.preview(self.db,self.settings,job['album_id'])['items']), 1)

    def test_moving_photo_moves_companions_without_moving_unrelated_video(self):
        from tangerine_photo_assistant.albums import assign_captures_to_album, create_album
        job = self.preview(); self.copy_index(job)
        other = create_album(self.db, 'Other album', '日常')
        capture = self.db.execute('SELECT capture_id FROM event_captures WHERE event_id=?',
                                  (job['album_id'],)).fetchone()[0]
        assign_captures_to_album(self.db, other['id'], [capture])
        source_plan = album_archive.preview(self.db, self.settings, job['album_id'])
        target_plan = album_archive.preview(self.db, self.settings, other['id'])
        self.assertEqual({Path(i['source']).name for i in source_plan['items']}, {'B.MOV','B.LRF'})
        self.assertEqual({Path(i['source']).name for i in target_plan['items']}, {'A.JPG','A.RAF','A.xmp'})
        self.assertEqual(self.db.execute('PRAGMA foreign_key_check').fetchall(), [])

    def test_append_to_filed_album_with_same_names_uses_distinct_batch_directory(self):
        first = self.preview(); self.copy_index(first)
        plan = album_archive.preview(self.db,self.settings,first['album_id'])
        album_archive.prepare(self.db,self.settings,plan['id'],'归档 Test album')
        album_archive.execute(self.db,self.settings,plan,lambda *_:None)
        (self.source/'A.RAF').write_bytes(b'second capture raw')
        second = self.preview(); self.copy_index(second, first['album_id'])
        next_plan = album_archive.preview(self.db,self.settings,first['album_id'])
        self.assertEqual(len(next_plan['items']), 3)
        self.assertFalse({i['target'] for i in plan['items']} & {i['target'] for i in next_plan['items']})
        album_archive.prepare(self.db,self.settings,next_plan['id'],'归档 Test album')
        album_archive.execute(self.db,self.settings,next_plan,lambda *_:None)
        self.assertEqual(query_albums(self.settings.database_path,20,0)['items'][0]['archive_state'],'filed')

    def test_worker_database_failure_does_not_leave_running_task(self):
        manager = ScanTaskManager(self.settings)
        with patch('tangerine_photo_assistant.ingest_tasks.connect', side_effect=OSError('disk unavailable')):
            manager._run_import_job('failed-open')
        self.assertEqual(manager.snapshot()['status'], 'paused')
        self.assertIn('disk unavailable', manager.snapshot()['message'])

    def test_resume_after_published_copy_and_index_commit_preserves_identity(self):
        job=self.preview()
        ingest.prepare(self.db,self.settings,job,None,'Test album','日常')
        ingest.copy_files(self.db,self.settings,job,lambda *_:None)
        # Simulate interruption after file indexing committed but before pairing.
        with patch('tangerine_photo_assistant.ingest.enrich_metadata',side_effect=OSError('interrupted')), self.assertRaises(OSError):
            ingest.index_files(self.db,self.settings,job,lambda *_:None)
        ids = {r[0] for r in self.db.execute('SELECT id FROM files')}
        restored = ingest.load(self.db,job['id'])
        ingest.index_files(self.db,self.settings,restored,lambda *_:None)
        self.assertEqual(ids,{r[0] for r in self.db.execute('SELECT id FROM files')})
        self.assertEqual(restored['capture_count'],1)
        self.assertEqual(len([i for i in restored['items'] if i.get('file_id')]),5)

    def test_raw_extension_sidecar_is_kept_with_new_family_and_moves_with_photo(self):
        from tangerine_photo_assistant.albums import assign_captures_to_album, create_album
        (self.source/'A.RAF.xmp').write_bytes(b'raw-sidecar')
        job = self.preview(); self.copy_index(job)
        (self.source/'A.RAF').write_bytes(b'new raw')
        again = self.preview()
        self.assertFalse(next(i for i in again['items'] if i['relative']=='A.RAF.xmp')['skip'])
        other = create_album(self.db,'Another album','日常')
        capture = self.db.execute('SELECT capture_id FROM event_captures WHERE event_id=?',(job['album_id'],)).fetchone()[0]
        assign_captures_to_album(self.db,other['id'],[capture])
        plan = album_archive.preview(self.db,self.settings,other['id'])
        self.assertIn('A.RAF.xmp',{Path(i['source']).name for i in plan['items']})
