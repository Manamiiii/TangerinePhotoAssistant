"""Explicitly saved, immutable JPEG versions in the current workspace."""

from __future__ import annotations

import hashlib
import json
import re
from collections import Counter, defaultdict
from contextlib import closing
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from threading import BoundedSemaphore
from typing import Annotated, Literal
from uuid import uuid4
from zipfile import ZipFile

from PIL import Image
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from .database import connect_readonly
from .queries.selection import query_selected_captures
from .raw_development import DevelopmentError, DevelopRequest, develop
from .settings import Settings

VersionId = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
Digest = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
_preview_slots = BoundedSemaphore(2)


class SavedVersion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: VersionId
    capture_id: int = Field(gt=0, le=2**63 - 1)
    stem: str
    source_key: Digest
    created_at: AwareDatetime
    recipe: DevelopRequest
    sha256: Digest


class ExportVersions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: list[VersionId] = Field(min_length=1, max_length=20)
    format: Literal["zip", "jpeg"] = "zip"


class ExportReceipt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: VersionId
    created_at: AwareDatetime
    format: Literal["zip", "jpeg"]
    members: dict[VersionId, Digest] = Field(min_length=1, max_length=20)
    size_bytes: int = Field(gt=0)
    sha256: Digest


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


def _versions(root: Path) -> tuple[list[SavedVersion], int]:
    items = []
    damaged = 0
    if root.exists():
        for path in root.iterdir():
            if path.suffix != ".json":
                continue
            try:
                items.append(_read(root, path.stem))
            except (ValueError, OSError, DevelopmentError):
                damaged += 1
    return items, damaged


def summary(settings: Settings) -> dict:
    items, damaged = _versions(_root(settings))
    counts = Counter(f"{v.capture_id}:{v.source_key}" for v in items)
    return {"counts": counts, "total": len(items), "damaged": damaged}


def _receipts(root: Path) -> Path:
    folder = root / "Exports"
    if folder.is_symlink() or folder.is_junction() or folder.resolve().parent != root:
        raise DevelopmentError("导出记录目录位置异常")
    return folder


def _history(root: Path) -> tuple[dict, int]:
    history = defaultdict(list)
    damaged = 0
    folder = _receipts(root)
    if folder.exists():
        for entry in folder.iterdir():
            if entry.suffix != ".json":
                continue
            try:
                path = _file(folder, entry.stem, ".json")
                if path.stat().st_size > 65536:
                    raise ValueError
                receipt = ExportReceipt.model_validate_json(path.read_bytes())
                if receipt.id != entry.stem:
                    raise ValueError
                info = receipt.model_dump(mode="json", exclude={"members"})
                info["count"] = len(receipt.members)
                for key, digest in receipt.members.items():
                    history[key, digest].append(info)
            except (ValueError, OSError, DevelopmentError):
                damaged += 1
    return history, damaged


def list_versions(
    settings: Settings, capture_id: int | None, offset: int, *, search: str = "",
    engine: str | None = None, status: str | None = None, related: str | None = None,
    export_id: str | None = None,
) -> dict:
    root = _root(settings)
    items, damaged = _versions(root)
    if capture_id is not None:
        expected = _identity(settings, capture_id)[1]
        items = [v for v in items if v.capture_id == capture_id and v.source_key == expected]
    if related:
        origin = _read(root, related)
        items = [v for v in items if (v.capture_id, v.source_key) == (origin.capture_id, origin.source_key)]
    history, damaged_exports = _history(root)
    ids = list({v.capture_id for v in items})
    keys = {}
    originals = {}
    for start in range(0, len(ids), 500):
        batch = ids[start:start+500]
        keys.update(source_keys(settings, batch))
        originals.update({p["id"]: p for p in query_selected_captures(settings.database_path, batch)["items"]})
    items.sort(key=lambda v: (v.created_at, v.id))
    totals = Counter((v.capture_id, v.source_key) for v in items)
    sequence = totals.copy()
    needle = search.strip().casefold()
    count = 0
    page = []
    for version in reversed(items):
        source = version.capture_id, version.source_key
        number = sequence[source]
        sequence[source] -= 1
        linked = keys.get(version.capture_id) == (version.stem, version.source_key)
        original = originals[version.capture_id] if linked else {}
        album = original.get("album_name")
        receipts = history.get((version.id, version.sha256), [])
        if engine and engine != version.recipe.engine:
            continue
        if needle and needle not in f"{version.stem} {album or ''} {version.id}".casefold():
            continue
        if export_id and not any(r["id"] == export_id for r in receipts):
            continue
        if status and not {"exported": bool(receipts), "unrecorded": not receipts,
                           "detached": not linked, "linked": linked}[status]:
            continue
        if offset <= count < offset + 20:
            page.append({
                **version.model_dump(mode="json"), "number": number, "total": totals[source],
                "linked": linked, "album_name": album,
                "jpeg_present": bool(original.get("jpeg_present")) and original.get("pairing_status") == "paired",
                "exports": sorted(receipts, key=lambda r: r["created_at"], reverse=True),
            })
        count += 1
    return {"items": page, "count": count, "damaged": damaged, "damaged_exports": damaged_exports}


def read_jpeg(settings: Settings, key: str) -> bytes:
    root = _root(settings)
    version = _read(root, key)
    data = _file(root, key, ".jpg").read_bytes()
    if hashlib.sha256(data).hexdigest() != version.sha256:
        raise DevelopmentError("成片与记录不一致，请核对工作区")
    return data


def preview(settings: Settings, key: str) -> bytes:
    with _preview_slots, Image.open(BytesIO(read_jpeg(settings, key)), formats=["JPEG"]) as image:
        image.draft("RGB", (320, 320))
        image.thumbnail((320, 320), Image.Resampling.LANCZOS)
        output = BytesIO()
        image.convert("RGB").save(output, format="JPEG", quality=86)
        return output.getvalue()


def export_versions(settings: Settings, selection: ExportVersions) -> bytes:
    root = _root(settings)
    ids = list(dict.fromkeys(selection.ids))
    if selection.format == "jpeg" and len(ids) != 1:
        raise DevelopmentError("单张 JPEG 导出只能选择一个版本")
    records = [_read(root, key) for key in ids]
    if selection.format == "jpeg":
        payload = read_jpeg(settings, ids[0])
    else:
        result = BytesIO()
        with ZipFile(result, "w") as archive:
            for index, version in enumerate(records, 1):
                if result.tell() + _file(root, version.id, ".jpg").stat().st_size > 256 * 1024**2:
                    raise DevelopmentError("所选作品超过 256 MB，请分批下载")
                stem = re.sub(r'[^\w.-]', '_', version.stem)[:80]
                name = f"{index:02}_{stem}_{version.recipe.engine}.jpg"
                archive.writestr(name, read_jpeg(settings, version.id))
        payload = result.getvalue()

    # This attests to preparation only. A browser may cancel the subsequent download.
    receipt = ExportReceipt(
        id=uuid4().hex, created_at=datetime.now(UTC), format=selection.format,
        members={v.id: v.sha256 for v in records}, size_bytes=len(payload),
        sha256=hashlib.sha256(payload).hexdigest(),
    )
    try:
        folder = _receipts(root)
        folder.mkdir(exist_ok=True)
        with _file(folder, receipt.id, ".json").open("x", encoding="utf-8") as record:
            record.write(receipt.model_dump_json())
    except OSError as exc:
        raise DevelopmentError("无法保存导出记录，请检查工作区空间和权限") from exc
    return payload
