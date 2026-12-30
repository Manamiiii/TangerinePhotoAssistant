from __future__ import annotations

import asyncio
import json
import os
import platform
import re
import secrets
import shutil
import sqlite3
import subprocess
import time
import tomllib
from contextlib import closing
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from threading import Event, Lock, Thread
from typing import Annotated, Any, Literal
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.trustedhost import TrustedHostMiddleware

from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from . import album_archive, developed
from .raw_development import DevelopRequest, DevelopmentError, develop, engines
from .app_paths import resource_root
from .service_runtime import CONTROL_HEADER, TERMINAL_TASK_STATES, ServiceControl

from .ai_analysis import (
    PROMPT_VERSION,
    _decorate_ai_run,
    _process_exists,
    ai_results_page,
    ai_run_failures,
    ai_run_history,
    ai_run_status,
    backfill_ai_audit_metadata,
    create_ai_failure_retry_run,
    create_ai_run,
    recover_interrupted_ai_runs,
    resume_ai_run,
    update_ai_review,
    write_ai_run_report,
)
from .ai_audit import (
    ai_audit_facets,
    create_fixed_benchmark,
    fixed_benchmark_summary,
    save_ai_version_review,
)
from .ai_safety import (
    ai_preflight,
    create_pre_ai_database_backup,
    discover_pre_ai_database_backups,
    gpu_status,
)
from .album_routes import create_album_router
from .ingest_routes import create_import_router
from .ingest_tasks import ImportTaskMixin
from .archive import (
    create_archive_baseline,
    integrity_check_history,
    integrity_directory_summary,
    integrity_differences,
    recorded_active_library_status,
    recorded_archive_status,
    run_integrity_check,
    save_integrity_investigation,
    write_integrity_difference_report,
)
from .database import SCHEMA_VERSION, connect, connect_readonly
from .import_batch import begin_import, finish_import, pending_import, validate_target
from .diagnostics import write_diagnostic_bundle
from .editing import (
    EditRecipeError,
    render_edit_preview,
    restore_edit_recipe,
    save_edit_recipe,
)
from .equipment import (
    build_equipment_catalog,
    delete_equipment_item,
    equipment_album_reference_count,
    save_equipment_item,
    save_equipment_ownership,
    set_equipment_visibility,
)
from .exports import ALLOWED_SHARE_EDGES, write_photo_export
from .grouping import (
    SimilarityCaptureNotFoundError,
    SimilarityGroupingError,
    list_similarity_group_revisions,
    restore_similarity_group_revision,
    restore_similarity_grouping,
    save_manual_similarity_grouping,
    set_similarity_override,
)
from .inventory import enrich_metadata, refresh_metadata_profile, scan_library, utc_now
from .lightroom import lightroom_preflight, lightroom_status, write_lightroom_manifest
from .metadata import ExifToolMetadataReader, PillowMetadataReader
from .migration import (
    active_library_root,
    create_migration_plan,
    execute_migration_run,
    migration_preflight,
    migration_status,
    prepare_migration_run,
    switch_active_library,
)
from .pairing import rebuild_captures
from .portable_data import preflight_restore, restore_portable_backup, write_portable_backup
from .restore_recovery import pending_restore_path, recover_inventory_restore
from .quality import (
    analyze_quality,
    backfill_histograms,
    measure_luminance_histogram,
)
from .queries.analysis import query_analysis_overview
from .queries.details import query_capture_detail
from .queries.library import album_selection_index, query_library_captures, query_library_filters
from .queries.overview import query_inbox, query_overview
from .queries.quality import query_quality
from .queries.selection import query_selected_captures
from .queries.similarity import query_similarity_group, query_similarity_groups
from .similarity_batch import (
    apply_low_risk_batch,
    list_audit_groups,
    list_review_batches,
    low_risk_preview,
    save_audit_result,
    undo_review_batch,
)
from .reporting import build_report, write_report
from .reviews import (
    CaptureReviewError,
    CaptureReviewNotFoundError,
    batch_update_capture_reviews,
    begin_selection_session,
    can_review_during_filing,
    save_capture_review,
)
from .settings import Settings, editable_config, save_editable_config
from .statistics import build_statistics
from .structure import rebuild_structure
from .tags import (
    CaptureTagError,
    CaptureTagNotFoundError,
    clear_analysis_subject_tags,
    create_tag_definition,
    delete_tag_definition,
    list_tag_definitions,
    replace_manual_capture_tags,
    sync_analysis_subject_tags,
    update_manual_tag_for_captures,
    update_tag_definition,
)
from .task_incidents import (
    record_task_incident,
    resolve_task_incident,
    save_task_incident_state,
    task_incidents_page,
)
from .thumbnails import ThumbnailCache, ThumbnailCacheUnavailable
from .visual import analyze_visuals
from .work_queue import save_work_item_state, save_work_item_states

SESSION_TOKEN_HEADER = "X-Tangerine-Session"
SAFE_HTTP_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


@dataclass
class TaskState:
    id: str | None = None
    status: str = "idle"
    stage: str = "idle"
    message: str = "等待扫描"
    current: int = 0
    total: int | None = None
    error: str | None = None
    bytes_current: int = 0
    bytes_total: int | None = None
    speed_bytes_per_second: float | None = None
    items_per_second: float | None = None
    eta_seconds: float | None = None
    failure_count: int = 0
    pausable: bool = False
    result: dict[str, Any] | None = None
    review_locked_album_ids: list[int] | None = None


class AiStartRequest(BaseModel):
    mode: Literal["benchmark", "recommended"] = "benchmark"
    limit: int = Field(default=100, ge=1, le=5000)


class AiBenchmarkRequest(BaseModel):
    target_size: int = Field(default=100, ge=10, le=500)


class AiVersionReviewRequest(BaseModel):
    status: Literal["draft", "approved", "rejected"]
    note: str | None = Field(default=None, max_length=1000)


class ReviewUpdateRequest(BaseModel):
    user_rating: int | None = None
    user_pick: bool | None = None
    user_reject: bool = False
    user_note: str | None = None
    selection_reasons: list[str] | None = Field(default=None, max_length=5)
    selection_session_id: int | None = Field(default=None, ge=1)


class BatchReviewUpdateRequest(BaseModel):
    capture_ids: list[int] = Field(min_length=1, max_length=500)
    rating: int | None = Field(default=None, ge=0, le=5)
    selection: Literal["picked", "rejected", "clear"] | None = None


class CaptureTagInput(BaseModel):
    dimension: Literal["subject", "status", "problem", "location"]
    name: str = Field(min_length=1, max_length=40)


class CaptureTagsRequest(BaseModel):
    tags: list[CaptureTagInput] = Field(default_factory=list, max_length=64)


class BatchCaptureTagRequest(CaptureTagInput):
    capture_ids: list[int] = Field(min_length=1, max_length=500)
    action: Literal["add", "remove"] = "add"


class TagDefinitionUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=40)
    active: bool | None = None


class EquipmentOwnershipRequest(BaseModel):
    kind: Literal["camera", "lens", "accessory"]
    key: str = Field(min_length=1, max_length=300)
    owned: bool


class EquipmentItemRequest(BaseModel):
    kind: Literal["camera", "lens", "accessory"]
    key: str | None = Field(default=None, max_length=300)
    brand: str | None = Field(default=None, max_length=100)
    model: str | None = Field(default=None, max_length=200)
    display_name: str | None = Field(default=None, max_length=200)
    category: str | None = Field(default=None, max_length=50)
    section: str | None = Field(default=None, max_length=50)
    notes: str | None = Field(default=None, max_length=1000)
    image_path: str | None = Field(default=None, max_length=1000)
    filter_thread_mm: int | None = Field(default=None, ge=1, le=300)
    thread_mm: int | None = Field(default=None, ge=1, le=300)
    owned: bool = True


class EquipmentDeleteRequest(BaseModel):
    kind: Literal["camera", "lens", "accessory"]
    key: str = Field(min_length=1, max_length=300)


class EquipmentVisibilityRequest(EquipmentDeleteRequest):
    visible: bool


class PhotoExportRequest(BaseModel):
    capture_ids: list[int] = Field(min_length=1, max_length=100)
    max_edge: int = 2048
    quality: int = Field(default=90, ge=70, le=95)
    include_jpeg: bool = True
    include_raw: bool = False
    original_jpeg: bool = False


class LightroomManifestRequest(BaseModel):
    scope: Literal["all", "picked", "rated", "album"] = "picked"
    album_id: int | None = Field(default=None, ge=1)


class AiReviewUpdateRequest(BaseModel):
    user_verdict: Literal["accurate", "partial", "inaccurate"] | None = None
    user_note: str | None = Field(default=None, max_length=2000)


class WorkItemStateRequest(BaseModel):
    status: Literal["pending", "confirmed", "ignored", "snoozed", "resolved"]
    snooze_days: int | None = Field(default=None, ge=1, le=365)
    note: str | None = Field(default=None, max_length=2000)


class BatchWorkItemStateRequest(BaseModel):
    source_kind: Literal["quality", "ai"]
    subject_ids: list[int] = Field(min_length=1, max_length=200)
    status: Literal["pending", "confirmed", "ignored", "snoozed", "resolved"]
    snooze_days: int | None = Field(default=None, ge=1, le=365)


class IntegrityInvestigationRequest(BaseModel):
    scope: Literal["archive", "active"]
    relative_path: str = Field(min_length=1, max_length=2048)
    status: Literal["pending", "confirmed", "ignored", "snoozed", "resolved"]
    snooze_days: int | None = Field(default=None, ge=1, le=365)


class TaskIncidentRequest(BaseModel):
    status: Literal["pending", "confirmed", "ignored", "snoozed", "resolved"]
    snooze_days: int | None = Field(default=None, ge=1, le=365)


class EditRecipeRequest(BaseModel):
    parameters: dict[str, float]
    status: Literal["draft", "accepted", "dismissed"] = "draft"
    note: str | None = Field(default=None, max_length=1000)
    source_analysis_id: int | None = Field(default=None, ge=1)


class ArchiveBaselineRequest(BaseModel):
    name: str | None = None
    note: str | None = "永久保留的原始档案库逻辑基线"


class SimilarityOverrideRequest(BaseModel):
    action: Literal["exclude", "split_before", "auto"]


class SimilarityGroupEditRequest(BaseModel):
    source_group_id: int = Field(ge=1)
    groups: list[list[int]] = Field(max_length=20)
    excluded_ids: list[int] = Field(default_factory=list, max_length=500)


class SimilarityRevisionRestoreRequest(BaseModel):
    use_before: bool = False


class SimilarityBatchApplyRequest(BaseModel):
    group_ids: list[int] = Field(min_length=1, max_length=200)
    album_id: int | None = Field(default=None, ge=1)


class SimilarityAuditRequest(BaseModel):
    status: Literal["confirmed", "problem"]
    note: str | None = Field(default=None, max_length=500)


class MigrationStartRequest(BaseModel):
    plan_id: int
    confirmation: str
    batch_max_files: int = 2000
    batch_max_gb: float = 100.0
    batch_max_minutes: int = 240


class MigrationSwitchRequest(BaseModel):
    run_id: int
    confirmation: str


class LibrarySettingsRequest(BaseModel):
    originals: str = Field(min_length=1, max_length=1000)
    workspace: str = Field(min_length=1, max_length=1000)


class CacheSettingsRequest(BaseModel):
    root: str = Field(min_length=1, max_length=1000)
    max_size_gb: int = Field(ge=1, le=4096)
    thumbnail_max_size_gb: int = Field(ge=1, le=4096)


class LightroomSettingsRequest(BaseModel):
    catalog_root: str = Field(default="", max_length=1000)
    catalog_backup_root: str = Field(default="", max_length=1000)


class AnalysisSettingsRequest(BaseModel):
    raw_extensions: list[str] = Field(min_length=1, max_length=40)
    burst_time_gap_seconds: float = Field(gt=0, le=60)
    metadata_batch_size: int = Field(ge=1, le=1000)


class ToolSettingsRequest(BaseModel):
    exiftool: str = Field(default="", max_length=1000)


class ModelSettingsRequest(BaseModel):
    python: str = Field(default="", max_length=1000)
    vision_language_model: str = Field(default="", max_length=1000)
    quantization: Literal["none", "int8"] = "none"
    gpu_memory_limit_gb: int = Field(ge=1, le=256)
    max_new_tokens: int = Field(ge=1, le=8192)
    image_max_edge: int = Field(ge=512, le=2048)


class AppSettingsRequest(BaseModel):
    library: LibrarySettingsRequest
    cache: CacheSettingsRequest
    lightroom: LightroomSettingsRequest
    analysis: AnalysisSettingsRequest
    tools: ToolSettingsRequest
    models: ModelSettingsRequest


class DirectoryPickerRequest(BaseModel):
    initial_path: str = Field(default="", max_length=1000)
    title: str = Field(default="选择目录", min_length=1, max_length=80)


class PortableRestoreRequest(BaseModel):
    backup: dict[str, Any]
    confirmation: str = Field(default="", max_length=40)


class TaskCancelled(RuntimeError):
    pass


def _task_kind_for_stage(stage: str) -> str:
    if stage.startswith("migration-"):
        return "migration"
    if stage.startswith("ai-"):
        return "ai"
    if stage.startswith("detail-"):
        return "detail"
    if stage == "quality":
        return "quality"
    if stage in {"duplicates", "fingerprints"}:
        return "visual"
    if stage in {
        "indexing", "metadata", "pairing", "structure", "album", "reporting"
    }:
        return "scan"
    return "system"


def _safe_task_error_code(error: Any) -> str:
    value = str(error or "TaskFailure")
    return value if re.fullmatch(r"[A-Za-z][A-Za-z0-9_.-]{0,79}", value) else "TaskFailure"


