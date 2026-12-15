"""Explicitly saved, immutable JPEG versions in the current workspace."""

from __future__ import annotations

import hashlib
import json
import re
from contextlib import closing
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from typing import Annotated
from zipfile import ZipFile

from pydantic import BaseModel, ConfigDict, Field

from .database import connect_readonly
from .raw_development import DevelopmentError, DevelopRequest, develop
from .settings import Settings

VersionId = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]


class SavedVersion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: VersionId
    capture_id: int
    stem: str
    source_key: str
    created_at: datetime
    recipe: DevelopRequest
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


class ExportVersions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: list[VersionId] = Field(min_length=1, max_length=20)


def _root(settings: Settings) -> Path:
    base = settings.workspace.resolve(strict=True)
    folder = base / "Developed"
    if folder.is_symlink() or folder.is_junction() or folder.resolve().parent != base:
        raise DevelopmentError("成片目录位置异常，请检查工作区")
    return folder


def _file(root: Path, key: str, ext: str) -> Path:
    if not re.fullmatch("[a-f0-9]{32}", key):
        raise DevelopmentError("版本编号无效")
    path = root / (key + ext)
    if path.is_symlink() or path.resolve().parent != root:
        raise DevelopmentError("成片路径异常")
    return path


def source_keys(settings: Settings, ids: list[int]) -> dict[int, tuple[str, str]]:
    """Bind a workbench selection to the indexed RAW, including across page changes."""
    if not ids:
        return {}
    with closing(connect_readonly(settings.database_path)) as db:
        rows = db.execute(
            f"""SELECT c.id, c.stem, f.id, f.size_bytes, f.modified_ns FROM captures c
               JOIN capture_files cf ON cf.capture_id=c.id
               JOIN files f ON f.id=cf.file_id
               WHERE c.id IN ({','.join('?' for _ in ids)}) AND cf.role='raw'
               AND f.present=1 AND f.media_kind='raw' GROUP BY c.id HAVING COUNT(*)=1""", ids,
        ).fetchall()
    return {
        row[0]: (row[1], hashlib.sha256(json.dumps(row[1:]).encode()).hexdigest())
        for row in rows
    }


def _identity(settings: Settings, capture_id: int) -> tuple[str, str]:
    entry = source_keys(settings, [capture_id]).get(capture_id)
    if not entry:
        raise DevelopmentError("需要唯一的 RAW 文件")
    return entry


def check_source(settings: Settings, capture_id: int, expected: str) -> None:
    if _identity(settings, capture_id)[1] != expected:
        raise DevelopmentError("所选 RAW 已变化，请刷新并重新选片")


def save_version(settings: Settings, capture_id: int, key: str, recipe: DevelopRequest) -> SavedVersion:
    if recipe.output != "full":
        raise DevelopmentError("只能保存全尺寸版本")
    root = _root(settings)
    root.mkdir(exist_ok=True)
    photo = _file(root, key, ".jpg")
    metadata = _file(root, key, ".json")
    if photo.exists() or metadata.exists():
        raise DevelopmentError("版本编号已使用，请先刷新已保存作品")
    stem, source_key = _identity(settings, capture_id)
    jpeg = develop(settings, capture_id, recipe)
    version = SavedVersion(
        id=key, capture_id=capture_id, stem=stem, source_key=source_key, created_at=datetime.now(UTC),
        recipe=recipe, sha256=hashlib.sha256(jpeg).hexdigest(),
    )
    # Publish the manifest last; never replace earlier versions or originals.
    with photo.open("xb") as output:
        output.write(jpeg)
    with metadata.open("x", encoding="utf-8") as record:
        record.write(version.model_dump_json())
    return version


def _read(root: Path, key: str) -> SavedVersion:
    metadata = _file(root, key, ".json")
    if metadata.stat().st_size > 65536:
        raise DevelopmentError("成片记录异常")
    version = SavedVersion.model_validate_json(metadata.read_bytes())
    if version.id != key or not _file(root, key, ".jpg").is_file():
        raise DevelopmentError("成片或记录缺失")
    return version


def list_versions(settings: Settings, capture_id: int | None, offset: int) -> dict:
    root = _root(settings)
    items = []
    damaged = 0
    source_key = _identity(settings, capture_id)[1] if capture_id is not None else None
    if root.exists():
        for path in root.iterdir():
            if path.suffix != ".json":
                continue
            try:
                version = _read(root, path.stem)
            except (ValueError, OSError, DevelopmentError):
                damaged += 1
                continue
            if capture_id is None or (capture_id == version.capture_id and source_key == version.source_key):
                items.append(version)
    items.sort(key=lambda v: v.created_at.timestamp(), reverse=True)
    return {"items": items[offset:offset+20], "count": len(items), "damaged": damaged}


def read_jpeg(settings: Settings, key: str) -> bytes:
    root = _root(settings)
    version = _read(root, key)
    data = _file(root, key, ".jpg").read_bytes()
    if hashlib.sha256(data).hexdigest() != version.sha256:
        raise DevelopmentError("成片与记录不一致，请核对工作区")
    return data


def export_versions(settings: Settings, selection: ExportVersions) -> bytes:
    result = BytesIO()
    root = _root(settings)
    with ZipFile(result, "w") as archive:
        for index, key in enumerate(dict.fromkeys(selection.ids), 1):
            version = _read(root, key)
            if result.tell() + _file(root, key, ".jpg").stat().st_size > 256 * 1024**2:
                raise DevelopmentError("所选作品超过 256 MB，请分批下载")
            stem = re.sub(r'[^\w.-]', '_', version.stem)[:80]
            archive.writestr(f"{index:02}_{stem}_{version.recipe.engine}.jpg", read_jpeg(settings, key))
    return result.getvalue()
