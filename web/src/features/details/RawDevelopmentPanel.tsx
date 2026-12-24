import { useEffect, useRef, useState } from "react";
import { Adjustments, initial, Presets, same, type Draft, type Parameters } from "./RawAdjustments";
import { developRaw, getJson, rawUrl } from "../../api";
import { SavedJpeg } from "./SavedJpeg";
import { useUnsavedChanges } from "../../unsavedChanges";

export const names = { darktable: "darktable", alcedo: "Alcedo Studio" };
export type Engine = keyof typeof names;
export const engines: Engine[] = ["darktable", "alcedo"];
export const preferenceKey = "tangerine-development-tool";
type Output = "preview" | "full";
type Result = { versionId?: string; url: string; output: Output; parameters: Parameters };
export type RawView = { id: number; url: string; label: string; other?: { url: string; label: string } };
export type Version = { id: string; stem: string; capture_id: number; created_at: string; source_key?: string;
  recipe: Result["parameters"] & { engine: Engine; output: "full" } };
export function saveRaw(id: number, key: string, draft: Draft, source?: string) {
  return getJson<Version>(rawUrl(id, source) + "&save_version=" + key, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ engine: draft.engine, output: "full", ...draft.parameters }),
  });
}
type Bench = {
  source?: string; draft?: Draft; blocked: boolean;
  targets: number; queued: boolean; stage: (draft: Draft, single: boolean) => boolean;
  available: Engine[]; tool: Engine | "jpg"; restore: Version | null;
  exported: () => void; saved: () => void; setBusy: (busy: boolean) => void;
  setEditing: (editing: boolean) => void;
};