class ScanTaskManager(ImportTaskMixin):
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._lock = Lock()
        self._state = TaskState()
        self._cancel = Event()
        self._pause = Event()
        self._process: subprocess.Popen[Any] | None = None
        self._migration_thread_active = False
        self._migration_run_id: int | None = None
        self._ai_run_id: int | None = None
        self._task_outcomes: list[
            tuple[tuple[str, str, str] | None, str | None]
        ] = []
        self.archive_recovery_error: str | None = None
        try:
            unfinished = album_archive.pending(settings)
        except album_archive.ArchiveRecordError as exc:
            self.archive_recovery_error = str(exc)
            self._state = TaskState(status='paused', stage='archive-recovery',
                                    message=str(exc), error='ArchiveRecordError')
            unfinished = None
        if unfinished:
            self._state = TaskState(
                id=unfinished['id'], status='paused', stage='album-archive',
                message='相册归档未完成，请在对应相册继续归档',
                result={'album_id': unfinished['album_id']},
            )

        if self._state.status == 'idle' and settings.database_path.is_file():
            self.recover_import_job()
        if self._state.status == 'idle' and settings.database_path.is_file():
            with closing(connect_readonly(settings.database_path)) as connection:
                batch = pending_import(connection)
            if batch:
                self._state = TaskState(status='failed', stage='import-recovery',
                    message=f"图库更新未完成，请在相册“{batch['album_name']}”中继续扫描",
                    result={'album_id': batch['album_id']})

    def preview_album_archive(self, album_id: int) -> dict[str, Any]:
        with self._lock:
            if self._state.status in {'running', 'paused'} and self._state.stage != 'album-archive':
                raise ValueError('请先完成当前后台任务')
            with closing(connect_readonly(self.settings.database_path)) as connection:
                return album_archive.preview(connection, self.settings, album_id)

    def start_album_archive(self, plan_id: str, confirmation: str) -> dict[str, Any]:
        with self._lock:
            if self._state.status == 'running' or (
                self._state.status == 'paused' and self._state.stage != 'album-archive'
            ):
                raise ValueError('已有运行或暂停的后台任务')
            with closing(connect_readonly(self.settings.database_path)) as connection:
                plan = album_archive.prepare(connection, self.settings, plan_id, confirmation)
            self._state = TaskState(id=plan_id, status='running', stage='album-archive',
                                    review_locked_album_ids=[plan['album_id']],
                                    message='正在归档相册：复制并校验照片', total=len(plan['items']))
        Thread(target=self._run_album_archive, args=(plan,), daemon=True).start()
        return self.snapshot()

    def _run_album_archive(self, plan: dict[str, Any]) -> None:
        connection = None
        try:
            connection = connect(self.settings.database_path)
            result = album_archive.execute(connection, self.settings, plan,
                lambda current, total, phase: self._update(current=current, total=total,
                    message=f'相册归档 · {phase}：{current} / {total}'))
            self._update(status='complete', stage='album-archive',
                         message='相册归档完成，已清理对应待整理文件', result=result)
        except Exception as exc:
            plan['status'] = 'pending'
            plan['error'] = str(exc)
            try:
                album_archive._save(self.settings, plan)
            except OSError:
                pass  # The durable pending receipt still prevents a new scan.
            self._update(status='paused', stage='album-archive',
                         message='相册归档未完成；源文件或校验副本已保留，请返回相册继续处理',
                         error=type(exc).__name__, result={'album_id': plan['album_id']})
        finally:
            if connection is not None:
                connection.close()

    def attach_ai_run(self, run_id: int) -> None:
        connection = connect_readonly(self.settings.database_path)
        try:
            run = ai_run_status(connection, run_id)
        finally:
            connection.close()
        if run["status"] not in {
            "queued", "running", "pause_requested", "cancel_requested"
        }:
            return
        processed = run["completed_count"] + run["failed_count"]
        with self._lock:
            self._ai_run_id = run_id
            self._state = TaskState(
                id=f"reattached-ai-{run_id}", status="running", stage="ai-analysis",
                message=f"已重新连接模型任务：{processed:,} / {run['requested_count']:,}",
                current=processed, total=run["requested_count"],
                failure_count=run["failed_count"], pausable=True,
            )
        Thread(target=self._monitor_attached_ai, args=(run_id,), daemon=True).start()

    def _monitor_attached_ai(self, run_id: int) -> None:
        connection: sqlite3.Connection | None = None
        try:
            connection = connect(self.settings.database_path)
            while True:
                row = connection.execute(
                    "SELECT * FROM ai_runs WHERE id=?", (run_id,)
                ).fetchone()
                if row is None:
                    self._update(
                        status="failed", stage="failed", pausable=False,
                        error="重新连接的模型任务不存在",
                    )
                    return
                run = _decorate_ai_run(connection, row)
                processed = run["processed_count"]
                status = run["status"]
                if status in {"queued", "running", "pause_requested", "cancel_requested"}:
                    if not _process_exists(run["worker_pid"]):
                        recover_interrupted_ai_runs(connection)
                        continue
                    self._update(
                        status="running", stage="ai-analysis", current=processed,
                        total=run["requested_count"], failure_count=run["failed_count"],
                        items_per_second=(
                            1.0 / run["average_seconds_per_photo"]
                            if run["average_seconds_per_photo"] else None
                        ),
                        eta_seconds=run["estimated_remaining_seconds"],
                        pausable=status not in {"pause_requested", "cancel_requested"},
                        message=(
                            "将在当前照片完成后安全暂停模型任务…"
                            if status == "pause_requested" else
                            "将在当前照片完成后安全取消模型任务…"
                            if status == "cancel_requested" else
                            f"本地大模型分析：{processed:,} / {run['requested_count']:,}"
                        ),
                    )
                    time.sleep(1.0)
                    continue
                messages = {
                    "complete": f"本地大模型分析完成：{run['completed_count']:,} 成功，{run['failed_count']:,} 失败",
                    "paused": f"模型任务已安全暂停：{run['completed_count']:,} 张完成，可继续",
                    "cancelled": "模型任务已安全取消；已完成结果保留",
                    "failed": "本地大模型分析失败",
                }
                self._update(
                    status=status, stage=f"ai-{status}", current=processed,
                    total=run["requested_count"], failure_count=run["failed_count"],
                    eta_seconds=0.0 if status == "complete" else None,
                    pausable=False, message=messages.get(status, f"模型任务：{status}"),
                    error="AiWorkerFailure" if run["error"] else None,
                )
                return
        except Exception as exc:
            self._update(
                status="failed", stage="ai-failed", pausable=False,
                message="模型任务监控失败", error=type(exc).__name__,
            )
        finally:
            if self._state.status != "paused":
                self._ai_run_id = None
            if connection is not None:
                connection.close()
            self._flush_task_outcomes()

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return asdict(self._state)

    def _update(self, **changes: Any) -> None:
        incident: tuple[str, str, str] | None = None
        resolved_kind: str | None = None
        with self._lock:
            previous_status = self._state.status
            previous_stage = self._state.stage
            if changes.get("status") == "failed" and "error" in changes:
                changes["error"] = _safe_task_error_code(changes["error"])
            if changes.get("status") == "failed":
                changes["pausable"] = False
            for key, value in changes.items():
                setattr(self._state, key, value)
            if self._state.status == "failed" and previous_status != "failed":
                incident = (
                    _task_kind_for_stage(previous_stage),
                    _safe_task_error_code(self._state.error),
                    self._state.message,
                )
            elif self._state.status == "complete" and previous_status != "complete":
                resolved_kind = _task_kind_for_stage(previous_stage)
            if incident is not None or resolved_kind is not None:
                self._task_outcomes.append((incident, resolved_kind))

    def _flush_task_outcomes(self) -> None:
        with self._lock:
            outcomes = self._task_outcomes
            self._task_outcomes = []
        if not outcomes:
            return
        try:
            connection = connect(self.settings.database_path)
            try:
                for incident, resolved_kind in outcomes:
                    if incident is not None:
                        record_task_incident(connection, *incident)
                    elif resolved_kind is not None:
                        resolve_task_incident(connection, resolved_kind)
            finally:
                connection.close()
        except (OSError, sqlite3.Error, ValueError):
            # Incident bookkeeping must never turn the original task result into
            # another failure or interfere with an in-progress recovery.
            pass

    def _progress(self, **changes: Any) -> None:
        if self._cancel.is_set():
            raise TaskCancelled("任务已由用户取消")
        self._update(**changes)

    def cancel(self) -> dict[str, Any]:
        with self._lock:
            ai_run_id = (
                self._ai_run_id
                if self._state.stage.startswith("ai-")
                and self._state.status in {"running", "paused"}
                else None
            )
            ai_was_paused = self._state.status == "paused"
        if ai_run_id is not None:
            connection = connect(self.settings.database_path)
            try:
                if ai_was_paused:
                    connection.execute(
                        """
                        UPDATE ai_analyses SET status='cancelled', finished_at=?
                        WHERE run_id=? AND status != 'complete'
                        """,
                        (utc_now(), ai_run_id),
                    )
                    connection.execute(
                        "UPDATE ai_runs SET status='cancelled', finished_at=? WHERE id=?",
                        (utc_now(), ai_run_id),
                    )
                    connection.commit()
                    self._update(
                        status="cancelled", stage="ai-cancelled", pausable=False,
                        message="模型任务已取消；已完成结果保留",
                    )
                else:
                    connection.execute(
                        "UPDATE ai_runs SET status='cancel_requested' WHERE id=?",
                        (ai_run_id,),
                    )
                    connection.commit()
                    self._update(message="将在当前照片完成后安全取消模型任务…")
            finally:
                connection.close()
            return self.snapshot()
        inactive_migration_run: int | None = None
        with self._lock:
            if self._state.status not in {"running", "paused"}:
                raise RuntimeError("当前没有正在运行的任务")
            if (
                self._state.status == "paused"
                and self._state.stage.startswith("migration")
                and not self._migration_thread_active
            ):
                inactive_migration_run = self._migration_run_id
                self._state.status = "cancelled"
                self._state.stage = "migration-cancelled"
                self._state.pausable = False
                self._state.message = "已取消自动暂停的迁移任务；断点仍保留"
            else:
                self._cancel.set()
                self._state.status = "running"
                self._state.message = "正在安全停止任务…"
        if inactive_migration_run is not None:
            connection = connect(self.settings.database_path)
            try:
                connection.execute(
                    "UPDATE migration_runs SET status='cancelled', error=? WHERE id=?",
                    ("用户在批次间取消；可继续", inactive_migration_run),
                )
                connection.execute(
                    """UPDATE migration_plans SET status='paused'
                       WHERE id=(SELECT plan_id FROM migration_runs WHERE id=?)""",
                    (inactive_migration_run,),
                )
                connection.commit()
            finally:
                connection.close()
        return self.snapshot()

    def pause(self) -> dict[str, Any]:
        with self._lock:
            ai_run_id = (
                self._ai_run_id
                if self._state.status == "running"
                and self._state.stage.startswith("ai-")
                and self._state.pausable
                else None
            )
        if ai_run_id is not None:
            connection = connect(self.settings.database_path)
            try:
                connection.execute(
                    "UPDATE ai_runs SET status='pause_requested' WHERE id=?", (ai_run_id,)
                )
                connection.commit()
            finally:
                connection.close()
            self._update(message="将在当前照片完成后安全暂停模型任务…")
            return self.snapshot()
        with self._lock:
            if self._state.status != "running" or not self._state.pausable:
                raise RuntimeError("当前任务不支持暂停")
            self._pause.set()
            self._state.message = (
                "正在暂停详情数据补全…"
                if self._state.stage.startswith("detail-")
                else "正在安全暂停迁移任务…"
            )
        return self.snapshot()

    def resume_detail_backfill(self) -> dict[str, Any]:
        with self._lock:
            if self._state.status != "paused" or not self._state.stage.startswith("detail-"):
                raise RuntimeError("当前没有已暂停的详情数据补全任务")
            self._pause.clear()
            self._state.status = "running"
            self._state.message = "正在继续补全详情数据…"
        return self.snapshot()

    def start_migration(
        self, plan_id: int, confirmation: str,
        batch_max_files: int, batch_max_gb: float, batch_max_minutes: int,
    ) -> dict[str, Any]:
        with self._lock:
            if self._state.status in {"running", "paused"}:
                raise RuntimeError("已有后台任务正在运行")
        connection = connect(self.settings.database_path)
        try:
            prepared = prepare_migration_run(
                connection, plan_id, confirmation,
                batch_max_files=batch_max_files,
                batch_max_bytes=int(batch_max_gb * 1024**3),
                batch_max_seconds=batch_max_minutes * 60,
            )
        finally:
            connection.close()
        return self._launch_migration(int(prepared["run_id"]), int(prepared["total_bytes"]))

    def resume_migration(self, run_id: int) -> dict[str, Any]:
        with self._lock:
            if self._state.status == "paused" and (
                not self._state.stage.startswith("migration")
                or self._migration_run_id != run_id
            ):
                raise RuntimeError("只能继续当前已暂停的迁移任务")
            if (
                self._state.status == "paused"
                and self._migration_thread_active
                and self._pause.is_set()
            ):
                self._pause.clear()
                self._state.status = "running"
                self._state.message = "正在继续安全复制…"
                return asdict(self._state)
            if self._state.status == "running":
                raise RuntimeError("已有后台任务正在运行")
        connection = connect(self.settings.database_path)
        try:
            run = connection.execute(
                "SELECT total_bytes FROM migration_runs WHERE id=?", (run_id,)
            ).fetchone()
            if run is None:
                raise ValueError("迁移任务不存在")
            total_bytes = int(run["total_bytes"])
        finally:
            connection.close()
        return self._launch_migration(run_id, total_bytes)

    def _launch_migration(self, run_id: int, total_bytes: int) -> dict[str, Any]:
        with self._lock:
            task_id = uuid4().hex
            self._state = TaskState(
                id=task_id, status="running", stage="migration-copy",
                message="正在执行安全复制与逐文件校验…", bytes_total=total_bytes,
                pausable=True,
            )
            self._cancel.clear()
            self._pause.clear()
            self._migration_thread_active = True
            self._migration_run_id = run_id
        Thread(target=self._run_migration, args=(run_id,), daemon=True).start()
        return self.snapshot()

    def _run_migration(self, run_id: int) -> None:
        connection: sqlite3.Connection | None = None
        try:
            connection = connect(self.settings.database_path)
            def update(values: dict[str, Any]) -> None:
                if values.get("status") == "paused":
                    self._update(status="paused", message="迁移已暂停；临时文件保留用于续传")
                    return
                if values.get("status") == "auditing":
                    self._update(
                        status="running", stage="migration-audit",
                        current=int(values.get("current", 0)), total=values.get("total"),
                        message=f"正在执行全库审计：{values.get('current', 0):,} / {values.get('total', 0):,}",
                    )
                    return
                self._update(
                    status="running", stage="migration-copy",
                    bytes_current=int(values.get("copied_bytes", self._state.bytes_current)),
                    speed_bytes_per_second=values.get("speed_bytes_per_second"),
                    eta_seconds=values.get("eta_seconds"),
                    message=f"正在复制：{values.get('source_relative', '')}",
                )

            result = execute_migration_run(
                connection, run_id,
                pause_requested=self._pause.is_set,
                cancel_requested=self._cancel.is_set,
                progress=update,
            )
            if result["status"] == "audited":
                self._update(
                    status="complete", stage="migration-audited", pausable=False,
                    current=result["total"], total=result["total"],
                    message="迁移复制与全库审计已通过；尚未切换活动图库",
                )
            elif result["status"] == "cancelled":
                self._update(
                    status="cancelled", stage="migration-cancelled", pausable=False,
                    message=result["message"],
                )
            elif result["status"] == "paused":
                labels = {"files": "文件数", "bytes": "数据量", "time": "运行时长"}
                with self._lock:
                    self._migration_thread_active = False
                self._update(
                    status="paused", stage="migration-batch-paused", pausable=False,
                    message=(
                        f"本批已安全完成 {result['batch_files']:,} 个文件，"
                        f"达到{labels.get(result['reason'], '批次')}上限"
                    ),
                )
            else:
                self._update(
                    status="failed", stage="migration-failed", pausable=False,
                    failure_count=int(result.get("failed", result.get("audit_failed", 0))),
                    message="迁移任务存在失败文件，已保留失败清单与断点",
                )
        except Exception as exc:
            self._update(
                status="failed", stage="migration-failed", pausable=False,
                message="迁移任务失败", error=type(exc).__name__,
            )
        finally:
            with self._lock:
                if self._state.status != "running":
                    self._migration_thread_active = False
            if connection is not None:
                connection.close()
            self._flush_task_outcomes()

    def start(self, album_id: int) -> dict[str, Any]:
        with self._lock:
            if self._state.status in {"running", "paused"}:
                raise RuntimeError("已有扫描任务正在运行")
            connection = connect_readonly(self.settings.database_path)
            try:
                if connection.execute(
                    "SELECT 1 FROM events WHERE id=? AND status!='archived'", (album_id,)
                ).fetchone() is None:
                    raise ValueError("目标相册不存在")
                validate_target(pending_import(connection), album_id, self.settings.originals)
            finally:
                connection.close()
            task_id = uuid4().hex
            self._state = TaskState(
                id=task_id,
                status="running",
                stage="indexing",
                message="正在核对文件…",
            )
            self._cancel.clear()
        Thread(target=self._run, args=(task_id, album_id), daemon=True).start()
        return self.snapshot()

    def start_visual(self) -> dict[str, Any]:
        with self._lock:
            if self._state.status in {"running", "paused"}:
                raise RuntimeError("已有后台任务正在运行")
            task_id = uuid4().hex
            self._state = TaskState(
                id=task_id,
                status="running",
                stage="duplicates",
                message="正在核对精确重复候选…",
            )
            self._cancel.clear()
        Thread(target=self._run_visual, args=(task_id,), daemon=True).start()
        return self.snapshot()

    def _run_visual(self, task_id: str) -> None:
        connection: sqlite3.Connection | None = None
        try:
            connection = connect(self.settings.database_path)
            def update(stage: str, current: int, total: int) -> None:
                label = "执行图库完整性核对" if stage == "duplicates" else "生成画面指纹"
                self._progress(
                    stage=stage, current=current, total=total,
                    message=f"{label}：{current:,} / {total:,}",
                )

            result = analyze_visuals(
                connection, progress=update,
                burst_time_gap_seconds=self.settings.burst_time_gap_seconds,
                exiftool=self.settings.find_exiftool(),
                metadata_batch_size=self.settings.metadata_batch_size,
            )
            self._update(
                status="complete", stage="complete", current=1, total=1,
                message=(
                    f"视觉预筛完成：{result['duplicate_groups']:,} 组精确重复，"
                    f"{result['similarity_groups']:,} 组相似连拍"
                ),
            )
        except TaskCancelled:
            self._update(status="cancelled", stage="cancelled", message="视觉预筛已取消")
        except Exception as exc:
            self._update(
                status="failed", stage="failed", message="视觉预筛失败",
                error=type(exc).__name__,
            )
        finally:
            if connection is not None:
                connection.close()
            self._flush_task_outcomes()

    def start_quality(self) -> dict[str, Any]:
        with self._lock:
            if self._state.status in {"running", "paused"}:
                raise RuntimeError("已有后台任务正在运行")
            task_id = uuid4().hex
            self._state = TaskState(
                id=task_id, status="running", stage="quality",
                message="正在准备技术质量分析…",
            )
            self._cancel.clear()
        Thread(target=self._run_quality, args=(task_id,), daemon=True).start()
        return self.snapshot()

    def _run_quality(self, task_id: str) -> None:
        connection: sqlite3.Connection | None = None
        try:
            connection = connect(self.settings.database_path)
            result = analyze_quality(
                connection,
                progress=lambda current, total: self._progress(
                    stage="quality", current=current, total=total,
                    message=f"技术质量分析：{current:,} / {total:,}",
                ),
            )
            self._update(
                status="complete", stage="complete", current=1, total=1,
                message=(
                    f"技术质量分析完成：{result['quality_updated']:,} 张更新，"
                    f"{result['recommended_picks']:,} 张组内推荐"
                ),
            )
        except TaskCancelled:
            self._update(status="cancelled", stage="cancelled", message="技术质量分析已取消")
        except Exception as exc:
            self._update(
                status="failed", stage="failed", message="技术质量分析失败",
                error=type(exc).__name__,
            )
        finally:
            if connection is not None:
                connection.close()
            self._flush_task_outcomes()

    def start_detail_backfill(self) -> dict[str, Any]:
        exiftool = self.settings.find_exiftool()
        if exiftool is None:
            raise RuntimeError("扩展元数据补全需要 ExifTool")
        with self._lock:
            if self._state.status in {"running", "paused"}:
                raise RuntimeError("已有后台任务正在运行")
            task_id = uuid4().hex
            self._state = TaskState(
                id=task_id, status="running", stage="detail-metadata",
                message="正在准备扩展拍摄信息补全…", pausable=True,
            )
            self._cancel.clear()
            self._pause.clear()
        Thread(
            target=self._run_detail_backfill, args=(task_id, exiftool), daemon=True
        ).start()
        return self.snapshot()

    def _detail_progress(self, stage: str, current: int, total: int) -> None:
        if self._cancel.is_set():
            raise TaskCancelled("详情数据补全已由用户取消")
        while self._pause.is_set():
            self._update(
                status="paused", stage=stage, current=current, total=total,
                message=f"详情数据补全已暂停：{current:,} / {total:,}",
            )
            if self._cancel.wait(0.2):
                raise TaskCancelled("详情数据补全已由用户取消")
        self._update(
            status="running", stage=stage, current=current, total=total,
            message=f"详情数据补全：{current:,} / {total:,}",
        )

    def _run_detail_backfill(self, task_id: str, exiftool: Path) -> None:
        connection: sqlite3.Connection | None = None
        try:
            connection = connect(self.settings.database_path)
            metadata = refresh_metadata_profile(
                connection,
                ExifToolMetadataReader(exiftool, self.settings.metadata_batch_size),
                progress=lambda current, total: self._detail_progress(
                    "detail-metadata", current, total
                ),
            )
            self._update(
                stage="detail-histograms", current=0, total=None,
                message="扩展拍摄信息已完成，正在补全 JPG 亮度直方图…",
            )
            histograms = backfill_histograms(
                connection,
                progress=lambda current, total: self._detail_progress(
                    "detail-histograms", current, total
                ),
                exiftool=exiftool,
                batch_size=self.settings.metadata_batch_size,
            )
            result = {**metadata, **histograms}
            self._update(
                status="complete", stage="complete", pausable=False,
                current=1, total=1, result=result,
                message=(
                    f"详情数据补全完成：{metadata['metadata_updated']:,} 个文件元数据，"
                    f"{histograms['histograms_updated']:,} 张直方图"
                ),
            )
        except TaskCancelled:
            self._update(
                status="cancelled", stage="cancelled", pausable=False,
                message="详情数据补全已取消；已完成的数据已保留",
            )
        except Exception as exc:
            self._update(
                status="failed", stage="failed", pausable=False,
                message="详情数据补全失败", error=type(exc).__name__,
            )
        finally:
            if connection is not None:
                connection.close()
            self._flush_task_outcomes()

    def start_ai(self, mode: str, limit: int, config_path: Path) -> dict[str, Any]:
        preflight = ai_preflight(self.settings)
        if not preflight["ready"]:
            raise RuntimeError("；".join(preflight["blockers"]))
        with self._lock:
            if self._state.status in {"running", "paused"}:
                raise RuntimeError("已有后台任务正在运行")
            task_id = uuid4().hex
            self._state = TaskState(
                id=task_id, status="running", stage="ai-preparing",
                message="正在创建本地大模型任务…", pausable=True,
            )
            self._cancel.clear()
        Thread(
            target=self._run_ai,
            args=(task_id, mode, limit, config_path, None), daemon=True,
        ).start()
        return self.snapshot()

    def resume_ai(self, run_id: int, config_path: Path) -> dict[str, Any]:
        preflight = ai_preflight(self.settings)
        if not preflight["ready"]:
            raise RuntimeError("；".join(preflight["blockers"]))
        with self._lock:
            if self._state.status == "paused" and (
                not self._state.stage.startswith("ai-") or self._ai_run_id != run_id
            ):
                raise RuntimeError("只能继续当前已暂停的模型任务")
            if self._state.status == "running":
                raise RuntimeError("已有后台任务正在运行")
            task_id = uuid4().hex
            self._state = TaskState(
                id=task_id, status="running", stage="ai-preparing",
                message=f"正在继续模型任务 {run_id}…", pausable=True,
            )
            self._cancel.clear()
        Thread(
            target=self._run_ai,
            args=(task_id, "benchmark", 1, config_path, run_id), daemon=True,
        ).start()
        return self.snapshot()

    def retry_ai_failures(self, run_id: int, config_path: Path) -> dict[str, Any]:
        preflight = ai_preflight(self.settings)
        if not preflight["ready"]:
            raise RuntimeError("；".join(preflight["blockers"]))
        with self._lock:
            if self._state.status in {"running", "paused"}:
                raise RuntimeError("已有后台任务正在运行")
            task_id = uuid4().hex
            self._state = TaskState(
                id=task_id, status="running", stage="ai-preparing",
                message=f"正在为任务 {run_id} 创建失败项重试…", pausable=True,
            )
            self._cancel.clear()
        Thread(
            target=self._run_ai,
            args=(task_id, "retry", 1, config_path, None, run_id), daemon=True,
        ).start()
        return self.snapshot()

    def _run_ai(
        self, task_id: str, mode: str, limit: int,
        config_path: Path, existing_run_id: int | None,
        failed_source_run_id: int | None = None,
    ) -> None:
        connection: sqlite3.Connection | None = None
        try:
            connection = connect(self.settings.database_path)
            if existing_run_id is not None:
                run = resume_ai_run(connection, existing_run_id)
            elif failed_source_run_id is not None:
                run = create_ai_failure_retry_run(
                    connection, failed_source_run_id,
                    self.settings.ai_model_path,  # type: ignore[arg-type]
                    self.settings.ai_quantization,
                )
            else:
                run = create_ai_run(
                    connection, self.settings.ai_model_path, mode, limit,  # type: ignore[arg-type]
                    self.settings.ai_quantization,
                )
            run_id = int(run["run_id"])
            self._ai_run_id = run_id
            total = int(run["requested_count"])
            self._update(
                stage="ai-backup", current=0, total=total,
                message="正在创建分析前数据库备份…",
            )
            backup_path = create_pre_ai_database_backup(self.settings, run_id)
            connection.execute(
                """
                INSERT INTO ai_run_backups(
                    run_id, created_at, path, size_bytes, integrity_status
                ) VALUES (?, ?, ?, ?, 'ok')
                """,
                (run_id, utc_now(), str(backup_path), backup_path.stat().st_size),
            )
            connection.commit()
            self._update(
                stage="ai-loading", current=0, total=total,
                message=(
                    f"数据库已备份到 {backup_path.name}；正在加载本地 Qwen3-VL，"
                    f"计划分析 {total:,} 张…"
                ),
            )
            project_root = resource_root()
            environment = os.environ.copy()
            existing_path = environment.get("PYTHONPATH", "")
            environment["PYTHONPATH"] = str(project_root / "src") + (
                os.pathsep + existing_path if existing_path else ""
            )
            environment["HF_HUB_OFFLINE"] = "1"
            environment["TRANSFORMERS_OFFLINE"] = "1"
            environment["PYTHONUTF8"] = "1"
            environment["PYTHONIOENCODING"] = "utf-8"
            command = [
                str(self.settings.ai_python), "-m", "tangerine_photo_assistant.ai_worker",
                "--config", str(config_path.resolve()), "--run-id", str(run_id),
            ]
            log_path = self.settings.reports_path / f"ai-run-{run_id}.log"
            error_path = self.settings.reports_path / f"ai-run-{run_id}-error.log"
            self.settings.reports_path.mkdir(parents=True, exist_ok=True)
            with log_path.open("a", encoding="utf-8") as output, error_path.open(
                "a", encoding="utf-8"
            ) as errors:
                marker = f"\n=== worker start {utc_now()} ===\n"
                output.write(marker)
                errors.write(marker)
                output.flush()
                errors.flush()
                process = subprocess.Popen(
                    command, cwd=project_root, env=environment,
                    stdout=output, stderr=errors,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                self._process = process
                while process.poll() is None:
                    if self._cancel.is_set():
                        process.terminate()
                        try:
                            process.wait(timeout=10)
                        except subprocess.TimeoutExpired:
                            process.kill()
                        connection.execute(
                            """
                            UPDATE ai_analyses SET status='cancelled', finished_at=?
                            WHERE run_id=? AND status IN ('queued', 'running')
                            """,
                            (utc_now(), run_id),
                        )
                        connection.execute(
                            "UPDATE ai_runs SET status='cancelled', finished_at=? WHERE id=?",
                            (utc_now(), run_id),
                        )
                        connection.commit()
                        raise TaskCancelled("模型任务已由用户取消")
                    status = connection.execute(
                        """
                        SELECT ar.status, ar.completed_count, ar.failed_count,
                               AVG(
                                   CASE WHEN aa.started_at IS NOT NULL
                                             AND aa.finished_at IS NOT NULL
                                        THEN (julianday(aa.finished_at) -
                                              julianday(aa.started_at)) * 86400.0
                                   END
                               ) AS average_seconds
                        FROM ai_runs ar
                        LEFT JOIN ai_analyses aa ON aa.run_id = ar.id
                        WHERE ar.id=?
                        GROUP BY ar.id
                        """,
                        (run_id,),
                    ).fetchone()
                    completed = (status["completed_count"] + status["failed_count"]) if status else 0
                    average_seconds = status["average_seconds"] if status else None
                    self._update(
                        stage="ai-analysis", current=completed, total=total,
                        failure_count=(status["failed_count"] if status else 0),
                        items_per_second=(
                            1.0 / average_seconds if average_seconds else None
                        ),
                        eta_seconds=(
                            max(0, total - completed) * average_seconds
                            if average_seconds else None
                        ),
                        message=f"本地大模型分析：{completed:,} / {total:,}",
                    )
                    time.sleep(1.0)
                self._process = None
            final = connection.execute(
                "SELECT status, completed_count, failed_count, error FROM ai_runs WHERE id=?",
                (run_id,),
            ).fetchone()
            if final is not None and final["status"] == "paused":
                self._update(
                    status="paused", stage="ai-paused", pausable=False,
                    failure_count=final["failed_count"], eta_seconds=None,
                    message=(
                        f"模型任务已安全暂停：{final['completed_count']:,} 张完成，"
                        "可从历史任务继续"
                    ),
                )
                return
            if final is not None and final["status"] == "cancelled":
                self._update(
                    status="cancelled", stage="ai-cancelled", pausable=False,
                    failure_count=final["failed_count"], eta_seconds=None,
                    message="模型任务已安全取消；已完成结果保留",
                )
                return
            if process.returncode not in (0, 2) or final is None or final["status"] == "failed":
                raise RuntimeError(final["error"] if final and final["error"] else "模型进程异常退出")
            self._update(
                status="complete", stage="complete", current=total, total=total,
                failure_count=final["failed_count"], eta_seconds=0.0, pausable=False,
                message=(
                    f"本地大模型分析完成：{final['completed_count']:,} 成功，"
                    f"{final['failed_count']:,} 失败"
                ),
            )
        except TaskCancelled:
            self._update(status="cancelled", stage="cancelled", message="本地大模型任务已取消")
        except Exception as exc:
            self._update(
                status="failed", stage="failed", message="本地大模型分析失败",
                error=type(exc).__name__,
            )
        finally:
            self._process = None
            if self._state.status != "paused":
                self._ai_run_id = None
            if connection is not None:
                connection.close()
            self._flush_task_outcomes()

    def _run(self, task_id: str, album_id: int) -> None:
        connection: sqlite3.Connection | None = None
        try:
            connection = connect(self.settings.database_path)
            batch = begin_import(connection, album_id, self.settings.originals)
            run_id = scan_library(
                connection,
                self.settings,
                metadata_reader=None,
                progress=lambda count: self._progress(
                    current=count, message=f"已核对 {count:,} 个文件"
                ),
            )
            exiftool = self.settings.find_exiftool()
            self._update(
                stage="metadata",
                current=0,
                total=None,
                message="正在读取新增照片的拍摄参数…",
            )
            metadata_reader = (
                ExifToolMetadataReader(exiftool, self.settings.metadata_batch_size)
                if exiftool is not None else PillowMetadataReader()
            )
            enrich_metadata(
                connection,
                self.settings,
                metadata_reader,
                progress=lambda current, total: self._progress(
                    current=current,
                    total=total,
                    message=f"已读取 {current:,} / {total:,} 个新增文件",
                ),
            )
            self._update(stage="pairing", message="正在配对 JPG 与 RAW…")
            rebuild_captures(connection)
            self._update(stage="album", message="正在把新增照片归入目标相册…")
            assigned_count = finish_import(connection, batch)
            self._update(stage="structure", message="正在更新相册建议与连拍候选…")
            rebuild_structure(connection, self.settings.burst_time_gap_seconds)
            self._update(stage="reporting", message="正在更新审计报告…")
            write_report(build_report(connection), self.settings.reports_path)
            self._update(
                status="complete",
                stage="complete",
                message=f"图库更新完成：{assigned_count:,} 张新增照片已归入相册",
                result={
                    "scan_run_id": run_id,
                    "album_id": album_id,
                    "assigned_count": assigned_count,
                },
            )
        except TaskCancelled:
            self._update(status="cancelled", stage="cancelled", message="扫描已取消")
        except Exception as exc:
            self._update(
                status="failed",
                stage="failed",
                message="扫描失败，请排除故障后在原相册重试",
                error=type(exc).__name__,
            )
        finally:
            if connection is not None:
                connection.close()
            self._flush_task_outcomes()


def _query_overview(settings: Settings) -> dict[str, Any]:
    return query_overview(settings.database_path, settings.daily_review_budget)


def _query_inbox(settings: Settings, limit: int) -> dict[str, Any]:
    return query_inbox(settings.database_path, limit)


def _query_library_captures(
    settings: Settings,
    limit: int,
    offset: int,
    *,
    album_id: int | None = None,
    capture_id: int | None = None,
    collection_id: int | None = None,
    unassigned_only: bool = False,
    paired_only: bool = False,
    category: str | None = None,
    camera_model: str | None = None,
    lens_model: str | None = None,
    rating: int | None = None,
    selection: str | None = None,
    quality: str | None = None,
    tag_subject: str | None = None,
    tag_status: str | None = None,
    tag_problem: str | None = None,
    tag_location: str | None = None,
    selection_reason: str | None = None,
    model_problem: str | None = None,
    review_condition: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    search: str | None = None,
    sort: str = "newest",
    collapse_groups: bool = False,
    locate_id: int | None = None,
) -> dict[str, Any]:
    return query_library_captures(
        settings.database_path,
        limit,
        offset,
        album_id=album_id,
        capture_id=capture_id,
        collection_id=collection_id,
        unassigned_only=unassigned_only,
        paired_only=paired_only,
        category=category,
        camera_model=camera_model,
        lens_model=lens_model,
        rating=rating,
        selection=selection,
        quality=quality,
        tag_subject=tag_subject,
        tag_status=tag_status,
        tag_problem=tag_problem,
        tag_location=tag_location,
        selection_reason=selection_reason,
        model_problem=model_problem,
        review_condition=review_condition,
        date_from=date_from,
        date_to=date_to,
        search=search,
        sort=sort,
        collapse_groups=collapse_groups,
        locate_id=locate_id,
    )


def _query_library_filters(settings: Settings) -> dict[str, Any]:
    return query_library_filters(settings.database_path)




def _query_analysis_overview(settings: Settings) -> dict[str, Any]:
    ready, runtime_message = settings.ai_runtime_status()
    return query_analysis_overview(
        settings.database_path,
        settings.ai_model_path,
        settings.ai_quantization,
        ready,
        runtime_message,
    )


def _query_quality(
    settings: Settings,
    limit: int,
    offset: int,
    review_filter: str = "all",
    search: str | None = None,
    album_id: int | None = None,
    workflow_filter: str = "all",
) -> dict[str, Any]:
    return query_quality(
        settings.database_path,
        limit,
        offset,
        review_filter,
        search,
        album_id,
        workflow_filter,
    )


def _query_similarity_groups(
    settings: Settings, limit: int, offset: int, review_filter: str = "all",
    album_id: int | None = None,
    confidence_filter: str = "all", age_filter: str = "all",
) -> dict[str, Any]:
    return query_similarity_groups(
        settings.database_path, limit, offset, review_filter, album_id,
        confidence_filter, age_filter,
    )


def _query_similarity_group(settings: Settings, group_id: int) -> dict[str, Any]:
    return query_similarity_group(settings.database_path, group_id)


def _query_capture_detail(settings: Settings, capture_id: int) -> dict[str, Any]:
    item = query_capture_detail(settings.database_path, capture_id)
    if item["histogram"] is None and not item["has_quality_error"]:
        item["histogram"] = _ensure_capture_histogram(settings, capture_id)
    return item


def _can_open_folder() -> bool:
    return (
        os.name == "nt"
        or platform.system() == "Darwin"
        or shutil.which("xdg-open") is not None
    )


def _directory_picker_command() -> tuple[list[str], str] | None:
    if os.name == "nt":
        executable = shutil.which("powershell") or shutil.which("pwsh")
        if executable is None:
            return None
        script = (
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8; "
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$dialog=New-Object System.Windows.Forms.FolderBrowserDialog; "
            "$dialog.Description=$env:TANGERINE_PICKER_TITLE; "
            "$dialog.ShowNewFolderButton=$true; "
            "if (Test-Path -LiteralPath $env:TANGERINE_PICKER_INITIAL -PathType Container) "
            "{$dialog.SelectedPath=$env:TANGERINE_PICKER_INITIAL}; "
            "if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) "
            "{[Console]::Write($dialog.SelectedPath)}"
        )
        return [executable, "-NoProfile", "-STA", "-Command", script], "windows"
    if platform.system() == "Darwin" and shutil.which("osascript"):
        script = (
            "on run argv\n"
            "return POSIX path of (choose folder with prompt (item 1 of argv))\n"
            "end run"
        )
        return ["osascript", "-e", script], "macos"
    if executable := shutil.which("zenity"):
        return [executable, "--file-selection", "--directory"], "zenity"
    if executable := shutil.which("kdialog"):
        return [executable, "--getexistingdirectory"], "kdialog"
    return None


def _can_pick_directory() -> bool:
    return _directory_picker_command() is not None


def _pick_directory(initial_path: str, title: str) -> Path | None:
    picker = _directory_picker_command()
    if picker is None:
        raise OSError("当前桌面环境没有可用的原生目录选择器")
    command, kind = picker
    initial = Path(initial_path).expanduser() if initial_path.strip() else None
    if initial is not None and not initial.is_dir():
        initial = None
    environment = os.environ.copy()
    environment["TANGERINE_PICKER_TITLE"] = title
    environment["TANGERINE_PICKER_INITIAL"] = str(initial or "")
    if kind == "macos":
        command.append(title)
    elif kind == "zenity":
        command.extend(["--title", title])
        if initial is not None:
            command.extend(["--filename", f"{initial}{os.sep}"])
    elif kind == "kdialog":
        command.extend([str(initial or Path.cwd()), "--title", title])
    completed = subprocess.run(
        command, capture_output=True, text=True, env=environment, check=False
    )
    selected = completed.stdout.strip()
    if completed.returncode != 0 or not selected:
        return None
    path = Path(selected).expanduser()
    if not path.is_dir():
        raise OSError(f"选择的目录不存在：{path}")
    return path.resolve()


def _open_folder(path: Path) -> None:
    if os.name == "nt":
        os.startfile(path)  # type: ignore[attr-defined]
    elif platform.system() == "Darwin":
        subprocess.Popen(["open", str(path)])
    elif shutil.which("xdg-open") is not None:
        subprocess.Popen(["xdg-open", str(path)])
    else:
        raise OSError("No supported desktop folder opener is available")


def _open_file(path: Path) -> None:
    if os.name == "nt":
        os.startfile(path)  # type: ignore[attr-defined]
    elif platform.system() == "Darwin":
        subprocess.Popen(["open", str(path)])
    elif shutil.which("xdg-open") is not None:
        subprocess.Popen(["xdg-open", str(path)])
    else:
        raise OSError("No supported desktop file opener is available")


def _reveal_file(path: Path) -> None:
    if os.name == "nt":
        subprocess.Popen(["explorer.exe", f"/select,{path}"])
    elif platform.system() == "Darwin":
        subprocess.Popen(["open", "-R", str(path)])
    else:
        _open_folder(path.parent)


def _runtime_capabilities(settings: Settings) -> dict[str, Any]:
    exiftool = settings.find_exiftool()
    ai_ready, ai_message = settings.ai_runtime_status()
    return {
        "platform": platform.system().lower(),
        "library_root": str(settings.originals),
        "workspace_root": str(settings.workspace),
        "metadata": {
            "level": "full" if exiftool else "basic",
            "exiftool": bool(exiftool),
            "message": (
                "ExifTool 已就绪，可读取 RAW 和厂商扩展信息"
                if exiftool else "使用内置读取器提供常用 JPEG EXIF；完整元数据为可选能力"
            ),
        },
        "ai": {"ready": ai_ready, "message": ai_message},
        "features": {
            "open_folder": _can_open_folder(),
            "directory_picker": _can_pick_directory(),
            "raw_pairing": bool(settings.raw_extensions),
            "lightroom_manifest": True,
            "photo_export": True,
        },
        "safety": {
            "offline_only": settings.offline_only,
            "library_read_only": settings.read_only,
            "allow_move": settings.allow_move,
            "allow_delete": settings.allow_delete,
            "allow_original_metadata_write": settings.allow_original_metadata_write,
        },
    }


def _ensure_capture_histogram(
    settings: Settings, capture_id: int
) -> list[int] | None:
    """Lazily fill a missing histogram without changing existing scores."""
    connection = connect_readonly(settings.database_path)
    try:
        row = connection.execute(
            """
            SELECT qm.histogram_json, f.path
            FROM quality_metrics qm
            JOIN files f ON f.id = qm.source_file_id
            WHERE qm.capture_id = ? AND qm.error IS NULL AND f.present = 1
            """,
            (capture_id,),
        ).fetchone()
    finally:
        connection.close()
    if row is None or row["histogram_json"]:
        return json.loads(row["histogram_json"]) if row is not None else None
    try:
        histogram = measure_luminance_histogram(Path(row["path"]))
    except (OSError, ValueError):
        return None
    if not histogram:
        return None
    connection = connect(settings.database_path)
    try:
        connection.execute(
            """
            UPDATE quality_metrics SET histogram_json = ?
            WHERE capture_id = ? AND histogram_json IS NULL
            """,
            (json.dumps(list(histogram)), capture_id),
        )
        connection.commit()
    finally:
        connection.close()
    return list(histogram)


def _backfill_ai_audit_in_background(
    database_path: Path, state: dict[str, Any], state_lock: Lock
) -> None:
    connection: sqlite3.Connection | None = None
    try:
        connection = connect(database_path)
        processed = backfill_ai_audit_metadata(connection)
    except Exception as exc:
        with state_lock:
            state.update(status="failed", error=type(exc).__name__)
    else:
        with state_lock:
            state.update(status="complete", processed=processed, error=None)
    finally:
        if connection is not None:
            connection.close()


def create_app(
    config_path: Path, static_directory: Path | None = None,
    service_control: ServiceControl | None = None,
) -> FastAPI:
    config_path = config_path.resolve()
    settings = Settings.load(config_path)
    errors = settings.validate(require_originals=False)
    if errors:
        raise ValueError("; ".join(errors))
    # Resolve the effective library using a read-only probe before any bootstrap writes.
    if settings.database_path.is_file():
        with closing(connect_readonly(settings.database_path)) as probe:
            if probe.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_state'").fetchone():
                active_root = active_library_root(probe, settings.originals)
                settings = replace(settings, originals=active_root)
    errors = settings.validate()
    if errors:
        raise ValueError("; ".join(errors))
    bootstrap = connect(settings.database_path)
    inventory_recovery_error = None
    try:
        active_root = active_library_root(bootstrap, settings.originals)
        try:
            recover_inventory_restore(bootstrap, settings.workspace / "Equipment" / "inventory.json")
        except (ValueError, OSError, sqlite3.Error) as exc:
            inventory_recovery_error = f"人工数据恢复核对失败，已暂停写入：{exc}"
        if inventory_recovery_error:
            recovery = {"still_running": []}
        else:
            discover_pre_ai_database_backups(settings, bootstrap)
            recovery = recover_interrupted_ai_runs(bootstrap)
    finally:
        bootstrap.close()
    if active_root != settings.originals:
        settings = replace(settings, originals=active_root)
    errors = settings.validate()
    if errors:
        raise ValueError("; ".join(errors))
    manager = ScanTaskManager(settings)
    if inventory_recovery_error:
        manager.archive_recovery_error = inventory_recovery_error
        manager._update(status='failed', stage='human-data-recovery', message=inventory_recovery_error)
    if recovery["still_running"]:
        manager.attach_ai_run(recovery["still_running"][0])
    thumbnail_cache = ThumbnailCache(settings)
    audit_backfill_state: dict[str, Any] = {
        "status": "idle", "processed": 0, "error": None,
    }
    audit_backfill_lock = Lock()

    def start_audit_backfill() -> bool:
        if manager.archive_recovery_error:
            return False
        with audit_backfill_lock:
            if audit_backfill_state["status"] == "running":
                return False
            audit_backfill_state.update(status="running", processed=0, error=None)
        probe: sqlite3.Connection | None = None
        try:
            probe = connect_readonly(settings.database_path)
            pending = probe.execute(
                """SELECT COUNT(*) FROM ai_analyses
                   WHERE status='complete' AND result_json IS NOT NULL
                     AND audit_bits IS NULL"""
            ).fetchone()[0]
        except Exception as exc:
            with audit_backfill_lock:
                audit_backfill_state.update(status="failed", error=type(exc).__name__)
            return True
        finally:
            if probe is not None:
                probe.close()
        if not pending:
            with audit_backfill_lock:
                audit_backfill_state["status"] = "complete"
            return True
        Thread(
            target=_backfill_ai_audit_in_background,
            args=(settings.database_path, audit_backfill_state, audit_backfill_lock),
            daemon=True,
        ).start()
        return True

    def audit_backfill_snapshot() -> dict[str, Any]:
        with audit_backfill_lock:
            return dict(audit_backfill_state)

    start_audit_backfill()
    app = FastAPI(title="TangerinePhotoAssistant", docs_url=None, redoc_url=None)
    session_token = secrets.token_urlsafe(32)
    write_gate = asyncio.Lock()
    exporting_photos = False
    app.add_middleware(
        TrustedHostMiddleware,
        allowed_hosts=["127.0.0.1", "localhost", "[::1]"],
    )

    def filing_conflict(request: Request, state: dict[str, Any]) -> str | None:
        stage, status = state.get("stage"), state["status"]
        if stage not in {"import-workflow", "album-archive"} or status not in {"running", "paused"}:
            return None
        path = request.url.path
        if status == "running" and state.get("review_locked_album_ids") is not None and (
            (request.method == "PUT" and re.fullmatch(r"/api/reviews/(?:batch|[0-9]+)", path))
            or (request.method == "POST" and re.fullmatch(r"/api/similarity-groups/[0-9]+/selection-session", path))
        ):
            # The typed handlers validate every affected photo under write_gate.
            return None
        if stage == "import-workflow":
            if status == "paused" and path == f"/api/imports/{state['id']}/start":
                return None
            return "请先完成当前导入，再执行此操作"
        if path.endswith("/archive/preview") or (status == "paused" and path.endswith("/archive/execute")):
            return None
        return "请先完成相册归档，再执行此操作"

    @app.middleware("http")
    async def protect_local_writes(request: Request, call_next: Any) -> Response:
        nonlocal exporting_photos
        if request.method not in SAFE_HTTP_METHODS:
            host = request.headers.get("host", "")
            expected_origin = f"{request.url.scheme}://{host}"
            origin = request.headers.get("origin")
            if origin is not None and origin != expected_origin:
                return JSONResponse(status_code=403, content={"detail": "Cross-origin write blocked"})
            supplied_token = request.headers.get(SESSION_TOKEN_HEADER, "")
            if not secrets.compare_digest(supplied_token, session_token):
                return JSONResponse(status_code=403, content={"detail": "Invalid session token"})
            state = manager.snapshot()
            if manager.archive_recovery_error and not (request.url.path == "/api/system/desktop/shutdown" and state.get("stage") == "human-data-recovery"):
                return JSONResponse(status_code=409, content={'detail': manager.archive_recovery_error})
            if request.url.path != "/api/system/desktop/shutdown" and pending_restore_path(settings.workspace / "Equipment" / "inventory.json").exists():
                return JSONResponse(status_code=409, content={'detail': '人工数据恢复尚待核对，已暂停写入；请保留备份并重启应用'})
            if conflict := filing_conflict(request, state):
                return JSONResponse(status_code=409, content={"detail": conflict})
        if request.method not in SAFE_HTTP_METHODS and request.url.path in {
            '/api/tasks/current/cancel', '/api/migration/runs/current/pause',
            '/api/detail-data/backfill/pause', '/api/ai/runs/current/pause',
        }:
            # These only signal existing work; waiting behind a ZIP export defeats
            # their purpose. Authentication and archive recovery guards ran above.
            return await call_next(request)
        if request.method not in SAFE_HTTP_METHODS:
            # Register exports under the same gate as shutdown/task starts, then
            # release it during encoding. Only explicit metadata writes may overlap.
            async with write_gate:
                state = manager.snapshot()
                if manager.archive_recovery_error and not (request.url.path == "/api/system/desktop/shutdown" and state.get("stage") == "human-data-recovery"):
                    return JSONResponse(status_code=409, content={'detail': manager.archive_recovery_error})
                if request.url.path != "/api/system/desktop/shutdown" and pending_restore_path(settings.workspace / "Equipment" / "inventory.json").exists():
                    return JSONResponse(status_code=409, content={'detail': '人工数据恢复尚待核对，已暂停写入；请保留备份并重启应用'})
                if conflict := filing_conflict(request, state):
                    return JSONResponse(status_code=409, content={"detail": conflict})
                if service_control is not None and service_control.draining:
                    return JSONResponse(status_code=503, content={"detail": "服务正在安全重启"})
                path = request.url.path
                metadata_write = (
                    request.method == 'PUT' and re.fullmatch(
                        r'/api/(reviews/(?:batch|\d+)|captures/\d+/tags|work-items/(?:batch|[^/]+/\d+))', path,
                    ) is not None
                ) or (request.method == 'POST' and path == '/api/captures/tags/batch')
                if exporting_photos and not metadata_write:
                    return JSONResponse(status_code=409, content={
                        'detail': '照片正在导出；评分和标签仍可编辑，其他写入请等待导出完成',
                    })
                if path in {'/api/exports/raw-development', '/api/exports/developed'}:
                    if state['status'] in {'running', 'paused'}:
                        return JSONResponse(status_code=409, content={'detail': '请先完成当前任务，再进行 RAW 显影'})
                elif path != '/api/exports/photos':
                    return await call_next(request)
                if state['status'] in {'running', 'paused'} and str(state.get('stage', '')).startswith('migration'):
                    return JSONResponse(status_code=409, content={'detail': '请先完成图库迁移，再导出照片'})
                exporting_photos = True
            try:
                return await call_next(request)
            finally:
                async with write_gate:
                    exporting_photos = False
        return await call_next(request)

    config_state = {"restart_required": False, "backup_path": None}

    @app.get("/api/session")
    def browser_session() -> JSONResponse:
        return JSONResponse(
            {"token": session_token, "header": SESSION_TOKEN_HEADER},
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "mode": "local-only",
            "offline_only": settings.offline_only,
            "schema_version": SCHEMA_VERSION,
            "prompt_version": PROMPT_VERSION,
            "ai_audit_backfill": audit_backfill_snapshot(),
            **(service_control.public_identity() if service_control else {}),
        }

    @app.post("/api/system/desktop/shutdown")
    def desktop_shutdown(request: Request) -> JSONResponse:
        if service_control is None:
            raise HTTPException(status_code=409, detail="当前服务不支持桌面安全重启")
        if not service_control.authorize(request.headers.get(CONTROL_HEADER, "")):
            raise HTTPException(status_code=403, detail="桌面控制凭据无效")
        if manager.snapshot()["status"] not in TERMINAL_TASK_STATES:
            raise HTTPException(status_code=409, detail="有运行或暂停的后台任务，不能重启")
        if audit_backfill_snapshot()["status"] == "running":
            raise HTTPException(status_code=409, detail="模型审计数据正在补齐，不能重启")
        connection = connect_readonly(settings.database_path)
        try:
            ai_busy = connection.execute(
                "SELECT 1 FROM ai_runs WHERE status IN "
                "('queued','running','paused','pause_requested','cancel_requested') LIMIT 1"
            ).fetchone()
            migration_busy = connection.execute(
                "SELECT 1 FROM migration_plans WHERE status IN "
                "('running','paused','pause_requested','cancel_requested') LIMIT 1"
            ).fetchone()
        finally:
            connection.close()
        if ai_busy or migration_busy:
            raise HTTPException(status_code=409, detail="仍有运行或暂停的持久任务，不能重启")
        service_control.draining = True
        return JSONResponse({"status": "stopping", "instance_id": service_control.instance_id},
                            background=BackgroundTask(service_control.shutdown))

    @app.get("/api/system/ai-audit-backfill")
    def ai_audit_backfill_status() -> dict[str, Any]:
        return audit_backfill_snapshot()

    @app.post("/api/system/ai-audit-backfill/retry", status_code=202)
    def retry_ai_audit_backfill() -> dict[str, Any]:
        if not start_audit_backfill():
            raise HTTPException(status_code=409, detail="AI audit backfill is already running")
        return audit_backfill_snapshot()

    @app.get("/api/system/capabilities")
    def system_capabilities() -> dict[str, Any]:
        return _runtime_capabilities(settings)

    @app.get("/api/settings")
    def get_settings() -> dict[str, Any]:
        return {
            "configured": editable_config(config_path),
            "effective": _runtime_capabilities(settings),
            "restart_required": config_state["restart_required"],
            "backup_path": config_state["backup_path"],
            "fixed_safety": {
                "offline_only": True,
                "library_read_only": True,
                "allow_move": False,
                "allow_delete": False,
                "allow_original_metadata_write": False,
            },
        }

    @app.put("/api/settings")
    def update_settings(request: AppSettingsRequest) -> dict[str, Any]:
        current = manager.snapshot()
        if current["status"] in {"running", "paused"}:
            raise HTTPException(
                status_code=409,
                detail="后台任务运行或暂停期间不能修改配置，请先完成或安全取消任务",
            )
        try:
            backup = save_editable_config(config_path, request.model_dump())
        except (OSError, ValueError, KeyError, TypeError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        config_state["restart_required"] = True
        config_state["backup_path"] = str(backup)
        return {
            "configured": editable_config(config_path),
            "effective": _runtime_capabilities(settings),
            "restart_required": True,
            "backup_path": str(backup),
            "message": "配置已安全保存并备份；照片和数据库未移动，重启应用后生效",
        }

    @app.get("/api/overview")
    def overview() -> dict[str, Any]:
        return _query_overview(settings)

    @app.get("/api/inbox")
    def inbox(limit: int = Query(default=24, ge=1, le=200)) -> dict[str, Any]:
        return _query_inbox(settings, limit)

    @app.get("/api/system/photo-inbox")
    def photo_inbox() -> dict[str, Any]:
        path = settings.originals / "待整理"
        return {
            "path": str(path),
            "exists": path.is_dir(),
            "can_open": _can_open_folder() and path.is_dir(),
        }

    @app.post("/api/system/photo-inbox/open")
    def open_photo_inbox() -> dict[str, Any]:
        path = settings.originals / "待整理"
        if not path.is_dir():
            raise HTTPException(status_code=404, detail=f"待整理目录不存在：{path}")
        try:
            _open_folder(path)
        except OSError as exc:
            raise HTTPException(
                status_code=500, detail=f"无法打开系统文件管理器：{exc}"
            ) from exc
        return {"opened": True, "path": str(path)}

    @app.post("/api/system/directory-picker")
    def pick_directory(request: DirectoryPickerRequest) -> dict[str, Any]:
        try:
            selected = _pick_directory(request.initial_path, request.title)
        except OSError as exc:
            raise HTTPException(status_code=501, detail=str(exc)) from exc
        return {
            "cancelled": selected is None,
            "path": str(selected) if selected is not None else None,
        }

    @app.post("/api/system/folders/{folder_kind}/open")
    def open_configured_folder(folder_kind: str) -> dict[str, Any]:
        paths = {
            "library": settings.originals,
            "workspace": settings.workspace,
            "cache": settings.cache_root,
            "reports": settings.reports_path,
        }
        path = paths.get(folder_kind)
        if path is None:
            raise HTTPException(status_code=404, detail="不支持的目录类型")
        if not path.is_dir():
            raise HTTPException(status_code=404, detail=f"目录不存在：{path}")
        try:
            _open_folder(path)
        except OSError as exc:
            raise HTTPException(
                status_code=500, detail=f"无法打开系统文件管理器：{exc}"
            ) from exc
        return {"opened": True, "path": str(path)}

    @app.get("/api/library/selection")
    def selected_captures(ids: Annotated[list[int], Query(min_length=1, max_length=500)]) -> dict[str, Any]:
        try:
            return query_selected_captures(settings.database_path, ids)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/api/albums/{album_id}/selection-index")
    def selection_index(album_id: int):
        try:
            return album_selection_index(settings.database_path, album_id)
        except ValueError as exc:
            raise HTTPException(404, str(exc)) from exc

    @app.get("/api/library/captures")
    def library_captures(
        limit: int = Query(default=60, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
        album_id: int | None = Query(default=None, ge=1),
        collection_id: int | None = Query(default=None, ge=1),
        unassigned: bool = False,
        paired_only: bool = False,
        development: bool = False,
        capture_id: int | None = Query(default=None, ge=1),
        category: str | None = Query(default=None, max_length=40),
        camera_model: str | None = Query(default=None, max_length=200),
        lens_model: str | None = Query(default=None, max_length=240),
        rating: int | None = Query(default=None, ge=1, le=5),
        selection: Literal["picked", "rejected", "unreviewed"] | None = None,
        quality: Literal["problems", "low", "high", "unanalyzed"] | None = None,
        tag_subject: str | None = Query(default=None, max_length=40),
        tag_status: str | None = Query(default=None, max_length=40),
        tag_problem: str | None = Query(default=None, max_length=40),
        tag_location: str | None = Query(default=None, max_length=40),
        selection_reason: str | None = Query(default=None, max_length=30),
        model_problem: str | None = Query(default=None, max_length=80),
        review_condition: str | None = Query(default=None, max_length=280),
        date_from: str | None = Query(default=None, max_length=10),
        date_to: str | None = Query(default=None, max_length=10),
        search: str | None = Query(default=None, max_length=120),
        sort: Literal["newest", "oldest", "name", "rating"] = "newest",
        collapse_groups: bool = False,
        locate_id: int | None = Query(default=None, ge=1, le=9223372036854775807),
    ) -> dict[str, Any]:
        try:
            page = _query_library_captures(
                settings, limit, offset, capture_id=capture_id, album_id=album_id, category=category,
                collection_id=collection_id,
                camera_model=camera_model, lens_model=lens_model, rating=rating,
                selection=selection, quality=quality, date_from=date_from, date_to=date_to,
                tag_subject=tag_subject, tag_status=tag_status,
                tag_problem=tag_problem, tag_location=tag_location,
                selection_reason=selection_reason,
                model_problem=model_problem,
                review_condition=review_condition,
                search=search, sort=sort, collapse_groups=collapse_groups,
                locate_id=locate_id,
                unassigned_only=unassigned,
                paired_only=paired_only,
            )
            if development:
                pairs = [item for item in page["items"] if item["pairing_status"] == "paired"]
                keys = developed.source_keys(settings, [item["id"] for item in pairs])
                for item in pairs:
                    entry = keys.get(item["id"])
                    if entry and entry[0] == item["stem"]:
                        item["raw_key"] = entry[1]
            return page
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/api/library/filters")
    def library_filters() -> dict[str, Any]:
        return _query_library_filters(settings)

    @app.get("/api/analysis/overview")
    def analysis_overview() -> dict[str, Any]:
        return _query_analysis_overview(settings)

    @app.get("/api/ai/preflight")
    def model_preflight() -> dict[str, Any]:
        return ai_preflight(settings)

    @app.get("/api/system/gpu")
    def system_gpu_status() -> dict[str, Any]:
        return gpu_status()

    @app.get("/api/ai/runs")
    def model_runs(
        limit: int = Query(default=20, ge=1, le=100),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return ai_run_history(connection, limit, offset)
        finally:
            connection.close()

    @app.get("/api/ai/results")
    def model_results(
        limit: int = Query(default=48, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
        prompt_version: str | None = Query(default=None, max_length=100),
        verdict: Literal["accurate", "partial", "inaccurate", "unreviewed"] | None = None,
        audit: Literal["risk", "sample", "benchmark"] | None = None,
        workflow: Literal[
            "open", "new", "reappeared", "pending", "confirmed",
            "ignored", "snoozed", "resolved"
        ] | None = None,
        album_id: int | None = Query(default=None, ge=1),
        subject: str | None = Query(default=None, max_length=120),
        month: str | None = Query(default=None, max_length=7),
        confidence: Literal[
            "low", "medium", "high", "overconfident", "unknown"
        ] | None = None,
        problem: Literal[
            "parse", "schema", "unsafe", "overconfident",
            "low_confidence", "visible", "none",
        ] | None = None,
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return ai_results_page(
                connection, limit, offset, prompt_version, verdict, audit, workflow,
                album_id, subject, month, confidence, problem,
            )
        finally:
            connection.close()

    @app.get("/api/ai/audit/benchmark")
    def model_audit_benchmark() -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return fixed_benchmark_summary(connection)
        finally:
            connection.close()

    @app.post("/api/ai/audit/benchmark")
    def create_model_audit_benchmark(
        request: AiBenchmarkRequest,
    ) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            return create_fixed_benchmark(connection, request.target_size)
        finally:
            connection.close()

    @app.get("/api/ai/audit/facets")
    def model_audit_facets() -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return ai_audit_facets(connection)
        finally:
            connection.close()

    @app.put("/api/ai/audit/versions/{prompt_version}")
    def update_model_version_review(
        prompt_version: str,
        request: AiVersionReviewRequest,
    ) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            try:
                return save_ai_version_review(
                    connection, prompt_version, request.status, request.note
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/ai/runs/{run_id}/failures")
    def model_run_failures(run_id: int) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return {"run_id": run_id, "items": ai_run_failures(connection, run_id)}
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/ai/runs/{run_id}/report.csv")
    def ai_run_csv_report(run_id: int) -> FileResponse:
        connection = connect_readonly(settings.database_path)
        try:
            report = write_ai_run_report(connection, settings.reports_path, run_id)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        finally:
            connection.close()
        return FileResponse(
            settings.reports_path / report["csv_name"],
            filename=report["csv_name"], media_type="text/csv",
        )

    @app.get("/api/ai/runs/{run_id}/report.json")
    def ai_run_json_report(run_id: int) -> FileResponse:
        connection = connect_readonly(settings.database_path)
        try:
            report = write_ai_run_report(connection, settings.reports_path, run_id)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        finally:
            connection.close()
        return FileResponse(
            settings.reports_path / report["json_name"],
            filename=report["json_name"], media_type="application/json",
        )

    @app.get("/api/quality")
    def quality_results(
        limit: int = Query(default=50, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
        review_filter: Literal[
            "all", "problems", "errors", "low_score", "with_model",
            "without_model", "unrated"
        ] = "all",
        search: str | None = Query(default=None, max_length=120),
        album_id: int | None = Query(default=None, ge=1),
        workflow_filter: Literal[
            "all", "open", "new", "reappeared", "pending", "confirmed",
            "ignored", "snoozed", "resolved"
        ] = "all",
    ) -> dict[str, Any]:
        return _query_quality(
            settings, limit, offset, review_filter, search, album_id, workflow_filter
        )

    @app.put("/api/work-items/{source_kind}/{subject_id}")
    def update_work_item(
        source_kind: Literal["quality", "ai"],
        subject_id: int,
        request: WorkItemStateRequest,
    ) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            return save_work_item_state(
                connection, source_kind, subject_id, request.status,
                snooze_days=request.snooze_days, note=request.note,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.put("/api/work-items/batch")
    def update_work_items(request: BatchWorkItemStateRequest) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            return save_work_item_states(
                connection, request.source_kind, request.subject_ids, request.status,
                snooze_days=request.snooze_days,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/similarity-groups")
    def similarity_groups(
        limit: int = Query(default=50, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
        review_filter: Literal["all", "pending", "completed", "adjusted"] = "all",
        album_id: int | None = Query(default=None, ge=1),
        confidence_filter: Literal["all", "high", "medium", "low"] = "all",
        age_filter: Literal["all", "recent", "month", "older"] = "all",
    ) -> dict[str, Any]:
        return _query_similarity_groups(
            settings, limit, offset, review_filter=review_filter, album_id=album_id,
            confidence_filter=confidence_filter, age_filter=age_filter,
        )

    @app.get("/api/similarity-groups/bulk-preview")
    def similarity_bulk_preview(
        album_id: int | None = Query(default=None, ge=1),
        limit: int = Query(default=100, ge=1, le=200),
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return low_risk_preview(connection, album_id, limit)
        finally:
            connection.close()

    @app.post("/api/similarity-groups/bulk-accept")
    def similarity_bulk_accept(request: SimilarityBatchApplyRequest) -> dict[str, Any]:
        if manager.snapshot()["status"] == "running":
            raise HTTPException(status_code=409, detail="后台任务运行时不能批量处理相似组")
        connection = connect(settings.database_path)
        try:
            try:
                return apply_low_risk_batch(
                    connection, request.group_ids, request.album_id
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/similarity-review-batches")
    def similarity_review_batches(
        limit: int = Query(default=20, ge=1, le=100),
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return list_review_batches(connection, limit)
        finally:
            connection.close()

    @app.post("/api/similarity-review-batches/{batch_id}/undo")
    def undo_similarity_review_batch(batch_id: int) -> dict[str, Any]:
        if manager.snapshot()["status"] == "running":
            raise HTTPException(status_code=409, detail="后台任务运行时不能撤销批量选片")
        connection = connect(settings.database_path)
        try:
            try:
                return undo_review_batch(connection, batch_id)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/similarity-review-audits")
    def similarity_review_audits(
        limit: int = Query(default=100, ge=1, le=200),
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return list_audit_groups(connection, limit)
        finally:
            connection.close()

    @app.put("/api/similarity-review-batches/{batch_id}/audits/{capture_id}")
    def update_similarity_review_audit(
        batch_id: int, capture_id: int, request: SimilarityAuditRequest
    ) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            try:
                return save_audit_result(
                    connection, batch_id, capture_id, request.status, request.note
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/similarity-groups/{group_id}")
    def similarity_group(group_id: int) -> dict[str, Any]:
        try:
            return _query_similarity_group(settings, group_id)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.put("/api/captures/{capture_id}/similarity-override")
    def update_similarity_override(
        capture_id: int, request: SimilarityOverrideRequest
    ) -> dict[str, Any]:
        if manager.snapshot()["status"] == "running":
            raise HTTPException(status_code=409, detail="后台任务运行时不能调整相似分组")
        connection = connect(settings.database_path)
        try:
            if request.action == "auto":
                regrouped = restore_similarity_grouping(connection, capture_id)
                return {"capture_id": capture_id, "action": request.action, **regrouped}
            regrouped = set_similarity_override(connection, capture_id, request.action)
            return {"capture_id": capture_id, "action": request.action, **regrouped}
        except SimilarityCaptureNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except SimilarityGroupingError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.put("/api/similarity-groups/manual")
    def update_similarity_group_manual(request: SimilarityGroupEditRequest) -> dict[str, Any]:
        if manager.snapshot()["status"] == "running":
            raise HTTPException(status_code=409, detail="后台任务运行时不能调整相似分组")
        connection = connect(settings.database_path)
        try:
            try:
                return save_manual_similarity_grouping(
                    connection,
                    request.source_group_id,
                    request.groups,
                    request.excluded_ids,
                )
            except SimilarityGroupingError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/similarity-group-revisions")
    def similarity_group_revisions(
        capture_id: int | None = Query(default=None, ge=1),
        album_id: int | None = Query(default=None, ge=1),
        limit: int = Query(default=20, ge=1, le=100),
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return {
                "items": list_similarity_group_revisions(
                    connection, capture_id, limit, album_id=album_id
                ),
            }
        finally:
            connection.close()

    @app.post("/api/similarity-group-revisions/{revision_id}/restore")
    def restore_similarity_revision(
        revision_id: int, request: SimilarityRevisionRestoreRequest
    ) -> dict[str, Any]:
        if manager.snapshot()["status"] == "running":
            raise HTTPException(status_code=409, detail="后台任务运行时不能恢复分组历史")
        connection = connect(settings.database_path)
        try:
            try:
                return restore_similarity_group_revision(
                    connection, revision_id, use_before=request.use_before
                )
            except SimilarityGroupingError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/captures/{capture_id}")
    def capture_detail(capture_id: int) -> dict[str, Any]:
        try:
            return _query_capture_detail(settings, capture_id)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.put("/api/captures/{capture_id}/tags")
    def update_capture_tags(
        capture_id: int, request: CaptureTagsRequest
    ) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            tags = replace_manual_capture_tags(
                connection,
                capture_id,
                (tag.model_dump() for tag in request.tags),
            )
            return {"capture_id": capture_id, "tags": tags}
        except CaptureTagNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except CaptureTagError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    def capture_source_path(capture_id: int) -> Path:
        connection = connect_readonly(settings.database_path)
        try:
            row = connection.execute(
                """SELECT f.path FROM capture_files cf
                   JOIN files f ON f.id=cf.file_id
                   WHERE cf.capture_id=? AND f.present=1
                   ORDER BY CASE cf.role WHEN 'jpeg' THEN 1 WHEN 'raw' THEN 2 ELSE 3 END,
                            f.id LIMIT 1""",
                (capture_id,),
            ).fetchone()
        finally:
            connection.close()
        if row is None:
            raise HTTPException(status_code=404, detail="照片文件不存在或已离线")
        path = Path(row["path"])
        if not path.is_file():
            raise HTTPException(status_code=404, detail="照片文件当前不可用")
        return path

    @app.post("/api/captures/{capture_id}/open")
    def open_capture_file(capture_id: int) -> dict[str, str]:
        try:
            _open_file(capture_source_path(capture_id))
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"无法打开照片：{exc}") from exc
        return {"status": "opened"}

    @app.post("/api/captures/{capture_id}/reveal")
    def reveal_capture_file(capture_id: int) -> dict[str, str]:
        try:
            _reveal_file(capture_source_path(capture_id))
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"无法在文件管理器中显示照片：{exc}") from exc
        return {"status": "opened"}

    @app.post("/api/albums/{album_id}/open-folder")
    def open_album_folder(album_id: int) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            exists = connection.execute(
                "SELECT 1 FROM events WHERE id=? AND status!='archived'", (album_id,)
            ).fetchone()
            if exists is None:
                raise HTTPException(status_code=404, detail="相册不存在")
            sources = [
                str(row[0]) for row in connection.execute(
                    "SELECT parent_relative FROM event_sources WHERE event_id=? ORDER BY parent_relative",
                    (album_id,),
                )
            ]
        finally:
            connection.close()
        root = settings.originals.resolve()
        candidates = [
            (root / source).resolve() for source in sources
            if (root / source).resolve().is_relative_to(root)
        ]
        path = next((candidate for candidate in candidates if candidate.is_dir()), None)
        if path is None:
            raise HTTPException(status_code=404, detail="相册没有当前可用的来源目录")
        try:
            _open_folder(path)
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"无法打开相册目录：{exc}") from exc
        return {"status": "opened", "source_count": len(sources)}

    @app.put("/api/captures/{capture_id}/edit-recipe")
    def update_edit_recipe(
        capture_id: int, request: EditRecipeRequest
    ) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            return save_edit_recipe(
                connection,
                capture_id,
                request.parameters,
                status=request.status,
                note=request.note,
                source_analysis_id=request.source_analysis_id,
            )
        except EditRecipeError as exc:
            status_code = 404 if str(exc) == "拍摄单元不存在" else 422
            raise HTTPException(status_code=status_code, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.post("/api/captures/{capture_id}/edit-recipe/{revision_id}/restore")
    def restore_edit_recipe_revision(capture_id: int, revision_id: int) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            return restore_edit_recipe(connection, capture_id, revision_id)
        except EditRecipeError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/captures/{capture_id}/edit-preview")
    def edit_preview(
        capture_id: int,
        exposure_ev: float = Query(default=0, ge=-2, le=2),
        contrast: float = Query(default=0, ge=-100, le=100),
        highlights: float = Query(default=0, ge=-100, le=100),
        shadows: float = Query(default=0, ge=-100, le=100),
        temperature: float = Query(default=0, ge=-100, le=100),
        tint: float = Query(default=0, ge=-100, le=100),
        saturation: float = Query(default=0, ge=-100, le=100),
        sharpness: float = Query(default=0, ge=0, le=100),
        noise_reduction: float = Query(default=0, ge=0, le=100),
        crop_percent: float = Query(default=0, ge=0, le=30),
        straighten_deg: float = Query(default=0, ge=-10, le=10),
    ) -> Response:
        try:
            source = thumbnail_cache.get(capture_id, 1280)
            content = render_edit_preview(source, {
                "exposure_ev": exposure_ev,
                "contrast": contrast,
                "highlights": highlights,
                "shadows": shadows,
                "temperature": temperature,
                "tint": tint,
                "saturation": saturation,
                "sharpness": sharpness,
                "noise_reduction": noise_reduction,
                "crop_percent": crop_percent,
                "straighten_deg": straighten_deg,
            })
        except ThumbnailCacheUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc), headers={"Retry-After": "30"}) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except (FileNotFoundError, OSError) as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return Response(
            content=content,
            media_type="image/jpeg",
            headers={"Cache-Control": "private, no-store"},
            background=BackgroundTask(thumbnail_cache.prune_if_due),
        )

    @app.post("/api/captures/tags/batch")
    def batch_update_capture_tags(
        request: BatchCaptureTagRequest,
    ) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            affected = update_manual_tag_for_captures(
                connection,
                request.capture_ids,
                dimension=request.dimension,
                name=request.name,
                action=request.action,
            )
            return {"affected_count": affected, "status": "saved"}
        except CaptureTagNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except CaptureTagError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/tag-definitions")
    def tag_definitions() -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return {"items": list_tag_definitions(connection)}
        finally:
            connection.close()

    @app.post("/api/tag-definitions", status_code=201)
    def create_tag(request: CaptureTagInput) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            return create_tag_definition(connection, request.dimension, request.name)
        except CaptureTagError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.put("/api/tag-definitions/{tag_id}")
    def update_tag(tag_id: int, request: TagDefinitionUpdateRequest) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            return update_tag_definition(
                connection, tag_id, name=request.name, active=request.active
            )
        except CaptureTagNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except CaptureTagError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.delete("/api/tag-definitions/{tag_id}")
    def delete_tag(tag_id: int) -> dict[str, str]:
        connection = connect(settings.database_path)
        try:
            delete_tag_definition(connection, tag_id)
            return {"status": "deleted"}
        except CaptureTagNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except CaptureTagError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.post("/api/analysis/subject-tags/sync")
    def sync_subject_tags() -> dict[str, Any]:
        if manager.snapshot()["status"] in {"running", "paused"}:
            raise HTTPException(status_code=409, detail="后台任务运行时不能同步分析题材")
        connection = connect(settings.database_path)
        try:
            return {**sync_analysis_subject_tags(connection), "status": "synchronized"}
        finally:
            connection.close()

    @app.delete("/api/analysis/subject-tags")
    def clear_subject_tags() -> dict[str, Any]:
        if manager.snapshot()["status"] in {"running", "paused"}:
            raise HTTPException(status_code=409, detail="后台任务运行时不能清除分析题材")
        connection = connect(settings.database_path)
        try:
            removed = clear_analysis_subject_tags(connection)
            return {"status": "cleared", "removed_links": removed, "recoverable": True}
        finally:
            connection.close()

    @app.get("/api/thumbnails/{capture_id}")
    def thumbnail(
        capture_id: int,
        size: int = Query(default=640),
    ) -> FileResponse:
        try:
            path = thumbnail_cache.get(capture_id, size)
        except ThumbnailCacheUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc), headers={"Retry-After": "30"}) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except (FileNotFoundError, OSError) as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return FileResponse(
            path, media_type="image/jpeg",
            headers={"Cache-Control": "private, max-age=86400"},
            background=BackgroundTask(thumbnail_cache.prune_if_due),
        )

    @app.get("/api/captures/{capture_id}/original.jpg")
    def original_jpeg(capture_id: int, request: Request) -> Response:
        # The original can contain private EXIF. Require the same local session
        # even though this read is allowed while another album is being filed.
        if not secrets.compare_digest(request.headers.get(SESSION_TOKEN_HEADER, ""), session_token):
            raise HTTPException(403, "Invalid session token")
        try:
            data = thumbnail_cache.original_jpeg(capture_id)
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
            raise HTTPException(404, "原图暂时不可用，请检查 JPG 是否在线及索引是否最新") from exc
        return Response(data, media_type="image/jpeg", headers={
            "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin",
            "X-Content-Type-Options": "nosniff",
        })

    @app.get("/api/comparison/{capture_id}/detail")
    def comparison_detail(
        capture_id: int,
        x: Annotated[int, Query(ge=0, le=10000)],
        y: Annotated[int, Query(ge=0, le=10000)],
    ) -> Response:
        try:
            data, strength, width, height = thumbnail_cache.detail(capture_id, x, y)
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
            raise HTTPException(status_code=404, detail="无法读取局部，请检查 JPG 是否在线及索引是否最新") from exc
        return Response(data, media_type="image/png", headers={
            "Cache-Control": "no-store",
            "X-Photo-Width": str(width), "X-Photo-Height": str(height),
            "X-Edge-Strength": str(strength) if strength is not None else "unknown",
        })

    @app.get("/api/cache/thumbnails")
    def thumbnail_cache_summary() -> dict[str, int]:
        return thumbnail_cache.summary()

    @app.get("/api/statistics")
    def statistics() -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return build_statistics(connection)
        finally:
            connection.close()

    @app.get("/api/equipment")
    def equipment() -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            project_root = resource_root()
            return build_equipment_catalog(
                connection,
                project_root / "equipment" / "profile.toml",
                project_root / "equipment" / "catalogs" / "fujifilm-x.toml",
                settings.workspace / "Equipment" / "inventory.json",
            )
        except (FileNotFoundError, tomllib.TOMLDecodeError, json.JSONDecodeError, ValueError) as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.put("/api/equipment/ownership")
    def update_equipment_ownership(request: EquipmentOwnershipRequest) -> dict[str, Any]:
        try:
            save_equipment_ownership(
                settings.workspace / "Equipment" / "inventory.json",
                request.kind,
                request.key,
                request.owned,
            )
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return equipment()

    @app.get("/api/equipment/image")
    def equipment_image(
        kind: Literal["camera", "lens", "accessory"],
        key: str = Query(min_length=1, max_length=300),
    ) -> FileResponse:
        catalog = equipment()
        collection = catalog[{"camera": "cameras", "lens": "lenses", "accessory": "accessories"}[kind]]
        item = next((entry for entry in collection if entry["inventory_key"] == key), None)
        if item is None or not item.get("image_path"):
            raise HTTPException(status_code=404, detail="设备没有配置图片")
        path = Path(str(item["image_path"])).expanduser()
        if path.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp"} or not path.is_file():
            raise HTTPException(status_code=404, detail="设备图片不可用")
        return FileResponse(path, headers={"Cache-Control": "private, max-age=3600"})

    @app.post("/api/equipment/items", status_code=201)
    def create_equipment_item(request: EquipmentItemRequest) -> dict[str, Any]:
        try:
            current = equipment()
            save_equipment_item(
                settings.workspace / "Equipment" / "inventory.json",
                request.kind,
                request.model_dump(exclude={"kind", "key"}),
                existing_items=current[{"camera": "cameras", "lens": "lenses", "accessory": "accessories"}[request.kind]],
            )
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return equipment()

    @app.put("/api/equipment/items")
    def update_equipment_item(request: EquipmentItemRequest) -> dict[str, Any]:
        if not request.key:
            raise HTTPException(status_code=422, detail="编辑设备时缺少设备标识")
        try:
            current = equipment()
            save_equipment_item(
                settings.workspace / "Equipment" / "inventory.json",
                request.kind,
                request.model_dump(exclude={"kind", "key"}),
                request.key,
                current[{"camera": "cameras", "lens": "lenses", "accessory": "accessories"}[request.kind]],
            )
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return equipment()

    @app.put("/api/equipment/visibility")
    def update_equipment_visibility(request: EquipmentVisibilityRequest) -> dict[str, Any]:
        try:
            set_equipment_visibility(
                settings.workspace / "Equipment" / "inventory.json",
                request.kind,
                request.key,
                request.visible,
            )
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return equipment()

    @app.delete("/api/equipment/items")
    def remove_equipment_item(request: EquipmentDeleteRequest) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            reference_count = equipment_album_reference_count(
                connection, request.kind, request.key
            )
            if reference_count:
                raise HTTPException(
                    status_code=409,
                    detail=f"该设备仍被 {reference_count} 个相册引用，请先在相册中取消勾选",
                )
            delete_equipment_item(
                settings.workspace / "Equipment" / "inventory.json",
                request.kind,
                request.key,
            )
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()
        return equipment()

    @app.get("/api/lightroom/status")
    def get_lightroom_status() -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return {
                **lightroom_status(connection),
                "preflight": lightroom_preflight(settings),
            }
        finally:
            connection.close()

    @app.post("/api/lightroom/manifest", status_code=201)
    def generate_lightroom_manifest(request: LightroomManifestRequest) -> dict[str, Any]:
        if request.scope == "album" and request.album_id is None:
            raise HTTPException(status_code=422, detail="按相册生成时必须选择相册")
        connection = connect_readonly(settings.database_path)
        try:
            result = write_lightroom_manifest(
                connection, settings.reports_path, request.scope, request.album_id
            )
        finally:
            connection.close()
        return {
            **result,
            "csv_url": f"/api/reports/{result['csv_name']}",
            "json_url": f"/api/reports/{result['json_name']}",
        }

    @app.get("/api/migration/status")
    def get_migration_status() -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return migration_status(connection)
        finally:
            connection.close()

    @app.post("/api/migration/plans", status_code=201)
    def generate_migration_plan() -> dict[str, Any]:
        if manager.snapshot()["status"] == "running":
            raise HTTPException(status_code=409, detail="后台任务运行时不能生成迁移计划")
        connection = connect(settings.database_path)
        try:
            try:
                return create_migration_plan(
                    connection,
                    settings.originals,
                    settings.workspace / "Photos",
                    settings.reports_path,
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/migration/plans/{plan_id}/preflight")
    def preflight_migration(plan_id: int) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return migration_preflight(connection, plan_id)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.post("/api/migration/runs", status_code=202)
    def start_migration(request: MigrationStartRequest) -> dict[str, Any]:
        try:
            return manager.start_migration(
                request.plan_id, request.confirmation,
                request.batch_max_files, request.batch_max_gb,
                request.batch_max_minutes,
            )
        except (RuntimeError, ValueError, OSError) as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/migration/runs/current/pause", status_code=202)
    def pause_migration() -> dict[str, Any]:
        try:
            return manager.pause()
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/migration/runs/{run_id}/resume", status_code=202)
    def resume_migration(run_id: int) -> dict[str, Any]:
        try:
            return manager.resume_migration(run_id)
        except (RuntimeError, ValueError) as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/migration/switch", status_code=200)
    def switch_migration(request: MigrationSwitchRequest) -> dict[str, Any]:
        nonlocal settings, thumbnail_cache
        if manager.snapshot()["status"] in {"running", "paused"}:
            raise HTTPException(status_code=409, detail="后台任务运行时不能切换活动图库")
        connection = connect(settings.database_path)
        try:
            try:
                result = switch_active_library(
                    connection, request.run_id, request.confirmation
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()
        settings = replace(settings, originals=Path(result["active_root"]))
        manager.settings = settings
        thumbnail_cache = ThumbnailCache(settings)
        return result

    @app.get("/api/raw-engines")
    def available_raw_engines() -> dict[str, list[str]]:
        return {"engines": list(engines(settings))}

    @app.post("/api/exports/raw-development")
    def render_raw(
        capture_id: Annotated[int, Query(gt=0)], request: DevelopRequest,
        save_version: Annotated[str | None, Query(pattern=r"^[a-f0-9]{32}$")] = None,
        source_key: Annotated[str | None, Query(pattern=r"^[a-f0-9]{64}$")] = None,
    ) -> Response:
        try:
            if source_key:
                developed.check_source(settings, capture_id, source_key)
            if save_version:
                version = developed.save_version(settings, capture_id, save_version, request)
                return JSONResponse(version.model_dump(mode="json"), status_code=201)
            jpeg = develop(settings, capture_id, request)
        except DevelopmentError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except OSError as exc:
            raise HTTPException(status_code=409, detail="无法保存，请核对工作区和已保存作品") from exc
        return Response(jpeg, media_type="image/jpeg", headers={"Cache-Control": "no-store"})

    @app.get("/api/developed")
    def saved_versions(
        capture_id: Annotated[int | None, Query(gt=0)] = None,
        offset: Annotated[int, Query(ge=0)] = 0,
        search: Annotated[str, Query(max_length=120)] = "",
        engine: Literal["darktable", "alcedo"] | None = None,
        status: Literal["exported", "unrecorded", "linked", "detached"] | None = None,
        related: developed.VersionId | None = None,
        export_id: developed.VersionId | None = None,
    ) -> dict:
        try:
            return developed.list_versions(
                settings, capture_id, offset, search=search, engine=engine,
                status=status, related=related, export_id=export_id,
            )
        except (DevelopmentError, OSError, ValueError) as exc:
            raise HTTPException(status_code=409, detail="无法读取工作区成片目录") from exc

    @app.get("/api/developed/summary")
    def developed_summary() -> dict:
        try:
            return developed.summary(settings)
        except (DevelopmentError, OSError) as exc:
            raise HTTPException(status_code=409, detail="无法读取成片统计") from exc

    @app.get("/api/developed/{version_id}")
    def saved_photo(version_id: developed.VersionId, preview: bool = False) -> Response:
        try:
            load = developed.preview if preview else developed.read_jpeg
            jpeg = load(settings, version_id)
        except (DevelopmentError, OSError, ValueError, Image.DecompressionBombError) as exc:
            raise HTTPException(status_code=404, detail="成片缺失或校验失败") from exc
        return Response(jpeg, media_type="image/jpeg", headers={"Cache-Control": "no-store"})

    @app.post("/api/exports/developed")
    def download_versions(selection: developed.ExportVersions) -> Response:
        try:
            bundle = developed.export_versions(settings, selection)
        except DevelopmentError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except (OSError, ValueError) as exc:
            raise HTTPException(status_code=409, detail="成片缺失或损坏，请刷新作品列表") from exc
        mime = "image/jpeg" if selection.format == "jpeg" else "application/zip"
        return Response(bundle, media_type=mime, headers={"Cache-Control": "no-store"})

    @app.post("/api/exports/photos", status_code=201)
    def create_photo_export(request: PhotoExportRequest) -> dict[str, Any]:
        if request.include_jpeg and not request.original_jpeg and request.max_edge not in ALLOWED_SHARE_EDGES:
            raise HTTPException(status_code=422, detail="不支持的导出尺寸")
        connection = connect_readonly(settings.database_path)
        try:
            try:
                result = write_photo_export(
                    connection,
                    settings.originals,
                    settings.reports_path,
                    request.capture_ids,
                    request.max_edge,
                    request.quality,
                    include_jpeg=request.include_jpeg,
                    include_raw=request.include_raw,
                    original_jpeg=request.original_jpeg,
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()
        return {**result, "download_url": f"/api/reports/{result['filename']}"}

    @app.post("/api/human-data/export", status_code=201)
    def export_human_data() -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            result = write_portable_backup(connection, settings.workspace / "Equipment" / "inventory.json", settings.reports_path)
        finally:
            connection.close()
        return {**result, "download_url": f"/api/reports/{result['filename']}"}

    @app.post("/api/diagnostics/export", status_code=201)
    def export_diagnostics() -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            result = write_diagnostic_bundle(connection, settings, manager.snapshot())
        finally:
            connection.close()
        return {**result, "download_url": f"/api/reports/{result['filename']}"}

    @app.post("/api/human-data/restore/preflight")
    def human_data_restore_preflight(backup: dict[str, Any]) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return preflight_restore(connection, backup)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.post("/api/human-data/restore")
    def human_data_restore(request: PortableRestoreRequest) -> dict[str, Any]:
        if manager.snapshot()["status"] in {"running", "paused"}:
            raise HTTPException(status_code=409, detail="后台任务运行或暂停期间不能恢复人工数据")
        connection = connect(settings.database_path)
        try:
            return restore_portable_backup(connection, request.backup, settings.workspace / "Equipment" / "inventory.json", settings.workspace / "Backups" / "AnalysisDatabase", request.confirmation)
        except (ValueError, OSError, sqlite3.Error) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/reports/{filename}")
    def download_report(filename: str) -> FileResponse:
        allowed = {
            "lightroom-import-plan-latest.csv",
            "lightroom-import-plan-latest.json",
        }
        is_migration_report = bool(
            re.fullmatch(r"migration-(?:plan|failures)-\d+\.(csv|json)", filename)
        )
        is_photo_export = bool(
            re.fullmatch(r"photo-export-\d{8}-\d{6}-[a-f0-9]{8}\.zip", filename)
        )
        is_human_data = bool(re.fullmatch(r"tangerine-human-data-\d{8}-\d{6}-\d{6}\.json", filename))
        is_diagnostics = bool(re.fullmatch(r"tangerine-diagnostics-\d{8}-\d{6}-\d{6}\.zip", filename))
        is_integrity_report = bool(
            re.fullmatch(
                r"integrity-(?:archive|active)-\d{8}-\d{6}-\d{6}\.(?:csv|json)",
                filename,
            )
        )
        if filename not in allowed and not is_migration_report and not is_photo_export and not is_human_data and not is_diagnostics and not is_integrity_report:
            raise HTTPException(status_code=404, detail="报告不存在")
        path = (settings.reports_path / filename).resolve()
        if not path.is_file() or not path.is_relative_to(settings.reports_path.resolve()):
            raise HTTPException(status_code=404, detail="报告不存在")
        return FileResponse(path, filename=filename)

    @app.get("/api/archive/status")
    def archive_status() -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            return recorded_archive_status(connection)
        finally:
            connection.close()

    @app.post("/api/archive/baselines", status_code=201)
    def create_baseline(request: ArchiveBaselineRequest) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            name = request.name or f"original-archive-{utc_now()}"
            try:
                return create_archive_baseline(connection, name, request.note)
            except sqlite3.IntegrityError as exc:
                raise HTTPException(status_code=409, detail="同名档案基线已经存在") from exc
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/active-library/baseline/status")
    def active_library_baseline_status() -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            return recorded_active_library_status(connection)
        finally:
            connection.close()

    @app.post("/api/integrity/check/{scope}")
    def check_library_integrity(scope: Literal["archive", "active"]) -> dict[str, Any]:
        if manager.snapshot()["status"] == "running":
            raise HTTPException(status_code=409, detail="后台任务运行时不能执行完整性检查")
        connection = connect(settings.database_path)
        try:
            try:
                return run_integrity_check(connection, scope)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/integrity/differences/{scope}")
    def list_integrity_differences(
        scope: Literal["archive", "active"],
        limit: int = Query(default=100, ge=1, le=500),
        offset: int = Query(default=0, ge=0),
        status: Literal["missing", "changed", "new", "unreadable"] | None = None,
        workflow: Literal[
            "all", "open", "new", "reappeared", "pending", "confirmed",
            "ignored", "snoozed", "resolved",
        ] = "all",
        prefix: str | None = Query(default=None, max_length=2048),
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            try:
                return integrity_differences(
                    connection, scope, limit, offset, status, workflow, prefix
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/integrity/directories/{scope}")
    def list_integrity_directories(
        scope: Literal["archive", "active"],
        workflow: Literal[
            "all", "open", "new", "reappeared", "pending", "confirmed",
            "ignored", "snoozed", "resolved",
        ] = "all",
        prefix: str | None = Query(default=None, max_length=2048),
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            try:
                return integrity_directory_summary(
                    connection, scope, workflow=workflow, prefix=prefix
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/integrity/history/{scope}")
    def list_integrity_history(
        scope: Literal["archive", "active"],
        limit: int = Query(default=12, ge=2, le=50),
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return integrity_check_history(connection, scope, limit)
        finally:
            connection.close()

    @app.post("/api/integrity/differences/{scope}/export")
    def export_integrity_differences(
        scope: Literal["archive", "active"],
        workflow: Literal[
            "all", "open", "new", "reappeared", "pending", "confirmed",
            "ignored", "snoozed", "resolved",
        ] = "all",
        prefix: str | None = Query(default=None, max_length=2048),
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            try:
                result = write_integrity_difference_report(
                    connection, settings.reports_path, scope,
                    workflow=workflow, prefix=prefix,
                )
            except (OSError, ValueError) as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()
        return {
            **result,
            "csv_url": f"/api/reports/{result['csv_name']}",
            "json_url": f"/api/reports/{result['json_name']}",
        }

    @app.put("/api/integrity/investigations")
    def update_integrity_investigation(
        request: IntegrityInvestigationRequest,
    ) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            try:
                return save_integrity_investigation(
                    connection, request.scope, request.relative_path, request.status,
                    snooze_days=request.snooze_days,
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/task-incidents")
    def list_task_incidents(
        workflow: Literal[
            "all", "open", "new", "reappeared", "pending", "confirmed",
            "ignored", "snoozed", "resolved",
        ] = "open",
    ) -> dict[str, Any]:
        connection = connect_readonly(settings.database_path)
        try:
            return task_incidents_page(connection, workflow)
        finally:
            connection.close()

    @app.put("/api/task-incidents/{task_kind}")
    def update_task_incident(
        task_kind: Literal[
            "scan", "visual", "quality", "detail", "ai", "migration", "system"
        ],
        request: TaskIncidentRequest,
    ) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            try:
                return save_task_incident_state(
                    connection, task_kind, request.status,
                    snooze_days=request.snooze_days,
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.post("/api/active-library/baselines", status_code=201)
    def create_active_baseline(request: ArchiveBaselineRequest) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            name = request.name or f"active-library-{utc_now()}"
            try:
                return create_archive_baseline(
                    connection,
                    name,
                    request.note or "活动图库逻辑保护基线",
                    scope="active",
                )
            except sqlite3.IntegrityError as exc:
                raise HTTPException(status_code=409, detail="同名活动基线已经存在") from exc
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.get("/api/tasks/current")
    def current_task() -> dict[str, Any]:
        return manager.snapshot()

    @app.post("/api/tasks/current/cancel", status_code=202)
    def cancel_current_task() -> dict[str, Any]:
        try:
            return manager.cancel()
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/visual/analyze", status_code=202)
    def start_visual_analysis() -> dict[str, Any]:
        try:
            return manager.start_visual()
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/quality/analyze", status_code=202)
    def start_quality_analysis() -> dict[str, Any]:
        try:
            return manager.start_quality()
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/detail-data/backfill", status_code=202)
    def start_detail_data_backfill() -> dict[str, Any]:
        try:
            return manager.start_detail_backfill()
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/detail-data/backfill/resume", status_code=202)
    def resume_detail_data_backfill() -> dict[str, Any]:
        try:
            return manager.resume_detail_backfill()
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/detail-data/backfill/pause", status_code=202)
    def pause_detail_data_backfill() -> dict[str, Any]:
        try:
            return manager.pause()
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/ai/analyze", status_code=202)
    def start_ai_analysis(request: AiStartRequest) -> dict[str, Any]:
        try:
            return manager.start_ai(request.mode, request.limit, config_path)
        except (RuntimeError, ValueError) as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/ai/runs/current/pause", status_code=202)
    def pause_ai_analysis() -> dict[str, Any]:
        try:
            return manager.pause()
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/ai/runs/{run_id}/resume", status_code=202)
    def resume_ai_analysis(run_id: int) -> dict[str, Any]:
        try:
            return manager.resume_ai(run_id, config_path)
        except (RuntimeError, ValueError) as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/ai/runs/{run_id}/retry-failures", status_code=202)
    def retry_ai_failures(run_id: int) -> dict[str, Any]:
        try:
            return manager.retry_ai_failures(run_id, config_path)
        except (RuntimeError, ValueError) as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    def guard_reviews(
        connection: sqlite3.Connection, ids: list[int], *,
        group_id: int | None = None, session_id: int | None = None,
    ) -> None:
        state = manager.snapshot()
        if state["stage"] not in {"import-workflow", "album-archive"} or state["status"] not in {"running", "paused"}:
            return
        locked = state.get("review_locked_album_ids")
        if state["status"] != "running" or locked is None or not can_review_during_filing(
            connection, locked, ids, group_id=group_id, session_id=session_id,
        ):
            raise HTTPException(409, "本次选择包含正在处理或尚未归档的照片，未保存任何更改。请在其他已归档相册中选片。")

    @app.put("/api/reviews/batch")
    def update_reviews_batch(request: BatchReviewUpdateRequest) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            guard_reviews(connection, request.capture_ids)
            affected = batch_update_capture_reviews(
                connection,
                request.capture_ids,
                rating=request.rating,
                selection=request.selection,
            )
            return {"affected_count": affected, "status": "saved"}
        except CaptureReviewNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except CaptureReviewError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.put("/api/reviews/{capture_id}")
    def update_review(capture_id: int, request: ReviewUpdateRequest) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            guard_reviews(connection, [capture_id], session_id=request.selection_session_id)
            save_capture_review(
                connection,
                capture_id,
                user_rating=request.user_rating,
                user_pick=request.user_pick,
                user_reject=request.user_reject,
                user_note=request.user_note,
                selection_reasons=request.selection_reasons,
                selection_session_id=request.selection_session_id,
            )
            return {"capture_id": capture_id, "status": "saved"}
        except CaptureReviewNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except CaptureReviewError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.post("/api/similarity-groups/{group_id}/selection-session")
    def start_selection_session(group_id: int) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            guard_reviews(connection, [], group_id=group_id)
            return begin_selection_session(connection, group_id)
        except CaptureReviewNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        finally:
            connection.close()

    @app.put("/api/ai/analyses/{analysis_id}/review")
    def review_ai_analysis(
        analysis_id: int, request: AiReviewUpdateRequest
    ) -> dict[str, Any]:
        connection = connect(settings.database_path)
        try:
            result = update_ai_review(
                connection, analysis_id, request.user_verdict, request.user_note
            )
            save_work_item_state(
                connection, "ai", analysis_id,
                "confirmed" if request.user_verdict is not None else "pending",
                note=request.user_note,
            )
            return result
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        finally:
            connection.close()

    app.include_router(create_album_router(lambda: settings, manager))
    app.include_router(create_import_router(lambda: settings, manager))

    if static_directory is not None and static_directory.is_dir():
        static_root = static_directory.resolve()
        assets = static_directory / "assets"
        if assets.is_dir():
            app.mount("/assets", StaticFiles(directory=assets), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        def frontend(path: str) -> FileResponse:
            requested = (static_root / path).resolve()
            if path and requested.is_file() and requested.is_relative_to(static_root):
                return FileResponse(requested)
            return FileResponse(static_root / "index.html")

    return app
