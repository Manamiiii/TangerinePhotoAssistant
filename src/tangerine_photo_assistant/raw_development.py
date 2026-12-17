"""Opt-in, isolated single-photo development. No executable or file paths from HTTP."""

from __future__ import annotations

import base64
import json
import os
import shutil
import subprocess
import time
from contextlib import closing, contextmanager
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal
from uuid import uuid4

from PIL import Image, ImageChops, ImageFilter
from pydantic import BaseModel, ConfigDict, Field

from .database import connect_readonly
from .migration import active_library_root
from .settings import Settings


class DevelopRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    engine: Literal["darktable", "alcedo"]
    output: Literal["preview", "full"] = "preview"
    exposure: float = Field(ge=-3, le=3)
    contrast: int = Field(default=0, ge=-50, le=50)
    highlights: int = Field(default=0, ge=-80, le=80)
    shadows: int = Field(default=0, ge=-80, le=80)
    saturation: int = Field(default=0, ge=-50, le=50)
    sharpness: int = Field(default=0, ge=0, le=100)
    warmth: int = Field(default=0, ge=-100, le=100)
    tint: int = Field(default=0, ge=-100, le=100)
    denoise: int = Field(default=0, ge=0, le=100)
    recovery: int = Field(default=0, ge=0, le=100)
    sky: int = Field(default=0, ge=0, le=100)
    shadow_lift: int = Field(default=0, ge=0, le=100)
    texture: int = Field(default=0, ge=0, le=100)
    veil_aspect: int = Field(default=100, ge=20, le=200)
    veil: int = Field(default=0, ge=0, le=50)
    veil_x: int = Field(default=50, ge=0, le=100)
    veil_y: int = Field(default=50, ge=0, le=100)
    veil_radius: int = Field(default=35, ge=5, le=100)
    crop_left: int = Field(default=0, ge=0, le=45)
    crop_top: int = Field(default=0, ge=0, le=45)
    crop_right: int = Field(default=0, ge=0, le=45)
    crop_bottom: int = Field(default=0, ge=0, le=45)

    @property
    def headroom(self) -> float:
        return min(self.recovery / 100, self.exposure + 3)


def _shoulder(stops: float) -> list[int]:
    # Approximate sRGB. Restore low/middle values after reducing engine exposure,
    # joining a monotone shoulder with matching slope and a fixed white point.
    gain = 2 ** stops
    knee = .35 / gain
    slope = gain * (1 - knee) / .65
    table = []
    for i in range(256):
        v = i / 255
        linear = v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4
        y = gain * linear
        if linear > knee:
            t = (linear - knee) / (1 - knee)
            y = .35 + .65 * slope * t / (1 + (slope - 1) * t)
        encoded = 12.92 * y if y <= .0031308 else 1.055 * y ** (1 / 2.4) - .055
        table.append(round(255 * encoded))
    return table


def _reduce_warm_veil(image: Image.Image, req: DevelopRequest) -> Image.Image:
    """Approximate a translucent warm foreground. Work only inside the feathered area."""
    w, h = image.size
    x, y = round(w * req.veil_x / 100), round(h * req.veil_y / 100)
    r = max(1, round(max(w, h) * req.veil_radius / 100))
    ry = max(1, round(r * req.veil_aspect / 100))
    box = max(0, x - r), max(0, y - ry), min(w, x + r), min(h, y + ry)
    patch = image.crop(box)
    alpha = req.veil / 100
    corrected = patch.point([
        max(0, min(255, round((v - alpha * tint) / (1 - alpha))))
        for tint in (230, 175, 145) for v in range(256)
    ])
    # Pillow's radial gradient reaches 255 at the corners of the square.
    mask = Image.radial_gradient("L").point([
        round(255 * max(0, 1 - (v / 180) ** 2) ** 2) for v in range(256)
    ])
    bounds = tuple((v - center + radius) * 128 / radius
                   for v, center, radius in zip(box, (x, y, x, y), (r, ry, r, ry), strict=True))
    image.paste(corrected, box, mask.resize(patch.size, Image.Resampling.BILINEAR, bounds))
    return image


