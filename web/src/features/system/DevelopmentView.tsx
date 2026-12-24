import { useRef, useState, type ReactNode } from "react";
import { libraryCapturesUrl } from "../../api";
import { defaultLibraryQuery } from "../../navigationState";
import { RawBatch, useRawBatch, type Entry } from "./RawBatch";
import { Stage } from "./DevelopmentStage";
import { DevelopedGallery, type Work } from "./DevelopedGallery";
import { useRead } from "./useDevelopmentRead";
import { confirmLeaveExcept } from "../../unsavedChanges";
import { LibraryThumbnail } from "../library/LibraryThumbnail";
import type { LibraryCapture, LibraryCapturesResponse, LibraryFilters } from "../library/types";
import { RawDevelopmentPanel, names, engines, preferenceKey, type Engine, type RawView, type Version } from "../details/RawDevelopmentPanel";
import type { OpenCapture } from "../details/types";
import "./development.css";

type Tool = Engine | "jpg";
const tools: Record<Tool, string> = { jpg: "仅用 JPG", ...names };
const firstFilters = { albumId: "", selection: "", rating: "", paired: false };
type Summary = { counts: Record<string, number>; total: number; damaged: number };
type Focus = { photo: Pick<LibraryCapture, "id" | "raw_key" | "stem" | "pairing_status">; draft?: Entry["draft"] };

