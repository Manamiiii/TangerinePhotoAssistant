import { useEffect, useRef, useState, type ReactNode } from "react";
import { getJson, libraryCapturesUrl, exportDeveloped } from "../../api";
import { defaultLibraryQuery } from "../../navigationState";
import { RawBatch, useRawBatch, type Entry } from "./RawBatch";
import { Histogram } from "./Histogram";
import { confirmLeaveExcept, useUnsavedChanges } from "../../unsavedChanges";
import { LibraryThumbnail } from "../library/LibraryThumbnail";
import type { LibraryCapturesResponse, LibraryFilters } from "../library/types";
import { RawDevelopmentPanel, names, engines, preferenceKey, type Engine, type RawView, type Version } from "../details/RawDevelopmentPanel";
import type { OpenCapture } from "../details/types";
import "./development.css";

type Tool = Engine | "jpg";
const tools: Record<Tool, string> = { jpg: "仅用 JPG", ...names };
const firstFilters = { albumId: "", selection: "", rating: "", paired: false };
type SavedPage = { items: Version[]; count: number; damaged: number };

function useRead<T>(url: string, revision: string, paused = false) {
  const [state, setState] = useState<{ url: string; data?: T; error?: string }>({ url: "" });
  const loaded = useRef("");
  useEffect(() => {
    const key = url + ":" + revision;
    if (paused || loaded.current === key) return;
    const controller = new AbortController();
    if (url) getJson<T>(url, { signal: controller.signal, cache: "no-store" }).then(data => {
      if (!controller.signal.aborted) {
        loaded.current = key;
        setState({ url, data });
      }
    }).catch((error: Error) => {
      if (controller.signal.aborted) return;
      loaded.current = "";
      setState(old => ({
        url, data: old.url === url ? old.data : undefined, error: error.message,
      }));
    });
    return () => controller.abort();
  }, [url, revision, paused]);
  return state.url === url ? state : { url };
}

function Stage({ image, view }: { image: string; view: RawView | null }) {
  const [compare, setCompare] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [position, setPosition] = useState([50, 50]);
  const [failed, setFailed] = useState<string[]>([]);
  const [loaded, setLoaded] = useState<HTMLImageElement | null>(null);
  const main = view ?? { url: image, label: "图库 JPG" };
  const second = view?.other ?? { url: image, label: "图库 JPG" };
  const dual = compare && !!view;
  return <div className="dev-stage">
    <div className="dev-toolbar">
      <button disabled={!view} aria-pressed={dual} onClick={() => setCompare(!dual)}>
        {dual ? "单图" : view?.other ? "双引擎对比" : "与 JPG 对比"}
      </button>
      <span>{zoom > 1 ? "移动指针同步查看局部" : "适应窗口"}</span>
      {[1, 2, 4].map(n => <button key={n} aria-pressed={zoom === n} onClick={() => setZoom(n)}>{n}×</button>)}
    </div>
    <div className="dev-canvas">
      {(dual ? [main, second] : [main]).map(({ url, label }) =>
        <figure key={(url === main.url ? "main:" : "other:") + url} onPointerMove={e => {
          if (zoom === 1) return;
          const box = e.currentTarget.getBoundingClientRect();
          setPosition([(e.clientX - box.left) / box.width * 100, (e.clientY - box.top) / box.height * 100]);
        }}>
          {failed.includes(url) ? <span role="alert">图像不可用，请刷新后重试</span> :
            <img draggable={false} onLoad={event => { if (url === main.url) setLoaded(event.currentTarget); }} alt={label} src={url} onError={() => setFailed(old => [...old, url])}
              style={{ transform: "scale(" + zoom + ")", transformOrigin: position.join("% ") + "%" }} />}
          <figcaption>{label}</figcaption>
        </figure>)}
    </div>
    <Histogram image={loaded?.getAttribute("src") === main.url ? loaded : null} label={main.label} />
  </div>;
}

