import { createPortal } from "react-dom";
import { EditPreviewImage } from "./EditPreviewImage";
import { useUnsavedChanges } from "../../unsavedChanges";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CaptureDetail, EditParameters, EditRecipe } from "./types";

const emptyParameters: EditParameters = {
  exposure_ev: 0, contrast: 0, highlights: 0, shadows: 0,
  temperature: 0, tint: 0, saturation: 0, sharpness: 0,
  noise_reduction: 0, crop_percent: 0, straighten_deg: 0,
};

const controls: Array<{ key: keyof EditParameters; label: string; min: number; max: number; step: number }> = [
  { key: "exposure_ev", label: "曝光", min: -2, max: 2, step: .1 },
  { key: "contrast", label: "对比度", min: -100, max: 100, step: 1 },
  { key: "highlights", label: "高光", min: -100, max: 100, step: 1 },
  { key: "shadows", label: "阴影", min: -100, max: 100, step: 1 },
  { key: "temperature", label: "色温", min: -100, max: 100, step: 1 },
  { key: "tint", label: "色调", min: -100, max: 100, step: 1 },
  { key: "saturation", label: "饱和度", min: -100, max: 100, step: 1 },
  { key: "sharpness", label: "锐化", min: 0, max: 100, step: 1 },
  { key: "noise_reduction", label: "降噪", min: 0, max: 100, step: 1 },
  { key: "crop_percent", label: "居中裁剪", min: 0, max: 30, step: 1 },
  { key: "straighten_deg", label: "水平校正", min: -10, max: 10, step: .1 },
];

function modelParameters(detail: CaptureDetail): EditParameters | null {
  if (detail.ai_analyses[0]?.user_verdict === "inaccurate") return null;
  const raw = detail.ai_analyses[0]?.result?.edit_parameters;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const values = raw as Partial<Record<keyof EditParameters, unknown>>;
  return Object.fromEntries(Object.keys(emptyParameters).map((key) => {
    const value = values[key as keyof EditParameters];
    return [key, typeof value === "number" ? value : 0];
  })) as EditParameters;
}

function formatValue(key: keyof EditParameters, value: number) {
  if (key === "exposure_ev") return `${value > 0 ? "+" : ""}${value.toFixed(1)} EV`;
  if (key === "straighten_deg") return `${value > 0 ? "+" : ""}${value.toFixed(1)}°`;
  if (key === "crop_percent") return `${value}%`;
  return `${value > 0 ? "+" : ""}${value}`;
}

