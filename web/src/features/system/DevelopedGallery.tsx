import { useEffect, useRef, useState } from "react";
import { exportDeveloped } from "../../api";
import { ModalShell } from "../../components/ModalShell";
import { useUnsavedChanges } from "../../unsavedChanges";
import { LibraryThumbnail } from "../library/LibraryThumbnail";
import { names, type Engine, type Version } from "../details/RawDevelopmentPanel";
import type { OpenCapture } from "../details/types";
import { Stage } from "./DevelopmentStage";
import { useRead } from "./useDevelopmentRead";

type Receipt = {
  id: string; format: "jpeg" | "zip"; created_at: string; count: number; size_bytes: number; sha256: string;
};
export type Work = Version & {
  source_key: string; linked: boolean; jpeg_present: boolean; album_name: string | null;
  number: number; total: number; exports: Receipt[];
};
type SavedPage = { items: Work[]; count: number; damaged: number; damaged_exports: number };
const empty = { search: "", engine: "", status: "", related: "", export_id: "" };
const url = (item: Work) => "/api/developed/" + item.id;
const title = (item: Work) => "V" + item.number + " · " + names[item.recipe.engine];
const canOpen = (item: Work) => item.linked && item.jpeg_present;
const timestamp = (value: string) => new Date(value).toLocaleString();

// Local labels only. The version ID binds the label to a particular work,
// never to another capture with the same filename.
const finalKey = (work: Work) => "tangerine-final-v1:" + work.capture_id + ":" + work.source_key;
function readFinal(work: Work) {
  try { return window.localStorage.getItem(finalKey(work)); }
  catch { return undefined; }
}

function Recipe({ item }: { item: Work }) {
  const r = item.recipe;
  return <div className="work-recipe">
    <strong>{title(item)} · {timestamp(item.created_at)}</strong>
    <span>曝光 {r.exposure} EV · 对比度 {r.contrast} · 高光 {r.highlights} · 阴影 {r.shadows} · 饱和度 {r.saturation} · 锐化 {r.sharpness}</span>
    {!!(r.sky || r.shadow_lift || r.texture) && <span>蓝天去灰 {r.sky} · 逆光提亮 {r.shadow_lift} · 机身细节 {r.texture}</span>}
    {!!r.veil && <span>局部去暖雾 {r.veil}% · 中心 {r.veil_x}% / {r.veil_y}% · 半径 {r.veil_radius}% · 高宽比 {r.veil_aspect ?? 100}%</span>}
    <span>高光保护 {r.recovery} · 色温 {r.warmth} · 色调 {r.tint} · 降噪 {r.denoise} · 裁剪（左 / 右 / 上 / 下）{[r.crop_left, r.crop_right, r.crop_top, r.crop_bottom].join("% / ")}%</span>
  </div>;
}

function Viewer({ item, other, close }: { item: Work; other?: Work; close: () => void }) {
  return <ModalShell expanded title={item.stem + (other ? " · 版本对比" : " · 成片预览")} close={close}>
    <div className="work-viewer">
      <Stage image={canOpen(item) ? "/api/thumbnails/" + item.capture_id + "?size=1280" : ""}
        paired={!!other} pairLabel="版本对比" view={{ id: item.capture_id, url: url(item), label: title(item),
          other: other ? { url: url(other), label: title(other) } : undefined }} />
      <div className="work-recipes"><Recipe item={item} />{other && <Recipe item={other} />}</div>
    </div>
  </ModalShell>;
}

