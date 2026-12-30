import { useEffect, useRef, useState } from "react";
import { getJson, libraryCapturesUrl } from "../../api";
import { navigationHash, readNavigationState } from "../../navigationState";
import type { LibraryCapturesResponse, LibraryQuery } from "./types";
import type { CaptureDetail } from "../details/types";
import "./albumProgress.css";

export type Bookmark = { id: number; stem: string; offset: number; query: LibraryQuery };
type Index = { scope: string; ids: number[] };
type Progress = {
  album: string; key: string; members: Set<number>; seen: Set<number>; last: Bookmark | null;
  warning: string;
};

export function readProgress(album: string, index: Index): Progress {
  const key = "tangerine-selection-v1:" + index.scope;
  const members = new Set(index.ids);
  const empty: Progress = { album, key, members, seen: new Set(), last: null, warning: "" };
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return empty;
    const { id, stem, hash, seen } = JSON.parse(raw);
    const { libraryQuery: query, libraryOffset: offset } = readNavigationState(hash);
    if (query.albumId !== album || !Number.isSafeInteger(id) || id < 1 ||
        typeof stem !== "string" || !Array.isArray(seen)) throw new Error();
    return { ...empty, last: { id, stem, offset, query },
      seen: new Set(seen.filter(value => members.has(value))) };
  } catch {
    return { ...empty, warning: "无法读取上次进度，评分不受影响。" };
  }
}

export function remember(progress: Progress, mark: Bookmark): Progress {
  if (mark.query.albumId !== progress.album || !progress.members.has(mark.id)) return progress;
  const seen = new Set(progress.seen).add(mark.id);
  const hash = navigationHash({ view: "library", librarySection: "photos",
    libraryQuery: mark.query, libraryOffset: mark.offset, captureId: null });
  let warning = "";
  try {
    localStorage.setItem(progress.key, JSON.stringify({ id: mark.id, stem: mark.stem, hash, seen: [...seen] }));
  } catch {
    warning = "无法保存到本机，选片进度仅本次有效。";
  }
  return { ...progress, seen, last: mark, warning };
}

// Saved pages are hints. Resolve the current rank before opening a photo, including
// a member whose folded group now has a different cover.
export async function loadBookmark(mark: Bookmark, signal: AbortSignal) {
  const url = libraryCapturesUrl(mark.query, mark.offset) + "&locate_id=" + mark.id;
  const page = await getJson<LibraryCapturesResponse>(url, { signal, cache: "no-store" });
  const match = page.items.find(item => String(item.album_id) === mark.query.albumId &&
    item.selection_capture_ids.includes(mark.id));
  const context = page.items.map(item => item === match ? mark.id : item.id);
  if (signal.aborted || !match) return { page, detail: null, context };
  const detail = await getJson<CaptureDetail>("/api/captures/" + mark.id, { signal, cache: "no-store" });
  if (detail.id !== mark.id || detail.stem !== mark.stem) return { page, detail: null, context };
  return { page, detail, context };
}

export function useAlbumProgress(album: string, revision: number) {
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const live = useRef<Progress | null>(null);
  const pending = useRef<Bookmark[]>([]);
  useEffect(() => {
    live.current = null;
    setProgress(null);
    setError("");
    pending.current = pending.current.filter(mark => mark.query.albumId === album);
    if (!album) return;
    const controller = new AbortController();
    getJson<Index>("/api/albums/" + album + "/selection-index", { signal: controller.signal, cache: "no-store" })
      .then(index => {
        if (controller.signal.aborted) return;
        const saved = readProgress(album, index);
        live.current = pending.current.reduce(remember, saved);
        pending.current = [];
        setProgress(live.current);
      }).catch(() => {
        if (!controller.signal.aborted) setError("暂时无法读取相册进度");
      });
    return () => controller.abort();
  }, [album, revision, retry]);

  function viewed(mark: Bookmark) {
    if (!album || mark.query.albumId !== album) return;
    if (live.current?.album !== album) {
      pending.current.push(mark);
      return;
    }
    live.current = remember(live.current, mark);
    setProgress(live.current);
  }
  return { progress: progress?.album === album ? progress : null, viewed, error, retry: () => setRetry(n => n + 1) };
}

export function AlbumProgress({ progress, error, retry, resume, busy }: {
  progress: Progress | null; error: string; retry: () => void;
  resume: (last: Bookmark) => void; busy: boolean;
}) {
  if (error) return <div className="album-progress" role="alert">{error}<button className="toolbar-button" onClick={retry}>重试</button></div>;
  if (!progress || !progress.members.size) return null;
  const { last, members, seen, warning } = progress;
  return <section className="album-progress" aria-label="相册选片进度">
    <div className="album-progress-meter">
      <span>已浏览 <strong>{seen.size.toLocaleString()} / {members.size.toLocaleString()}</strong></span>
      <progress value={seen.size} max={members.size} aria-label="已浏览照片" />
    </div>
    <div className="album-progress-anchor">
      {warning || (last ? <span title={last.stem}>上次看到　<b>{last.stem}</b></span> : "打开大图后自动记住位置")}
    </div>
    {last && <button className="primary-action" disabled={busy} onClick={() => resume(last)}
      title="恢复上次的排序、筛选和连拍折叠状态">{busy ? "正在定位…" : "继续上次选片"}</button>}
  </section>;
}