export function RawDevelopmentPanel({ id, stem, count, show, bench, active }: {
  active?: boolean;
  id: number; stem: string; count: number; show: (view: RawView | null) => void;
  bench?: Bench;
}) {
  const [expanded, setOpen] = useState(false);
  const open = bench ? bench.tool !== "jpg" : (active ?? expanded);
  const [detected, setAvailable] = useState<Engine[] | null>(null);
  const available = bench?.available ?? detected;
  const [selected, setEngine] = useState<Engine>("darktable");
  const engine = bench && bench.tool !== "jpg" ? bench.tool : selected;
  const draft = bench?.draft;
  const [settings, setSettings] = useState(() => draft ? { ...initial, [draft.engine]: draft.parameters } : initial);
  const [baseline, setBaseline] = useState(settings);
  const [results, setResults] = useState<Partial<Record<Engine, Result>>>({});
  const [original, setOriginal] = useState(false);
  const [busy, setBusy] = useState<Output | null>(null);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const urls = useRef(new Set<string>());
  const alive = useRef(true);
  const parameters = settings[engine];
  const result = results[engine];
  const stale = result && !same(parameters, result.parameters);
  const dirty = engines.some(key => !same(baseline[key], settings[key]));
  useUnsavedChanges(dirty, !!busy);
  const setEditing = bench?.setEditing;
  useEffect(() => { setEditing?.(dirty); }, [dirty, setEditing]);
  const otherEngine = engine === "darktable" ? "alcedo" : "darktable";
  const other = results[otherEngine];
  const otherStale = other && !same(settings[otherEngine], other.parameters);
  useEffect(() => { setOriginal(false); setError(""); }, [engine]);
  const restore = bench?.restore;
  useEffect(() => {
    if (!restore || restore.capture_id !== id || (restore.source_key && restore.source_key !== bench?.source)) return;
    const { engine: key, output, ...values } = restore.recipe;
    const parameters = { ...initial[key], ...values };
    const previous = results[key]?.url;
    if (previous && urls.current.delete(previous)) URL.revokeObjectURL(previous);
    setSettings(current => ({ ...current, [key]: parameters }));
    setBaseline(current => ({ ...current, [key]: parameters }));
    setResults(current => ({ ...current, [key]: { versionId: restore.id, url: "/api/developed/" + restore.id, output, parameters } }));
    setOriginal(false);
    setError("");
  }, [restore, id, bench?.source]);

  useEffect(() => {
    alive.current = true;
    const active = urls.current;
    return () => {
      alive.current = false;
      active.forEach(url => URL.revokeObjectURL(url));
      active.clear();
      show(null);
    };
  }, [show]);

  useEffect(() => {
    if (!open || available || count !== 1) return;
    let cancelled = false;
    setError("");
    getJson<{ engines: Engine[] }>("/api/raw-engines").then(data => {
      if (cancelled) return;
      const choices = engines.filter(key => data.engines.includes(key));
      setAvailable(choices);
      setEngine(choices.find(key => key === window.localStorage.getItem(preferenceKey)) ?? choices[0] ?? "darktable");
    }).catch(() => { if (!cancelled) setError("无法检查显影程序，请收起后重新展开。"); });
    return () => { cancelled = true; };
  }, [open, available, count]);

  useEffect(() => {
    const label = names[engine] + (result?.output === "full" ? " · 全尺寸" : " · 预览");
    const view: RawView | null = open && result && !original ? { id, url: result.url, label: label + (stale ? " · 上次结果" : "") } : null;
    if (view && other) view.other = { url: other.url, label: names[otherEngine]
      + (other.output === "full" ? " · 全尺寸" : " · 预览") + (otherStale ? " · 上次结果" : "") };
    show(view);
  }, [id, engine, open, original, result, show, stale, other, otherEngine, otherStale]);

  async function render(output: Output, save = false) {
    if (lock.current || bench?.blocked || !available?.includes(engine)) return;
    lock.current = true;
    bench?.setBusy(true);
    setBusy(output);
    setError("");
    try {
      const body = { engine, output, ...parameters };
      let url: string;
      let versionId: string | undefined;
      if (save) {
        const key = crypto.randomUUID().replaceAll("-", "");
        const record = await saveRaw(id, key, { engine, parameters }, bench?.source);
        if (!alive.current) return;
        versionId = record.id;
        url = "/api/developed/" + record.id;
        setBaseline(current => ({ ...current, [engine]: parameters }));
        bench?.saved();
      } else {
        const blob = bench?.source ? await developRaw(id, body, bench.source) : await developRaw(id, body);
        if (!alive.current) return;
        url = URL.createObjectURL(blob);
        urls.current.add(url);
      }
      if (!alive.current) return;
      if (result && urls.current.has(result.url)) {
        URL.revokeObjectURL(result.url);
        urls.current.delete(result.url);
      }
      setResults(current => ({ ...current, [engine]: { versionId, url, output, parameters } }));
      setOriginal(false);
    } catch (reason) {
      if (alive.current) setError((reason instanceof Error ? reason.message : "显影失败，请检查软件版本。")
        + (save ? " 请先刷新已保存作品核对结果。" : ""));
    } finally {
      lock.current = false;
      bench?.setBusy(false);
      if (alive.current) setBusy(null);
    }
  }

  function change(value: Parameters) {
    setSettings({ ...settings, [engine]: value });
  }
  function stage(single: boolean) {
    if (bench?.stage({ engine, parameters }, single)) {
      setBaseline(current => ({ ...current, [engine]: parameters }));
    }
  }
  const panel = open && <div className="edit-recipe-panel">
      {count !== 1 ? <small>同组有多份 RAW，请先确认配对。</small> : <>
        {!available && !error && <small role="status">检查本机显影程序…</small>}
        {available && available.length < 2 && <small>
          {engines.filter(key => !available.includes(key)).map(key => names[key]).join("、")} 未配置或不可用。
          可在 config.toml 的 [tools] 中填写 {engines.filter(key => !available.includes(key)).map(key => key === "darktable" ? "darktable_mcp" : "alcedo_cli").join("、")} 的程序绝对路径后重启。原有 JPG 预览可独立使用。
        </small>}
        {!!available?.length && <>
          <fieldset disabled={!!busy || bench?.blocked}>
            {!bench && <div className="raw-engines" role="group" aria-label="显影工具">
              {engines.map(key => <button key={key} disabled={!available.includes(key)}
                aria-pressed={key === engine} onClick={() => { setEngine(key); setOriginal(false); setError(""); }}>
                {names[key]}
              </button>)}
            </div>}
            {bench && <Presets key={engine} engine={engine} value={parameters} change={change} />}
            <Adjustments value={parameters} change={change} />
            <div className="edit-recipe-actions">
              <button onClick={() => setSettings({ ...settings, [engine]: initial[engine] })}>重置参数</button>
              <button className="primary" onClick={() => void render("preview")}>生成预览</button>
              <button onClick={() => void render("full")}>生成全尺寸 JPEG</button>
              {bench && !bench.queued && <button onClick={() => void render("full", true)}>生成并保存版本</button>}
            </div>
            {bench && bench.targets > 0 && <div className="edit-recipe-actions">
              <button onClick={() => stage(false)}>套用到所选 · {bench.targets}</button>
              {bench.queued && <button onClick={() => stage(true)}>更新本张草稿</button>}
            </div>}
          </fieldset>
          {busy && <small role="status">{names[engine]} 正在显影，首次启动可能需要几分钟…</small>}
          {stale && <small>参数已更改，当前结果尚未更新。</small>}
          {result && <div className="raw-result">
            <button onClick={() => setOriginal(!original)}>{original ? "查看显影结果" : "查看图库预览"}</button>
            {result.output === "full" && !stale && (bench && result.versionId ?
              <SavedJpeg key={result.versionId} id={result.versionId} disabled={bench.blocked || !!busy}
                filename={stem + "-" + engine + "-" + result.versionId.slice(0, 8) + ".jpg"} onExport={bench.exported} /> :
              <a href={result.url} download={stem + "-" + engine + ".jpg"}>下载 JPEG</a>)}
          </div>}
          <small>仅处理临时 RAW 副本，不启用 AI 降噪。{bench?.queued ? "已加入批次。更新本张草稿后，在批次栏统一生成并保存。" : bench ? "保存版本会把 JPEG 与参数写入工作区。切换照片将清除临时结果。" : "切换照片或关闭详情会清除临时结果。请先下载需要的成片。"}</small>
        </>}
      </>}
      {error && <small role="alert">{error}</small>}
    </div>;
  if (bench || active !== undefined) return <div className="raw-development">{panel}</div>;
  return <details className="edit-recipe-details raw-development" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>RAW 显影 · {busy ? "生成中…" : "可选外部工具"}</summary>
    {panel}
  </details>;
}