def _airshow(image: Image.Image, req: DevelopRequest) -> Image.Image:
    # A blue-weighted mask, not object segmentation. Keep neutral clouds and
    # near-white highlights intact. Apply the same luminance delta to each band.
    if req.sky:
        red, green, blue = image.split()
        cool = ImageChops.subtract(blue, red).point(lambda v: min(255, v * 6))
        blue_mask = ImageChops.subtract(blue, green).point(lambda v: min(255, v * 12))
        mask = ImageChops.multiply(cool, blue_mask)
        del red, green, blue, cool, blue_mask
        density = image.convert("L").point(lambda v: round(req.sky * .36 * (v * (255 - v) / 16256) ** 2))
        image = _offset_luma(image, ImageChops.multiply(density, mask), subtract=True)
        del density, mask
    if req.shadow_lift:
        # Smooth rolloff to zero at the midtones, without lifting pure black.
        lift = image.convert("L").point(
            [round(req.shadow_lift * .4 * (4 * (v / 170) * max(0, 1 - v / 170)) ** 2)
             for v in range(256)]
        )
        image = _offset_luma(image, lift)
        del lift
    if req.texture:
        # Sharpen luminance only. Ignore flat sky/noise and cap halo amplitude.
        luma = image.convert("L")
        blurred = luma.filter(ImageFilter.GaussianBlur(max(1, max(image.size) / 1100)))
        detail = ImageChops.subtract(luma, blurred, offset=128).point([
            128 + round((1 if v > 128 else -1) * req.texture / 100 *
                        min(16, max(0, abs(v - 128) - 3) * .65)) for v in range(256)
        ])
        del luma, blurred
        image = _offset_luma(image, detail, bias=-128)
    return image


def _offset_luma(image: Image.Image, delta: Image.Image, *, subtract=False, bias=0) -> Image.Image:
    op = ImageChops.subtract if subtract else ImageChops.add
    return Image.merge("RGB", tuple(op(image.getchannel(i), delta, offset=bias) for i in range(3)))


def _finish(image: Image.Image, req: DevelopRequest) -> Image.Image:
    """Apply relative adjustments consistently to either renderer's RGB output."""
    w, h = image.size
    if any((req.crop_left, req.crop_top, req.crop_right, req.crop_bottom)):
        image = image.crop((
            w * req.crop_left // 100, h * req.crop_top // 100,
            w - w * req.crop_right // 100, h - h * req.crop_bottom // 100,
        ))
    image = image.convert("RGB")
    if req.headroom:
        image = image.point(_shoulder(req.headroom) * 3)
    if req.denoise:
        # Smooth low-contrast areas, retaining edges and more luma than chroma.
        y, cb, cr = image.convert("YCbCr").split()
        strength = req.denoise / 100
        low = y.filter(ImageFilter.GaussianBlur(1.2))
        mask = ImageChops.difference(y, low).point(
            lambda d: round(210 * strength * max(0, 1 - d / (8 + strength * 28)))
        )
        blur = ImageFilter.GaussianBlur(1.8)
        image = Image.merge("YCbCr", (
            Image.composite(low, y, mask),
            Image.blend(cb, cb.filter(blur), strength),
            Image.blend(cr, cr.filter(blur), strength),
        )).convert("RGB")
    if req.warmth or req.tint:
        # Relative white balance with a soft shoulder. Preserve black and white.
        warm, tint = req.warmth / 100, req.tint / 100
        offsets = (.48 * warm + .18 * tint, -.32 * tint, -.48 * warm + .18 * tint)
        image = image.point([
            round(i + delta * i * (1 - i / 255))
            for delta in offsets for i in range(256)
        ])
    if req.veil:
        image = _reduce_warm_veil(image, req)
    return _airshow(image, req)


class DevelopmentError(Exception):
    """Safe, user-facing failure. Never expose CLI output or private paths."""


def engines(settings: Settings) -> dict[str, Path]:
    options = {
        "darktable": (settings.darktable_mcp, "darktable-mcp.exe"),
        "alcedo": (settings.alcedo_cli, "alcedo-cli.exe"),
    }
    available = {}
    for name, (path, binary) in options.items():
        if not path or not path.is_absolute() or path.name.lower() != binary:
            continue
        try:
            if path.is_file() and path.resolve().name.lower() == binary:
                available[name] = path
        except (OSError, RuntimeError):
            continue
    return available


