import { useEffect, useRef, useState } from "react";
import { developRaw, getJson } from "../../api";
import { useUnsavedChanges } from "../../unsavedChanges";

const names = { darktable: "darktable", alcedo: "Alcedo Studio" };
type Engine = keyof typeof names;
const engines: Engine[] = ["darktable", "alcedo"];
const controls = [
  ["exposure", "曝光", -3, 3, .1], ["contrast", "对比度", -50, 50, 1],
  ["highlights", "高光", -80, 80, 1], ["shadows", "阴影", -80, 80, 1],
  ["saturation", "饱和度", -50, 50, 1], ["sharpness", "锐化", 0, 100, 1],
] as const;
const initial = {
  darktable: { exposure: .5, contrast: 0, highlights: 0, shadows: 0, saturation: 0, sharpness: 0 },
  alcedo: { exposure: 1.5, contrast: 0, highlights: 0, shadows: 0, saturation: 15, sharpness: 0 },
};
type Output = "preview" | "full";
type Result = { url: string; output: Output; parameters: typeof initial.darktable };
export type RawView = { id: number; url: string; label: string };

export function RawDevelopmentPanel({ id, stem, count, show }: {
  id: number; stem: string; count: number; show: (view: RawView | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [available, setAvailable] = useState<Engine[] | null>(null);
  const [engine, setEngine] = useState<Engine>("darktable");
  const [settings, setSettings] = useState(initial);
  const [results, setResults] = useState<Partial<Record<Engine, Result>>>({});
  const [original, setOriginal] = useState(false);
  const [busy, setBusy] = useState<Output | null>(null);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const urls = useRef(new Set<string>());
  const alive = useRef(true);
  const parameters = settings[engine];
  const result = results[engine];
  const stale = result && JSON.stringify(parameters) !== JSON.stringify(result.parameters);
  useUnsavedChanges(JSON.stringify(initial) !== JSON.stringify(settings), !!busy);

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
      setEngine(choices[0] ?? "darktable");
    }).catch(() => { if (!cancelled) setError("无法检查显影程序，请收起后重新展开。"); });
    return () => { cancelled = true; };
  }, [open, available, count]);

  useEffect(() => {
    const label = names[engine] + (result?.output === "full" ? " · 全尺寸" : " · 预览");
    show(open && result && !original ? { id, url: result.url, label: label + (stale ? " · 上次结果" : "") } : null);
  }, [id, engine, open, original, result, show, stale]);

  async function render(output: Output) {
    if (lock.current || !available?.includes(engine)) return;
    lock.current = true;
    setBusy(output);
    setError("");
    try {
      const blob = await developRaw(id, { engine, output, ...parameters });
      if (!alive.current) return;
      const url = URL.createObjectURL(blob);
      urls.current.add(url);
      if (result) {
        URL.revokeObjectURL(result.url);
        urls.current.delete(result.url);
      }
      setResults(current => ({ ...current, [engine]: { url, output, parameters } }));
      setOriginal(false);
    } catch (reason) {
      if (alive.current) setError(reason instanceof Error ? reason.message : "显影失败，请检查软件版本。");
    } finally {
      lock.current = false;
      if (alive.current) setBusy(null);
    }
  }

  return <details className="edit-recipe-details raw-development" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>RAW 显影 · {busy ? "生成中…" : "可选外部工具"}</summary>
    {open && <div className="edit-recipe-panel">
      {count !== 1 ? <small>同组有多份 RAW，请先确认配对。</small> : <>
        {!available && !error && <small role="status">检查本机显影程序…</small>}
        {available && available.length < 2 && <small>
          {engines.filter(key => !available.includes(key)).map(key => names[key]).join("、")} 未配置或不可用。
          可在 config.toml 的 [tools] 中填写 {engines.filter(key => !available.includes(key)).map(key => key === "darktable" ? "darktable_mcp" : "alcedo_cli").join("、")} 的程序绝对路径后重启。原有 JPG 预览可独立使用。
        </small>}
        {!!available?.length && <>
          <fieldset disabled={!!busy}>
            <div className="raw-engines" role="group" aria-label="显影工具">
              {engines.map(key => <button key={key} disabled={!available.includes(key)}
                aria-pressed={key === engine} onClick={() => { setEngine(key); setOriginal(false); setError(""); }}>
                {names[key]}
              </button>)}
            </div>
            <div className="edit-parameter-grid">{controls.map(([key, label, min, max, step]) =>
              <label key={key}><span>{label}<b>{parameters[key]}{key === "exposure" ? " EV" : ""}</b></span>
                <input type="range" aria-label={"RAW " + label} min={min} max={max} step={step}
                  value={parameters[key]} onChange={event => setSettings({ ...settings, [engine]: {
                    ...parameters, [key]: Number(event.target.value),
                  } })} />
              </label>)}</div>
            <div className="edit-recipe-actions">
              <button onClick={() => setSettings({ ...settings, [engine]: initial[engine] })}>重置参数</button>
              <button className="primary" onClick={() => void render("preview")}>生成预览</button>
              <button onClick={() => void render("full")}>生成全尺寸 JPEG</button>
            </div>
          </fieldset>
          {busy && <small role="status">{names[engine]} 正在显影，首次启动可能需要几分钟…</small>}
          {stale && <small>参数已更改，当前结果尚未更新。</small>}
          {result && <div className="raw-result">
            <button onClick={() => setOriginal(!original)}>{original ? "查看显影结果" : "查看图库预览"}</button>
            {result.output === "full" && !stale && <a href={result.url} download={stem + "-" + engine + ".jpg"}>下载 JPEG</a>}
          </div>}
          <small>点击生成时仅处理临时 RAW 副本，不启用 AI 降噪。两款工具分别保留本张照片的参数与最近结果，切换照片或关闭详情后清除。请先下载需要的全尺寸成片。</small>
        </>}
      </>}
      {error && <small role="alert">{error}</small>}
    </div>}
  </details>;
}