function Gallery({ current, restore, available, busy }: {
  current?: number; restore: (version: Version) => void; available: Engine[]; busy: boolean;
}) {
  const [all, setAll] = useState(!current);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [view, setView] = useState<Version | null>(null);
  const [error, setError] = useState("");
  const [bundle, setBundle] = useState("");
  const [working, setWorking] = useState(false);
  const lock = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useUnsavedChanges(false, working);
  useEffect(() => () => { if (bundle) URL.revokeObjectURL(bundle); }, [bundle]);
  const page = useRead<SavedPage>("/api/developed?offset=" + offset + (current && !all ? "&capture_id=" + current : ""), String(retry));
  function changePage(next: number) {
    setSelected([]); setBundle(""); setView(null); setOffset(next); setError("");
  }
  async function pack() {
    if (lock.current) return;
    lock.current = true; setWorking(true); setError(""); setBundle("");
    try {
      const archive = await exportDeveloped(selected);
      if (alive.current) setBundle(URL.createObjectURL(archive));
    }
    catch (reason) { setError((reason as Error).message); }
    finally { lock.current = false; setWorking(false); }
  }
  return <fieldset className="dev-gallery" disabled={working || busy}>
    <div className="dev-toolbar">
      {current && <button aria-pressed={!all} onClick={() => { changePage(0); setAll(false); }}>本张历史</button>}
      <button aria-pressed={all} onClick={() => { changePage(0); setAll(true); }}>全部作品</button>
      <button onClick={() => { changePage(0); setRetry(retry + 1); }}>刷新</button>
      <button disabled={!selected.length} onClick={pack}>{working ? "打包中…" : "打包所选 · " + selected.length}</button>
      {bundle && <a href={bundle} download="developed.zip">下载 ZIP</a>}
      {offset > 0 && <button onClick={() => changePage(offset - 20)}>上一页</button>}
      {(page.data?.count ?? 0) > offset + 20 && <button onClick={() => changePage(offset + 20)}>下一页</button>}
    </div>
    {(error || page.error) && <p role="alert">{error || page.error}</p>}
    {page.data?.damaged ? <p role="alert">有 {page.data.damaged} 条记录不完整，请核对工作区 Developed 目录。</p> : null}
    {!page.data && !page.error && <p role="status">正在读取作品…</p>}
    {page.data?.count === 0 && <p>这里会显示主动保存的全尺寸 JPEG 与显影参数。</p>}
    {view && <div className="dev-saved">
      <button onClick={() => setView(null)}>关闭作品预览</button>
      <img key={view.id} src={"/api/developed/" + view.id} alt={view.stem} onError={() => setError("无法读取作品，请核对文件完整性")} />
    </div>}
    {page.data?.items.map(item => <div className="dev-record" key={item.id}>
      <label><input type="checkbox" checked={selected.includes(item.id)} onChange={e => {
        setBundle(""); setSelected(e.target.checked ? [...selected, item.id] : selected.filter(k => k !== item.id));
      }} /> {item.stem}</label>
      <span>{names[item.recipe.engine]} · {item.recipe.exposure} EV · {new Date(item.created_at).toLocaleString()}</span>
      <button onClick={() => setView(item)}>查看</button>
      {!all && current === item.capture_id && available.includes(item.recipe.engine) &&
        <button onClick={() => restore(item)}>载入版本</button>}
      <a download={item.stem + "-" + item.recipe.engine + "-" + item.id.slice(0, 8) + ".jpg"} href={"/api/developed/" + item.id}>下载 JPEG</a>
    </div>)}
  </fieldset>;
}

