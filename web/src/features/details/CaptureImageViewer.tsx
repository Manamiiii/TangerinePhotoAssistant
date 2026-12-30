import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { readOriginalJpeg } from "../../api";
import { changeZoom, fittedTransform, imageIsReady, previewUrl } from "./viewerState";

// The owner keys this component by photo identity. A cached onLoad must never be
// followed by an effect that resets loading=true for the same, already-ready img.
function PreviewImage({ url, alt, style, onReady }: { url: string; alt: string; style: CSSProperties; onReady: () => void }) {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const src = previewUrl(url, attempt);
  const imageRef = useCallback((image: HTMLImageElement | null) => {
    if (image && imageIsReady(image)) setStatus("ready");
  }, [src]);
  useEffect(() => {
    if (status !== "error" || attempt >= 2) return;
    const timer = window.setTimeout(() => {
      setStatus("loading");
      setAttempt((current) => current + 1);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [attempt, status]);
  useEffect(() => { if (status === "ready") onReady(); }, [status, onReady]);
  const failed = status === "error" && attempt >= 2;
  return <>
    {status !== "ready" && <span className="detail-image-loading" role={failed ? "alert" : "status"}>
      {failed ? "照片预览加载失败" : "正在加载照片…"}
      {failed && <button onClick={() => { setAttempt((current) => current + 1); setStatus("loading"); }}>重试加载</button>}
    </span>}
    <img key={src} ref={imageRef} draggable={false} className={status === "ready" ? "" : "loading"}
      style={style} src={src} alt={alt} onLoad={() => setStatus("ready")} onError={() => setStatus("error")} />
  </>;
}

const modeKey = "tangerine-viewer-jpeg-mode";
function initialMode() {
  try { return localStorage.getItem(modeKey) !== "fast"; } catch { return true; }
}

export function CaptureImageViewer({ url, name, onViewed, progressLabel, immersive, paired, controls, rawLabel, originalId, rating, rate, editing, previewRef }: {
  url: string; name: string; immersive: boolean; paired: boolean;
  onViewed?: () => void; progressLabel?: string;
  originalId?: number;
  rating?: number | null; rate?: (stars: number | null) => void; editing?: boolean;
  previewRef?: (node: HTMLDivElement | null) => void;
  rawLabel?: string;
  controls: ReactNode;
}) {
  const [transform, setTransform] = useState(fittedTransform);
  const container = useRef<HTMLDivElement | null>(null);
  const [high, setHigh] = useState(initialMode);
  const [requested, setRequested] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [fullUrl, setFullUrl] = useState("");
  const [nativeSize, setNativeSize] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [native, setNative] = useState(false);
  const [pixelZoom, setPixelZoom] = useState(1);
  const loadFull = originalId != null && (requested || (high && (immersive || !!fullUrl)));
  const ready = loadFull && !!nativeSize && !!fullUrl && !failed;
  // A thumbnail prefetch or a failed request must not advance the bookmark.
  const reported = useRef(false);
  const reportViewed = useCallback(() => {
    if (reported.current || !onViewed) return;
    reported.current = true;
    onViewed();
  }, [onViewed]);
  useEffect(() => { if (ready) reportViewed(); }, [ready, reportViewed]);
  const atNative = ready && native;
  const displayedZoom = atNative ? pixelZoom : transform.zoom;

  useEffect(() => {
    if (!loadFull || originalId == null) return;
    const controller = new AbortController();
    let objectUrl = "";
    const timer = window.setTimeout(async () => {
      try {
        const blob = await readOriginalJpeg(originalId, controller.signal);
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setFullUrl(objectUrl);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }, requested ? 0 : 550);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setFullUrl("");
      setNativeSize(null);
      setFailed(false);
    };
  }, [loadFull, originalId, attempt]);
  useEffect(() => {
    const element = container.current;
    if (!element || !nativeSize) return;
    const measure = () => {
      const fit = Math.min(element.clientWidth / nativeSize.width, element.clientHeight / nativeSize.height);
      if (fit > 0) setPixelZoom(1 / (fit * (window.devicePixelRatio || 1)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [nativeSize]);
  const drag = useRef<{ pointerId: number; startX: number; startY: number; x: number; y: number } | null>(null);
  const releaseDrag = useCallback(() => {
    const pointer = drag.current?.pointerId;
    drag.current = null;
    if (pointer != null && container.current?.hasPointerCapture(pointer)) container.current.releasePointerCapture(pointer);
  }, []);
  const fit = useCallback(() => { releaseDrag(); setNative(false); setTransform(fittedTransform); }, [releaseDrag]);
  useEffect(fit, [immersive, editing, fit]);
  const choose = (next: boolean) => {
    try { localStorage.setItem(modeKey, next ? "high" : "fast"); } catch { /* session only */ }
    setHigh(next);
    setRequested(next && !immersive);
    fit();
  };
  const toggleNative = () => {
    if (native && !failed) { fit(); return; }
    if (failed) { setFailed(false); setAttempt(value => value + 1); }
    if (!loadFull) setRequested(true);
    setNative(true);
    setTransform(fittedTransform);
  };
  const zoom = useCallback((delta: number) => {
    releaseDrag();
    setNative(false);
    setTransform(current => changeZoom(atNative ? { ...current, zoom: pixelZoom } : current, delta, pixelZoom));
  }, [releaseDrag, atNative, pixelZoom]);
  useEffect(() => {
    const element = container.current;
    if (!element || !immersive || editing) return;
    // React's delegated wheel listeners may be passive; bind locally so wheel
    // zoom cannot also scroll the page or emit preventDefault warnings.
    const wheel = (event: WheelEvent) => {
      if ((event.target as HTMLElement).closest("button, .detail-view-controls") || event.deltaY === 0) return;
      event.preventDefault();
      zoom(event.deltaY < 0 ? .25 : -.25);
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [immersive, zoom, editing]);
  const style = { transform: `translate(${transform.x}px, ${transform.y}px) scale(${displayedZoom})` };
  return <div ref={container} className={`detail-image ${displayedZoom > 1 ? "zoomed" : ""}`}
    onDoubleClick={event => {
      if (!editing && originalId && !(event.target as HTMLElement).closest("button, .detail-view-controls")) toggleNative();
    }}
    onPointerDown={(event) => {
      if (displayedZoom <= 1 || event.button !== 0 || (event.target as HTMLElement).closest("button, .detail-view-controls")) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: transform.x, y: transform.y };
    }}
    onPointerMove={(event) => {
      const current = drag.current;
      if (!current || current.pointerId !== event.pointerId) return;
      setTransform((value) => ({ ...value, x: current.x + event.clientX - current.startX, y: current.y + event.clientY - current.startY }));
    }}
    onPointerUp={releaseDrag} onPointerCancel={releaseDrag} onLostPointerCapture={() => { drag.current = null; }}>
    <PreviewImage onReady={reportViewed} key={url} url={url} alt={`${name} 大图预览`} style={{ ...style, visibility: ready ? "hidden" : "visible" }} />
    {loadFull && fullUrl && <img className="viewer-original" draggable={false} src={fullUrl} alt={`${name} 原图`}
      style={{ ...style, visibility: ready ? "visible" : "hidden" }}
      onLoad={e => setNativeSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
      onError={() => setFailed(true)} />}
    <div ref={previewRef} className="detail-preview-host" />
    {(paired || rawLabel) && <span className="raw-badge">{rawLabel ?? "JPG + RAW"}</span>}
    {immersive && rate && <div className="viewer-rating" role="group" aria-label="快速打星">
      {progressLabel && <span className="viewer-progress">{progressLabel}</span>}
      {[1,2,3,4,5].map(n => <button key={n} aria-label={n + " 星"} aria-pressed={rating === n}
        className={(rating ?? 0) >= n ? "filled" : ""} onClick={() => rate(rating === n ? null : n)}>★</button>)}
    </div>}
    <div className="detail-view-controls">
      {!editing && originalId != null && <>
        {immersive && <div className="viewer-mode" role="group" aria-label="画质">
          <button aria-pressed={!high} onClick={() => choose(false)}>快速预览</button>
          <button aria-pressed={high} onClick={() => choose(true)}>高清原图</button>
        </div>}
        <span className="viewer-source" role="status">{failed ? "原图不可用 · 预览中" :
          ready ? `原图 ${nativeSize.width}×${nativeSize.height}` : loadFull ? "预览中 · 正在载入原图" : "预览"}</span>
        <button onClick={toggleNative} aria-pressed={atNative} title="双击图片切换原始像素与适应窗口">
          {failed ? "重试原图" : atNative ? "返回适应" : "原图 1:1"}
        </button>
      </>}
      {immersive && !editing && <><button onClick={fit}>适应</button><button aria-label="缩小" disabled={displayedZoom <= 1} onClick={() => zoom(-.25)}>−</button>
        <span className="detail-zoom-value" aria-label={ready ? "原图像素比例" : "相对适应窗口的缩放比例"}>
          {ready ? Math.round(displayedZoom * 100 / pixelZoom) + "%" : displayedZoom === 1 ? "适应" : displayedZoom.toFixed(2) + "×"}
        </span>
        <button aria-label="放大" disabled={displayedZoom >= Math.max(6, pixelZoom)} onClick={() => zoom(.25)}>＋</button></>}
      {controls}
    </div>
  </div>;
}
