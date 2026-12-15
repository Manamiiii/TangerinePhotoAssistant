import base64
import json
import subprocess
import unittest
from contextlib import closing
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from tangerine_photo_assistant import raw_development as raw
from tangerine_photo_assistant.database import connect
from tangerine_photo_assistant.inventory import scan_library
from tangerine_photo_assistant.pairing import rebuild_captures
from tangerine_photo_assistant.settings import (
    Settings,
    editable_config,
    save_editable_config,
    write_safe_config,
)
from tangerine_photo_assistant.webapp import create_app


def png():
    data = BytesIO()
    Image.new("RGB", (48, 32), "teal").save(data, "PNG")
    return data.getvalue()


class RawTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.photos = root / "photos"
        self.photos.mkdir()
        self.source = self.photos / "test.nef"
        self.source.write_bytes(b"raw data")
        self.config = root / "config.toml"
        write_safe_config(self.config, self.photos, root / "workspace", root / "cache")
        self.assertEqual(raw.engines(Settings.load(self.config)), {})
        contents = self.config.read_text(encoding="utf-8")
        for option, name in (("darktable_mcp", "darktable-mcp.exe"), ("alcedo_cli", "alcedo-cli.exe")):
            program = root / name
            program.touch()
            contents = contents.replace(f'{option} = ""', f'{option} = "{program.as_posix()}"')
        self.config.write_text(contents, encoding="utf-8")
        self.settings = Settings.load(self.config)
        self.scan()
        self.request = raw.DevelopRequest(engine="darktable", exposure=.7, contrast=15)

    def scan(self):
        with closing(connect(self.settings.database_path)) as db:
            scan_library(db, self.settings)
            rebuild_captures(db)

    def test_optional_programs_preserved_and_not_web_editable(self):
        values = editable_config(self.config)
        self.assertNotIn("darktable_mcp", values["tools"])
        values["tools"]["darktable_mcp"] = "untrusted.exe"
        save_editable_config(self.config, values)
        self.assertEqual(raw.engines(Settings.load(self.config)), raw.engines(self.settings))
        self.settings.darktable_mcp.unlink()
        self.assertEqual(list(raw.engines(self.settings)), ["alcedo"])
        with patch.object(raw, "_run") as run, self.assertRaises(raw.DevelopmentError):
            raw.develop(self.settings, 1, self.request)
        run.assert_not_called()

    def test_session_required_strict_inputs_and_no_paths(self):
        with TestClient(create_app(self.config), base_url="http://localhost") as client:
            endpoint = "/api/exports/raw-development?capture_id=1"
            session = client.get("/api/session").json()
            headers = {session["header"]: session["token"]}
            self.assertEqual(client.get("/api/raw-engines").json(), {"engines": ["darktable", "alcedo"]})
            body = self.request.model_dump()
            self.assertEqual(client.post(endpoint, json=body).status_code, 403)
            for change in [{"path": "x"}, {"engine": "other"}, {"exposure": 12}, {"contrast": True}]:
                self.assertEqual(client.post(endpoint, json=body | change, headers=headers).status_code, 422)
            with patch.object(raw, "_darktable", return_value=png()):
                result = client.post(endpoint, json=body, headers=headers)
                self.assertEqual(result.headers["cache-control"], "no-store")
                self.assertEqual(result.headers["content-type"], "image/jpeg")
                self.assertEqual(Image.open(BytesIO(result.content)).size, (48, 32))

    def test_changed_outside_and_duplicate_raw_never_launched(self):
        with patch.object(raw, "_run") as run:
            self.source.write_bytes(b"changed")
            with self.assertRaises(raw.DevelopmentError):
                raw.develop(self.settings, 1, self.request)
            (self.photos / "test.raf").write_bytes(b"another")
            self.scan()
            with self.assertRaisesRegex(raw.DevelopmentError, "配对"):
                raw.develop(self.settings, 1, self.request)
            with closing(connect(self.settings.database_path)) as db:
                db.execute("UPDATE files SET present=0 WHERE extension='.raf'")
                db.execute("UPDATE files SET path=? WHERE extension='.nef'", (str(self.config),))
                db.commit()
            with self.assertRaisesRegex(raw.DevelopmentError, "当前图库"):
                raw.develop(self.settings, 1, self.request)
            run.assert_not_called()

    def test_darktable_only_sees_copy_and_read_only_stack(self):
        with patch.object(raw, "_run") as run:
            run.return_value = json.dumps({"id": 2, "result": {"content": [{
                "type": "image", "mimeType": "image/png", "data": base64.b64encode(png()).decode(),
            }]}})
            raw.develop(self.settings, 1, self.request)
            _, args, work, stdin = run.call_args.args
            self.assertIn("write_sidecar_files=never", args)
            self.assertIn("--read-only", args)
            params = json.loads(stdin.splitlines()[-1])["params"]["arguments"]
            self.assertEqual(Path(params["input"]["path"]), work / "photo.nef")
            self.assertEqual(params["width"], 1920)
            self.assertEqual(params["stack"][0]["params"]["exposure"], .7)
            self.assertFalse(work.exists())
            self.assertEqual(self.source.read_bytes(), b"raw data")

    def test_alcedo_full_size_isolated_session_and_failed_import_cleanup(self):
        calls = []
        request = raw.DevelopRequest(engine="alcedo", exposure=1, output="full")

        def run(program, args, work):
            calls.append(args)
            method = args[8]
            if method == "stop":
                return '{"stopped":true}'
            if method == "library.import":
                self.assertEqual((work / "photo.nef").read_bytes(), b"raw data")
                return '{"task_id": "import-1"}'
            if method == "tasks.wait":
                return '{"state":"succeeded","counts":{"failed":0}}'
            if method == "library.list":
                return '{"items":[{"element_id":7}]}'
            if method == "editor.batch_set":
                return '{"applied":8}'
            if method == "export.run":
                params = json.loads(args[-1])
                self.assertNotIn("long_edge", params)
                self.assertFalse(params["include_gps"])
                self.assertEqual(params["element_ids"], [7])
                (work / "result").mkdir()
                (work / "result/photo.png").write_bytes(png())
                return '{"task_id":"export-1"}'
            return "{}"

        with patch.object(raw, "_run", side_effect=run):
            raw.develop(self.settings, 1, request)
        self.assertIn("--headless", calls[0])
        self.assertEqual(calls[-1][-2:], ["session", "stop"])
        self.assertEqual(len({c[3] for c in calls}), 1)
        self.assertFalse(Path(calls[0][1]).exists())
        with patch.object(raw, "_run", side_effect=[
            "{}", subprocess.TimeoutExpired("test", 1), '{"stopped":true}',
        ]) as fake:
            with self.assertRaisesRegex(raw.DevelopmentError, "超时"):
                raw.develop(self.settings, 1, request)
            self.assertEqual(fake.call_count, 3)
            self.assertEqual(fake.call_args.args[1][-1], "stop")