export function DevelopedGallery({ current, available, busy, restore, openCapture, startAll, revision, refresh, setExporting }: {
  current?: number; available: Engine[]; busy: boolean; restore: (item: Work) => void; openCapture: OpenCapture;
  setExporting: (value: boolean) => void;
  startAll: boolean; revision: string; refresh: () => void;
}) {
  const [all, setAll] = useState(startAll || !current);
  const [filters, setFilters] = useState(empty);
  const [text, setText] = useState("");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Work[]>([]);
  const [view, setView] = useState<[Work, Work?] | null>(null);
  const [, refreshMarks] = useState(0);
  useEffect(() => {
    const refresh = (e: StorageEvent) => {
      if (!e.key || e.key.startsWith("tangerine-final-v1:")) refreshMarks(n => n + 1);
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, []);
  const [error, setError] = useState("");
  const [bundle, setBundle] = useState<{ url: string; name: string; item?: Work } | null>(null);
  const [working, setWorking] = useState(false);
  const lock = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useUnsavedChanges(false, working);
  useEffect(() => () => { if (bundle) URL.revokeObjectURL(bundle.url); }, [bundle]);
  const params = new URLSearchParams({ offset: String(offset) });
  if (current && !all) params.set("capture_id", String(current));
  for (const [name, value] of Object.entries(filters)) if (value) params.set(name, value);
  const page = useRead<SavedPage>("/api/developed?" + params, revision);
  const count = page.data?.count ?? 0;
  const comparable = selected.length === 2 && selected[0].capture_id === selected[1].capture_id
    && selected[0].source_key === selected[1].source_key;
  function filter(next: typeof filters, global = all) {
    setSelected([]); setBundle(null); setView(null); setOffset(0); setError(""); setAll(global);
    setFilters(next); setText(next.search);
  }
  function markFinal(work: Work, previous: string | null | undefined) {
    if (previous === undefined || readFinal(work) !== previous) {
      refreshMarks(n => n + 1); setError("标记已变化或无法读取，请核对后再试。"); return;
    }
    if (previous && previous !== work.id && !window.confirm("将本张照片的本机定稿改为 " + title(work) + "？原有版本仍会保留。")) return;
    try {
      if (previous === work.id) window.localStorage.removeItem(finalKey(work));
      else window.localStorage.setItem(finalKey(work), work.id);
      refreshMarks(n => n + 1); setError("");
    } catch { setError("本机定稿标记保存失败，请检查浏览器存储。"); }
  }
  async function prepare(item?: Work) {
    if (lock.current) return;
    lock.current = true; setWorking(true); setExporting(true); setError(""); setBundle(null);
    try {
      const data = item ? await exportDeveloped([item.id], "jpeg") : await exportDeveloped(selected.map(v => v.id));
      if (alive.current) {
        const name = item ? item.stem + "-" + item.recipe.engine + "-" + item.id.slice(0, 8) + ".jpg" : "developed.zip";
        setBundle({ url: URL.createObjectURL(data), name, item });
        if (filters.status === "unrecorded") {
          setSelected([]); setOffset(0);
        }
        refresh();
      }
    } catch (reason) {
      if (alive.current) setError((reason as Error).message + "，请核对导出记录。");
    } finally { lock.current = false; setExporting(false); if (alive.current) setWorking(false); }
  }
  return <fieldset className="dev-gallery" disabled={working || busy}>
    <div className="dev-toolbar">
      {current && <button aria-pressed={!all} onClick={() => filter(empty, false)}>本张历史</button>}
      <button aria-pressed={all && !filters.related && !filters.export_id} onClick={() => filter(empty, true)}>全部作品</button>
      {filters.related && <strong>同一原片的版本</strong>}
      {filters.export_id && <strong>导出批次 · {filters.export_id.slice(0, 8)}</strong>}
      <span>{count} 个版本</span>
      <button onClick={() => { filter(filters); refresh(); }}>刷新</button>
      <form className="dev-toolbar work-search" onSubmit={e => { e.preventDefault(); filter({ ...filters, search: text.trim() }); }}>
        <input type="search" aria-label="搜索作品" maxLength={120} value={text} placeholder="照片名、相册或版本编号"
          onChange={e => setText(e.target.value)} />
        <button type="submit">搜索</button>
      </form>
      <select aria-label="筛选显影工具" value={filters.engine} onChange={e => filter({ ...filters, engine: e.target.value })}>
        <option value="">全部工具</option>
        <option value="darktable">darktable</option><option value="alcedo">Alcedo Studio</option>
      </select>
      <select aria-label="筛选作品状态" value={filters.status} onChange={e => filter({ ...filters, status: e.target.value })}>
        <option value="">全部状态</option>
        <option value="exported">有导出记录</option><option value="unrecorded">暂无导出记录</option>
        <option value="linked">原片已关联</option><option value="detached">原片记录不匹配</option>
      </select>
      {Object.values(filters).some(Boolean) && <button onClick={() => filter(empty)}>清除条件</button>}
    </div>
    <div className="dev-toolbar">
      <button disabled={!comparable} onClick={() => setView([selected[0], selected[1]])}>对比两个版本</button>
      <button disabled={!selected.length} onClick={() => void prepare()}>打包所选 · {selected.length}</button>
      {working && <span role="status">正在校验成片并生成导出文件…</span>}
      {bundle && <a href={bundle.url} download={bundle.name}>{bundle.item ? "下载 JPEG · " + bundle.item.stem : "下载 ZIP"}</a>}
      {!!selected.length && <button onClick={() => { if (!bundle?.item) setBundle(null); setSelected([]); }}>取消选择</button>}
      <span>{selected.length === 2 && !comparable ? "请选择同一原片的两个版本进行对比。" : "可跨页勾选 20 个版本，切换筛选会清空选择。"}</span>
      {offset > 0 && <button aria-label="上一页作品" onClick={() => setOffset(offset - 20)}>上一页</button>}
      {count > 20 && <span>第 {offset / 20 + 1} / {Math.ceil(count / 20)} 页</span>}
      {count > offset + 20 && <button aria-label="下一页作品" onClick={() => setOffset(offset + 20)}>下一页</button>}
    </div>
    <small>每张照片可以标记一个本机定稿。标记仅保存在当前浏览器，不会覆盖版本或自动导出。</small>
    <small>导出记录表示已生成 JPEG 或 ZIP，无法确认浏览器是否保存。旧版本没有记录也可能已下载。</small>
    {(error || page.error) && <p role="alert">{error || page.error}</p>}
    {page.data?.damaged ? <p role="alert">有 {page.data.damaged} 条作品记录不完整，请核对工作区 Developed 目录。</p> : null}
    {page.data?.damaged_exports ? <p role="alert">有 {page.data.damaged_exports} 条导出记录无法读取，统计可能不全。</p> : null}
    {!page.data && !page.error && <p role="status">正在读取作品…</p>}
    {page.data && !page.data.items.length && <p>当前范围没有作品。可切换到全部作品，或在工作台生成并保存版本。</p>}
    {view && <Viewer item={view[0]} other={view[1]} close={() => setView(null)} />}
    <div className="work-grid">{page.data?.items.map(item => {
      const final = readFinal(item);
      const checked = selected.some(v => v.id === item.id);
      return <article className="dev-record" key={item.id}>
        <button className="work-preview" aria-label={"预览 " + item.stem + " " + title(item)} onClick={() => setView([item])}>
          <LibraryThumbnail src={url(item) + "?preview=true"} alt={item.stem} />
        </button>
        <div className="work-info">
          <label><input type="checkbox" checked={checked} disabled={!checked && selected.length >= 20} onChange={e => {
            if (!bundle?.item) setBundle(null);
            setSelected(e.target.checked ? [...selected, item] : selected.filter(v => v.id !== item.id));
          }} /> {item.stem} · V{item.number}/{item.total}</label>
          <span>{names[item.recipe.engine]} · {item.recipe.exposure} EV · {timestamp(item.created_at)}</span>
          <small>{item.linked ? (item.album_name || "未归入相册") + (item.jpeg_present ? " · 原片已关联" : " · JPG 缺失或配对不唯一")
            : "原片记录不匹配，保留历史成片"}</small>
          <div className="dev-toolbar">
            <button onClick={() => setView([item])}>查看</button>
            <button aria-pressed={final === item.id} disabled={final === undefined}
              onClick={() => markFinal(item, final)}>{final === item.id ? "已定稿 · 取消" : "设为本机定稿"}</button>
            {item.total > 1 && <button onClick={() => filter({ ...empty, related: item.id }, true)}>同源版本</button>}
            {canOpen(item) && <button onClick={() => openCapture(item.capture_id, [item.capture_id], "analyze")}>原片详情</button>}
            {canOpen(item) && available.includes(item.recipe.engine) && <button onClick={() => restore(item)}>载入版本</button>}
            {bundle?.item?.id === item.id ? <a href={bundle.url} download={bundle.name}>下载 JPEG</a> :
              <button onClick={() => void prepare(item)}>准备 JPEG</button>}
          </div>
          {item.exports.length ? <details className="work-log">
            <summary>导出记录 · {item.exports.length} 次 · 最近 {timestamp(item.exports[0].created_at)}</summary>
            {item.exports.map(r => <div className="dev-toolbar" key={r.id}>
              <span>{timestamp(r.created_at)} · {r.format.toUpperCase()} · {(r.size_bytes / 1048576).toFixed(2)} MB</span>
              {r.format === "zip" && <button onClick={() => filter({ ...empty, export_id: r.id }, true)}>查看本批 · {r.count}</button>}
            </div>)}
          </details> : <small>暂无导出记录</small>}
        </div>
      </article>;
    })}</div>
  </fieldset>;
}