def _source(settings: Settings, capture_id: int) -> Path:
    with closing(connect_readonly(settings.database_path)) as db:
        root = active_library_root(db, settings.originals).resolve(strict=True)
        rows = db.execute(
            """SELECT f.path, f.size_bytes, f.modified_ns FROM capture_files cf
               JOIN files f ON f.id=cf.file_id
               WHERE cf.capture_id=? AND cf.role='raw' AND f.media_kind='raw'
               AND f.present=1 LIMIT 2""",
            (capture_id,),
        ).fetchall()
    if len(rows) != 1:
        raise DevelopmentError("需要一份可用的 RAW 文件，请检查配对和在线状态")
    row = rows[0]
    path = Path(row["path"]).resolve(strict=True)
    if (not path.is_relative_to(root) or not path.is_file()
            or path.suffix.lower() not in settings.raw_extensions):
        raise DevelopmentError("RAW 文件不在当前图库内或格式不受支持")
    stat = path.stat()
    if (stat.st_size, stat.st_mtime_ns) != (row["size_bytes"], row["modified_ns"]):
        raise DevelopmentError("RAW 文件已变化，请重新扫描后再试")
    return path


def _run(program: Path, args: list[str], work: Path, stdin: str = "") -> str:
    env = dict(os.environ, HOME=str(work), USERPROFILE=str(work),
               APPDATA=str(work / "app"), LOCALAPPDATA=str(work / "local"),
               TEMP=str(work), TMP=str(work))
    result = subprocess.run(
        [str(program), *args], cwd=work, env=env, capture_output=True, input=stdin,
        encoding="utf-8", errors="replace", timeout=210, check=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if result.returncode:
        raise DevelopmentError("显影程序执行失败，请检查软件版本、文件兼容性和可用空间")
    return result.stdout


def _darktable(program: Path, source: Path, req: DevelopRequest) -> bytes:
    work = source.parent
    stack = {
        "exposure": {"exposure": req.exposure},
        "colorbalancergb": {"contrast": req.contrast / 100, "chroma_global": req.saturation / 100},
    }
    if req.shadows or req.highlights:
        stack["shadhi"] = {"shadows": req.shadows, "highlights": req.highlights}
    if req.sharpness:
        stack["sharpen"] = {"amount": req.sharpness / 50, "radius": 1.4, "threshold": 0.65}
    # A single bounding dimension never upscales in darktable-mcp.
    render = {
        "input": {"path": source.as_posix()},
        "width": 1920 if req.output == "preview" else 65535,
        "stack": [{"operation": key, "enabled": True, "params": value}
                  for key, value in stack.items()],
    }
    messages = [
        {"id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "TangerinePhotoAssistant", "version": "1"},
        }},
        {"method": "notifications/initialized", "params": {}},
        {"id": 2, "method": "tools/call", "params": {"name": "render", "arguments": render}},
    ]
    output = _run(program, [
        "--read-only", "--core", "--library", ":memory:", "--disable-opencl",
        "--configdir", str(work / "conf"), "--cachedir", str(work / "cache"),
        "--tmpdir", str(work), "--conf", "write_sidecar_files=never",
        "--conf", "plugins/ai/auto_check_updates=false", "--conf", "plugins/ai/enabled=false",
    ], work, "".join(json.dumps({"jsonrpc": "2.0", **m}) + "\n" for m in messages))
    for line in output.splitlines():
        if not line.startswith("{"):
            continue
        reply = json.loads(line)
        if reply.get("id") == 2 and not reply.get("result", {}).get("isError"):
            for item in reply.get("result", {}).get("content", []):
                if item.get("type") == "image" and item.get("mimeType") == "image/png":
                    return base64.b64decode(item["data"], validate=True)
    raise DevelopmentError("darktable 未返回图像，请确认开发版支持此 RAW 和 render 接口")