export function EditRecipePanel({ detail, saveRecipe, restoreRecipe, previewHost }: {
  previewHost?: HTMLDivElement | null;
  detail: CaptureDetail;
  saveRecipe: (captureId: number, parameters: EditParameters, status: EditRecipe["status"], sourceAnalysisId: number | null, note: string | null) => Promise<void>;
  restoreRecipe: (captureId: number, revisionId: number) => Promise<void>;
}) {
  const latest = detail.edit_recipes[0];
  const suggested = useMemo(() => modelParameters(detail), [detail]);
  const [parameters, setParameters] = useState<EditParameters>(latest?.parameters ?? suggested ?? emptyParameters);
  const [showOriginal, setShowOriginal] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [note, setNote] = useState(latest?.note ?? "");
  const [previewParameters, setPreviewParameters] = useState(parameters);
  const initialDraft = JSON.stringify({ parameters: latest?.parameters ?? suggested ?? emptyParameters, note: latest?.note ?? "" });
  const [baseline, setBaseline] = useState(initialDraft);
  const [saving, setSaving] = useState(false);
  const saveLock = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // An unrelated detail refresh must not reset an in-progress parameter draft.
  const latestDraft = useRef(initialDraft);
  latestDraft.current = initialDraft;
  useEffect(() => {
    const next = JSON.parse(latestDraft.current) as { parameters: EditParameters; note: string };
    setParameters(next.parameters); setNote(next.note); setBaseline(latestDraft.current);
  }, [detail.id, latest?.id]);
  const dirty = JSON.stringify({ parameters, note }) !== baseline;
  useUnsavedChanges(dirty, saving);
  const submit = async (status: EditRecipe["status"], revisionId?: number) => {
    if (saveLock.current) return;
    if (revisionId && dirty && !window.confirm("恢复历史版本会替换当前未保存的参数，确定继续吗？")) return;
    saveLock.current = true; setSaving(true); setSaveError(null);
    try {
      if (revisionId) await restoreRecipe(detail.id, revisionId);
      else { await saveRecipe(detail.id, parameters, status, sourceAnalysisId, note || null); setBaseline(JSON.stringify({ parameters, note })); }
    } catch (reason) { setSaveError(reason instanceof Error ? reason.message : "保存失败，参数已保留。"); }
    finally { saveLock.current = false; setSaving(false); }
  };
  useEffect(() => {
    const timer = window.setTimeout(() => setPreviewParameters(parameters), 180);
    return () => window.clearTimeout(timer);
  }, [parameters]);
  const previewUrl = useMemo(() => {
    const query = new URLSearchParams();
    Object.entries(previewParameters).forEach(([key, value]) => query.set(key, String(value)));
    return `/api/captures/${detail.id}/edit-preview?${query}`;
  }, [detail.id, previewParameters]);
  const sourceAnalysisId = suggested ? detail.ai_analyses[0]?.id ?? null : null;
  const preview = <div className="edit-preview">
      <EditPreviewImage key={showOriginal ? detail.thumbnail_url : previewUrl} url={showOriginal ? detail.thumbnail_url : previewUrl} name={detail.stem} pending={!showOriginal && parameters !== previewParameters} />
      <button className="preview-original-toggle" aria-label="按住对比原图" title="按住对比原图" onKeyDown={(event) => { if (event.key === " " || event.key === "Enter") { event.preventDefault(); setShowOriginal(true); } }} onKeyUp={(event) => { if (event.key === " " || event.key === "Enter") { event.preventDefault(); setShowOriginal(false); } }} onBlur={() => setShowOriginal(false)} onPointerDown={() => setShowOriginal(true)} onPointerUp={() => setShowOriginal(false)} onPointerCancel={() => setShowOriginal(false)} onPointerLeave={() => setShowOriginal(false)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.4-6 9.5-6 9.5 6 9.5 6-3.4 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.8"/></svg></button>
    </div>;
  return <div className="edit-recipe-panel">
    <div className="edit-recipe-summary"><strong>JPG 试调</strong><span>基于预览图试调，按住眼睛对比。保存方案只记录参数。</span></div>
    {previewHost === undefined ? preview : previewHost ? createPortal(preview, previewHost) : null}
    <fieldset disabled={saving} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, display: "grid", gap: 14 }}><div className="edit-parameter-grid">{controls.slice(0, 8).map((control) => <label key={control.key}><span>{control.label}<b>{formatValue(control.key, parameters[control.key])}</b></span><input type="range" min={control.min} max={control.max} step={control.step} value={parameters[control.key]} onChange={(event) => setParameters((current) => ({ ...current, [control.key]: Number(event.target.value) }))} /></label>)}</div>
    <details className="edit-advanced-controls"><summary>几何与细节调整</summary><div className="edit-parameter-grid">{controls.slice(8).map((control) => <label key={control.key}><span>{control.label}<b>{formatValue(control.key, parameters[control.key])}</b></span><input type="range" min={control.min} max={control.max} step={control.step} value={parameters[control.key]} onChange={(event) => setParameters((current) => ({ ...current, [control.key]: Number(event.target.value) }))} /></label>)}</div></details>
    <label className="edit-recipe-note"><span>方案备注 / 暂不采用原因（可选）</span><textarea value={note} maxLength={1000} onChange={(event) => setNote(event.target.value)} placeholder="例如：肤色偏暖，暂时不采用；或记录本次调整意图" /></label>
    <div className="edit-recipe-actions">
      <button onClick={() => setParameters(suggested ?? emptyParameters)} disabled={!suggested}>载入模型建议</button>
      <button onClick={() => setParameters(emptyParameters)}>全部归零</button>
      <button onClick={() => void submit("dismissed")}>暂不采用</button>
      <button className="primary" onClick={() => void submit("draft")}>保存草稿</button>
      <button className="primary" onClick={() => void submit("accepted")}>记录为采用</button>
    </div>
    </fieldset>{saving && <p role="status">保存中…</p>}{saveError && <p role="alert">{saveError}</p>}
    <details className="edit-safety-details"><summary>预览与应用说明</summary><ul><li>模型建议可以直接载入滑杆作为调整起点。</li><li>预览算法与 Lightroom 不同，裁剪和水平校正只展示近似效果。</li><li>“记录为采用”只保存决定，不会写入照片、XMP 或 Lightroom。</li></ul></details>
    {detail.edit_recipes.length > 0 && <details open={historyOpen} onToggle={(event) => setHistoryOpen(event.currentTarget.open)}><summary>方案历史 · {detail.edit_recipes.length} 个最近版本</summary><div className="edit-recipe-history">{detail.edit_recipes.map((recipe) => <button key={recipe.id} disabled={saving || recipe.id === latest?.id} onClick={() => void submit("draft", recipe.id)}><span>版本 {recipe.id} · {{ draft: "草稿", accepted: "已采用", dismissed: "暂不采用" }[recipe.status]}</span><small>{recipe.created_at.replace("T", " ")}{recipe.note ? ` · ${recipe.note}` : ""}</small></button>)}</div></details>}
  </div>;
}