export function DevelopmentView({ filters, revision, openCapture, children }: {
  filters: LibraryFilters | null; revision: string; openCapture: OpenCapture; children: ReactNode;
}) {
  const [query, setQuery] = useState(firstFilters);
  const [offset, setOffset] = useState(0);
  const [chosen, setChosen] = useState<number | null>(null);
  const [preferred, setPreferred] = useState(() => window.localStorage.getItem(preferenceKey));
  const [choice, setChoice] = useState<Tool | null>(null);
  const [preview, setPreview] = useState<RawView | null>(null);
  const [restore, setRestore] = useState<Version | null>(null);
  const batch = useRawBatch();
  const [rendering, setBusy] = useState(false);
  const busy = rendering || batch.busy;
  const [focus, setFocus] = useState<Entry | null>(null);
  const [sequence, setSequence] = useState(0);
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(0);
  const [retry, setRetry] = useState(0);
  const [gallery, setGallery] = useState(false);
  const [legacy, setLegacy] = useState(false);
  const engineStatus = useRead<{ engines: Engine[] }>("/api/raw-engines", String(retry));
  const available = engines.filter(key => engineStatus.data?.engines.includes(key));
  const preferredEngine = available.find(key => key === preferred);
  const tool = choice ? (choice === "jpg" || available.includes(choice) ? choice : "jpg")
    : preferredEngine ?? (preferred ? "jpg" : available[0] ?? "jpg");
  const pageSize = 12;
  const url = libraryCapturesUrl({ ...defaultLibraryQuery, ...query, pageSize, sort: "rating" }, offset)
    + "&development=true" + (query.paired ? "&paired_only=true" : "");
  // A rating change in the detail panel can reorder the strip while a draft is open.
  const page = useRead<LibraryCapturesResponse>(url, revision + ":" + retry, editing || busy);
  const items = page.data?.items ?? [];
  const photo = focus?.photo ?? items.find(p => p.id === chosen) ?? items[0];
  const current = photo?.id;
  const paired = photo?.pairing_status === "paired";
  const queued = batch.targets.find(e => e.photo.id === current && e.photo.raw_key === photo?.raw_key);
  function select(id: number | null, next = offset, values = query, entry?: Entry) {
    if (busy || !confirmLeaveExcept(batch.retained)) return;
    setSequence(n => n + 1);
    setFocus(entry ?? null);
    if (entry?.draft) setChoice(entry.draft.engine);
    setEditing(false); setRestore(entry?.version ?? null); setPreview(null); setChosen(id); setQuery(values); setOffset(next);
  }
  function openEntry(entry: Entry) {
    select(entry.photo.id, offset, query, entry);
  }
  const pairs = items.filter(item => item.raw_key);
  const filter = (value: Partial<typeof query>) => select(null, 0, { ...query, ...value });
  return <div className="development">
    <section className="panel dev-editor">
      <fieldset className="dev-toolbar dev-filters" disabled={busy}>
        <select aria-label="工作台相册" value={query.albumId} onChange={e => filter({ albumId: e.target.value })}>
          <option value="">全部相册</option><option value="__unassigned__">未归入相册</option>
          {filters?.collections?.map(c => <option value={"set:" + c.id} key={"set:" + c.id}>相册集 · {c.name}</option>)}
          {filters?.albums.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
        <select aria-label="人工星级" value={query.rating} onChange={e => filter({ rating: e.target.value })}>
          <option value="">全部星级</option>{[5, 4, 3, 2, 1].map(n => <option key={n} value={n}>{n} 星</option>)}
        </select>
        <select aria-label="选片标记" value={query.selection} onChange={e => filter({ selection: e.target.value })}>
          <option value="">全部标记</option><option value="picked">已保留</option><option value="unreviewed">未评价</option>
        </select>
        <label><input type="checkbox" checked={query.paired} onChange={e => filter({ paired: e.target.checked })} /> 仅 JPG + RAW</label>
        <span className="dev-count">{page.data ? page.data.count + " 张 · 高星优先" : ""}</span>
        <button disabled={!offset} onClick={() => select(null, offset - pageSize)}>上一页</button>
        <button disabled={offset + pageSize >= (page.data?.count ?? 0)} onClick={() => select(null, offset + pageSize)}>下一页</button>
      </fieldset>
      <RawBatch batch={batch} open={openEntry} available={available} disabled={busy}
        editing={editing && !!queued} refresh={() => setSaved(n => n + 1)} />
      <div className="dev-layout">
        {photo ? <Stage key={photo.id} image={"/api/thumbnails/" + photo.id + "?size=1280"}
          view={preview?.id === photo.id && tool !== "jpg" && paired ? preview : null} /> :
          <div className="dev-empty">{page.error ? <p role="alert">{page.error}</p> : page.data ?
            <><p>当前范围没有照片</p><button onClick={() => select(null, 0, firstFilters)}>清除筛选</button></> :
            <p role="status">正在读取照片…</p>}</div>}
        <aside className="dev-controls">
          <div className="dev-toolbar"><strong>{photo?.stem ?? "后期工具"}</strong>
            {photo && <button disabled={busy} onClick={() => openCapture(photo.id, focus ? [photo.id] : items.map(p => p.id), "analyze")}>详情与 JPG 方案</button>}
          </div>
          <div className="dev-tools" role="group" aria-label="工作台工具">
            {(["jpg", ...engines] as Tool[]).map(key => <button key={key} aria-pressed={key === tool}
              disabled={busy || (key !== "jpg" && !available.includes(key))}
              onClick={() => setChoice(key)}>{tools[key]}{preferred === key && " · 默认"}</button>)}
          </div>
          <div className="dev-toolbar">
            <button disabled={busy || preferred === tool} onClick={() => { window.localStorage.setItem(preferenceKey, tool); setPreferred(tool); }}>设为本机默认</button>
            <button disabled={busy} onClick={() => setRetry(retry + 1)}>重新检查</button>
          </div>
          {engineStatus.error && <p role="alert">显影程序状态不可用，仍可查看 JPG。</p>}
          {preferred && preferred !== "jpg" && !preferredEngine && engineStatus.data && <p>默认工具不可用，请手动选择。</p>}
          {engineStatus.data && !available.length && <p>两款工具均可选。可在 config.toml 的 [tools] 中配置 darktable_mcp 或 alcedo_cli，重启后生效。</p>}
          {tool === "jpg" ? <p>当前使用图库 JPG。通过「详情与 JPG 方案」可预览调整并保存参数，无需安装外部软件。</p>
            : photo && !paired && <p>需要一组明确配对的 JPG 与 RAW。可勾选「仅 JPG + RAW」筛选。</p>}
          {photo && paired && <RawDevelopmentPanel key={photo.id + ":" + sequence} id={photo.id} stem={photo.stem} count={1} show={setPreview}
            bench={{ available, tool, restore, setBusy, setEditing, blocked: batch.busy,
              source: photo.raw_key, draft: focus?.draft, targets: batch.targets.length, queued: !!queued,
              stage: (draft, single) => batch.stage(photo.id, draft, single), saved: () => { setSaved(n => n + 1); setGallery(true); } }} />}
        </aside>
      </div>
      {!!pairs.length && !!available.length && <div className="dev-toolbar raw-select">
        <button disabled={busy} onClick={() => batch.add(pairs)}>选中本页配对照片</button>
        <span>勾选缩略图加入批次，最多 20 张。可在右侧套用当前参数。</span>
      </div>}
      <div className="dev-strip">{items.map(item => {
        const entry = batch.entries.find(e => e.photo.id === item.id);
        return <div className="dev-frame" key={item.id}>
        <button disabled={busy}
        aria-pressed={item.id === current} onClick={() => { if (item.id !== current) entry?.draft ? openEntry(entry) : select(item.id); }}>
        <LibraryThumbnail src={item.thumbnail_url} alt={item.stem} />
        <span>{item.stem}</span><small>{item.user_pick ? "保留 · " : ""}{item.user_rating ? item.user_rating + "★ · " : ""}{item.pairing_status === "paired" ? "RAW" : "JPG"}</small>
      </button>
        {item.raw_key && !!available.length && <input type="checkbox" aria-label={"加入批次 " + item.stem}
          checked={!!entry} disabled={busy} onChange={() => entry ? batch.remove(item.id) : batch.add([item])} />}
        </div>;
      })}</div>
      {page.error && <div role="alert">{photo && "刷新照片失败，当前保留上次结果。"}
        <button disabled={editing || busy} onClick={() => setRetry(retry + 1)}>重试读取照片</button></div>}
    </section>
    <details className="panel dev-fold" open={gallery} onToggle={e => setGallery(e.currentTarget.open)}>
      <summary>已保存作品与版本 <small>查看历史 · 单张或批量下载</small></summary>
      {gallery && <Gallery key={String(current) + "-" + saved} current={paired ? current : undefined}
        available={available} busy={busy} restore={item => {
          if (!confirmLeaveExcept(batch.retained)) return;
          setChoice(item.recipe.engine); setRestore({ ...item });
        }} />}
    </details>
    <details className="panel dev-fold" onToggle={e => setLegacy(e.currentTarget.open)}>
      <summary>Lightroom Classic <small>可选 · 展开后只读预检与生成准备清单</small></summary>
      {legacy && <div className="page-stack">{children}</div>}
    </details>
  </div>;
}