export function DevelopmentView({ filters, revision, openCapture, children, initialPhoto }: {
  initialPhoto?: number | null;
  filters: LibraryFilters | null; revision: string; openCapture: OpenCapture; children: ReactNode;
}) {
  const [query, setQuery] = useState({ ...firstFilters, captureId: initialPhoto ?? null });
  const [offset, setOffset] = useState(0);
  const [chosen, setChosen] = useState<number | null>(null);
  const [preferred, setPreferred] = useState(() => window.localStorage.getItem(preferenceKey));
  const [choice, setChoice] = useState<Tool | null>(null);
  const [preview, setPreview] = useState<RawView | null>(null);
  const [restore, setRestore] = useState<Version | null>(null);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const refreshGallery = () => setCatalogRevision(n => n + 1);
  const batch = useRawBatch(refreshGallery);
  const [rendering, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const busy = rendering || batch.busy || exporting;
  const [focus, setFocus] = useState<Focus | null>(null);
  const [sequence, setSequence] = useState(0);
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(0);
  const [retry, setRetry] = useState(0);
  const [gallery, setGallery] = useState(false);
  const [startAll, setStartAll] = useState(false);
  const [jump, setJump] = useState(0);
  const works = useRef<HTMLDetailsElement>(null);
  const editor = useRef<HTMLElement>(null);
  function showWorks(all: boolean) {
    if (busy) return;
    setJump(n => n + 1);
    setStartAll(all); setGallery(true);
    works.current?.scrollIntoView?.({ block: "start" });
  }
  const summary = useRead<Summary>("/api/developed/summary", saved + ":" + retry);
  const versions = (photo: Focus["photo"]) => summary.data?.counts?.[photo.id + ":" + photo.raw_key] ?? 0;
  const [legacy, setLegacy] = useState(false);
  const engineStatus = useRead<{ engines: Engine[] }>("/api/raw-engines", String(retry));
  const available = engines.filter(key => engineStatus.data?.engines.includes(key));
  const preferredEngine = available.find(key => key === preferred);
  const tool = choice ? (choice === "jpg" || available.includes(choice) ? choice : "jpg")
    : preferredEngine ?? (preferred ? "jpg" : available[0] ?? "jpg");
  const pageSize = 12;
  const url = libraryCapturesUrl({ ...defaultLibraryQuery, ...query, pageSize, sort: "rating" }, offset)
    + "&development=true" + (query.captureId ? "&capture_id=" + query.captureId : "") + (query.paired ? "&paired_only=true" : "");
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
  function loadWork(item: Work) {
    if (busy || !item.linked || !item.jpeg_present || !confirmLeaveExcept(batch.retained)) return;
    if (item.capture_id !== current || item.source_key !== photo?.raw_key) {
      setEditing(false); setSequence(n => n + 1); setPreview(null);
      setFocus({ photo: { id: item.capture_id, stem: item.stem, raw_key: item.source_key, pairing_status: "paired" } });
    }
    setChoice(item.recipe.engine); setRestore({ ...item });
    editor.current?.scrollIntoView?.({ block: "start" });
  }
  const filter = (value: Partial<typeof query>) => select(null, 0, { ...query, ...value, captureId: null });
  return <div className="development">
    <section ref={editor} className="panel dev-editor">
      <fieldset className="dev-toolbar dev-filters" disabled={busy}>
        {query.captureId && <button onClick={() => filter({})}>仅当前照片 ×</button>}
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
        <button onClick={() => showWorks(true)}>作品库{summary.data?.total != null ? " · " + summary.data.total : ""}</button>
        <span className="dev-count">{page.data ? page.data.count + (query.captureId ? " 张" : " 张 · 高星优先") : ""}</span>
        <button disabled={!offset} onClick={() => select(null, offset - pageSize)}>上一页</button>
        <button disabled={offset + pageSize >= (page.data?.count ?? 0)} onClick={() => select(null, offset + pageSize)}>下一页</button>
      </fieldset>
      <RawBatch batch={batch} open={openEntry} available={available} disabled={busy}
        sync={item => {
          if (item.photo.id !== current || item.photo.raw_key !== photo?.raw_key || !item.draft) return;
          setSequence(n => n + 1); setFocus(item); setChoice(item.draft.engine);
          setRestore(null); setPreview(null);
        }}
        editing={editing && !!queued} refresh={() => setSaved(n => n + 1)} />
      <div className="dev-layout">
        {photo ? <Stage key={photo.id} image={"/api/thumbnails/" + photo.id + "?size=1280"}
          view={preview?.id === photo.id && tool !== "jpg" && paired ? preview : null} /> :
          <div className="dev-empty">{page.error ? <p role="alert">{page.error}</p> : page.data ?
            <><p>当前范围没有照片</p><button onClick={() => filter(firstFilters)}>清除筛选</button></> :
            <p role="status">正在读取照片…</p>}</div>}
        <aside className="dev-controls">
          <div className="dev-toolbar"><strong>{photo?.stem ?? "后期工具"}</strong>
            {photo && <button disabled={busy} onClick={() => openCapture(photo.id, focus ? [photo.id] : items.map(p => p.id), "analyze")}>详情与 JPG 方案</button>}
          </div>
          {paired && photo && <div className="dev-toolbar">
            <button disabled={busy} onClick={() => showWorks(false)}>
              本张历史{summary.data ? " · " + versions(photo) + " 版" : ""}
            </button>
            {focus && !items.some(v => v.id === current) &&
              <button disabled={busy} onClick={() => select(null)}>返回当前筛选</button>}
          </div>}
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
          {photo && paired && <RawDevelopmentPanel key={photo.id + ":" + photo.raw_key + ":" + sequence} id={photo.id} stem={photo.stem} count={1} show={setPreview}
            bench={{ available, tool, restore, setBusy, setEditing, blocked: batch.busy || exporting,
              source: photo.raw_key, draft: focus?.draft, targets: batch.targets.length, queued: !!queued,
              stage: (draft, single) => batch.stage(photo.id, draft, single), exported: refreshGallery,
              saved: () => { setSaved(n => n + 1); setStartAll(false); setGallery(true); } }} />}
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
        {versions(item) > 0 && <b className="work-count">{versions(item)} 版</b>}
        <span>{item.stem}</span><small>{item.user_pick ? "保留 · " : ""}{item.user_rating ? item.user_rating + "★ · " : ""}{item.pairing_status === "paired" ? "RAW" : "JPG"}</small>
      </button>
        {item.raw_key && !!available.length && <input type="checkbox" aria-label={"加入批次 " + item.stem}
          checked={!!entry} disabled={busy} onChange={() => entry ? batch.remove(item.id) : batch.add([item])} />}
        </div>;
      })}</div>
      {page.error && <div role="alert">{photo && "刷新照片失败，当前保留上次结果。"}
        <button disabled={editing || busy} onClick={() => setRetry(retry + 1)}>重试读取照片</button></div>}
    </section>
    <details ref={works} className="panel dev-fold" open={gallery} onToggle={e => {
      if (gallery !== e.currentTarget.open) setGallery(e.currentTarget.open);
    }}>
      <summary onClick={event => { if (exporting) event.preventDefault(); }}>已保存作品与版本 <small>原片关联 · 版本对比 · 导出记录</small></summary>
      {gallery && <DevelopedGallery key={String(current) + "-" + saved + "-" + jump}
        current={paired ? current : undefined} startAll={startAll} revision={revision + ":" + catalogRevision}
        available={available} busy={busy} openCapture={openCapture} restore={loadWork} refresh={refreshGallery} setExporting={setExporting} />}
    </details>
    <details className="panel dev-fold" onToggle={e => setLegacy(e.currentTarget.open)}>
      <summary>Lightroom Classic <small>可选 · 展开后只读预检与生成准备清单</small></summary>
      {legacy && <div className="page-stack">{children}</div>}
    </details>
  </div>;
}