def _alcedo(program: Path, source: Path, req: DevelopRequest) -> bytes:
    work = source.parent
    if "," in str(work):
        raise DevelopmentError("Alcedo 临时工程目录不能包含逗号")
    args = ["--session-dir", str(work / "sessions"), "--session", uuid4().hex,
            "--timeout", "180000", "--json"]

    def call(method: str, **params):
        result = json.loads(_run(program, [*args, "call", method, json.dumps(params)], work))
        if not isinstance(result, dict) or "error" in result:
            raise DevelopmentError("Alcedo 未完成请求，请检查 CLI 版本")
        return result

    def task(method: str, **params):
        task_id = call(method, **params)["task_id"]
        result = call("tasks.wait", task_id=task_id, timeout_ms=165000)
        if result.get("state") != "succeeded" or result["counts"]["failed"]:
            raise DevelopmentError("Alcedo 导入或导出失败，请检查 RAW 格式")

    dest = work / "result"
    try:
        _run(program, [*args, "session", "start", "--headless",
                       "--create", work.as_posix() + ",develop",
                       "--settings-dir", str(work / "settings"),
                       "--log-file", str(work / "render.log"),
                       "--mount-watcher", "off", "--viewport", "1024x768"], work)
        task("library.import", paths=[source.as_posix()])
        item, = call("library.list")["items"]
        eid = item["element_id"]
        call("editor.open", element_id=eid)
        values = req.model_dump(include={"exposure", "contrast", "shadows", "highlights", "saturation"})
        values.update(sharpen=req.sharpness, sharpen_radius=1.25, sharpen_edge_masking=62)
        applied = call("editor.batch_set", changes=[
            {"field": key, "value": value} for key, value in values.items()
        ])
        if applied.get("applied") != len(values):
            raise DevelopmentError("Alcedo 未完整应用显影参数")
        call("editor.close")
        size = {"long_edge": 1920} if req.output == "preview" else {}
        task("export.run", element_ids=[eid], out_dir=dest.as_posix(), format="PNG",
             bit_depth=8, png_level=2, include_metadata=False, include_gps=False,
             file_name_pattern="{source}", **size)
        image, = dest.glob("*.png")
        if not image.resolve().is_relative_to(work.resolve()):
            raise DevelopmentError("显影输出位置异常")
        return image.read_bytes()
    finally:
        # Only our unique, isolated session, even if the startup reply was lost.
        stopped = json.loads(_run(program, [*args, "session", "stop"], work))
        if stopped.get("stopped") is not True:
            raise DevelopmentError("未确认 Alcedo 临时会话退出，请核对程序状态")


@contextmanager
def _temporary_work():
    temporary = TemporaryDirectory(prefix="tangerine-raw-")
    try:
        yield Path(temporary.name)
    finally:
        # A successful Alcedo stop can precede the final log/cache handle close.
        # Retry only cleanup of this request's own temporary files, never the render.
        for delay in (0, .1, .25, .5, 1, 2):
            if delay:
                time.sleep(delay)
            try:
                temporary.cleanup()
                break
            except OSError as exc:
                if getattr(exc, "winerror", None) not in {5, 32, 145} or delay == 2:
                    raise DevelopmentError("无法清理临时显影目录，请检查磁盘和程序占用") from exc


def develop(settings: Settings, capture_id: int, request: DevelopRequest) -> bytes:
    program = engines(settings).get(request.engine)
    if not program:
        raise DevelopmentError("所选显影程序未配置或不可用，请检查配置后重启")
    try:
        source = _source(settings, capture_id)
        with _temporary_work() as work:
            for name in ("app", "local", "conf", "cache", "sessions", "settings"):
                (work / name).mkdir()
            copy = work / ("photo" + source.suffix.lower())
            shutil.copyfile(source, copy)
            if _source(settings, capture_id) != source or copy.stat().st_size != source.stat().st_size:
                raise DevelopmentError("RAW 文件已变化，请重新扫描后再试")
            renderer = _darktable if request.engine == "darktable" else _alcedo
            engine_request = request.model_copy(update={"exposure": request.exposure - request.headroom})
            pixels = renderer(program, copy, engine_request)
            with Image.open(BytesIO(pixels), formats=["PNG"]) as image:
                if request.output == "preview":
                    image.thumbnail((1920, 1920), Image.Resampling.LANCZOS)
                result = BytesIO()
                _finish(image, request).save(result, format="JPEG", quality=96, subsampling=0)
                return result.getvalue()
    except subprocess.TimeoutExpired as exc:
        raise DevelopmentError("显影超时，未自动重试，请核对程序状态") from exc
    except (OSError, ValueError, KeyError, TypeError, AttributeError,
            Image.DecompressionBombError) as exc:
        raise DevelopmentError("无法读取 RAW 或生成结果，请检查文件、临时空间和显影程序") from exc
