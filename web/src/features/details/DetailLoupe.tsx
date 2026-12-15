import { useEffect, useState } from "react";
import type { ComparePhoto } from "./PhotoComparison";
import "./detailLoupe.css";

type Point = { x: number; y: number };
const center = { x: 5000, y: 5000 };
const clamp = (n: number) => Math.max(0, Math.min(10000, Math.round(n)));
type Patch = { key: string; url: string; strength: string; width: number; height: number };

function usePatch(id: number, point: Point) {
  const [result, setResult] = useState<Patch | null>(null);
  const [failed, setFailed] = useState("");
  const [attempt, setAttempt] = useState(0);
  const endpoint = "/api/comparison/" + id + "/detail?x=" + point.x + "&y=" + point.y;
  const key = endpoint + "#" + attempt;
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = "";
    let deadline: number | undefined;
    setFailed(""); setResult(null);
    // Coalesce rapid stepping and pointer/keyboard adjustments before decoding a full JPG.
    const timer = window.setTimeout(async () => {
      deadline = window.setTimeout(() => { controller.abort(); setFailed(key); }, 20000);
      try {
        const response = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
        if (!response.ok || response.headers.get("Content-Type") !== "image/png") throw new Error();
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        const width = Number(response.headers.get("X-Photo-Width"));
        const height = Number(response.headers.get("X-Photo-Height"));
        const strength = response.headers.get("X-Edge-Strength") || "unknown";
        if (!(width > 0 && height > 0)) throw new Error();
        objectUrl = URL.createObjectURL(blob);
        setResult({ key, url: objectUrl, strength, width, height });
      } catch {
        if (!controller.signal.aborted) setFailed(key);
      } finally { window.clearTimeout(deadline); }
    }, 160);
    return () => {
      window.clearTimeout(timer); window.clearTimeout(deadline); controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [key, endpoint]);
  return {
    patch: result?.key === key ? result : null, failed: failed === key, fail: () => setFailed(key),
    retry: () => setAttempt(n => n + 1),
  };
}

function LoupePane({ photo, side, point, magnification, change }: {
  photo: ComparePhoto; side: string; point: Point; magnification: number; change: (p: Point) => void;
}) {
  const { patch, failed, retry, fail } = usePatch(photo.id, point);
  const [missing, setMissing] = useState<number | null>(null);
  const stem = photo.stem ?? "照片 " + photo.id;
  return <section className="loupe-pane">
    <div className="loupe-overview">
      {missing !== photo.id ? <button className="loupe-map" aria-label={side + " 选择局部"} onClick={event => {
        if (event.detail === 0) { change(center); return; }
        const rect = event.currentTarget.getBoundingClientRect();
        if (rect.width && rect.height) change({
          x: clamp((event.clientX - rect.left) / rect.width * 10000),
          y: clamp((event.clientY - rect.top) / rect.height * 10000),
        });
      }}>
        <img key={photo.id} alt={stem + " 定位图"} draggable={false} src={"/api/thumbnails/" + photo.id + "?size=640"}
          onError={() => setMissing(photo.id)} />
        <i style={{ left: point.x / 100 + "%", top: point.y / 100 + "%" }} />
      </button> : <small>定位图不可用</small>}
      <div className="loupe-stats">
        <strong>{side} · {stem}</strong>
        <small>{photo.info ?? photo.album_name}</small>
        {patch && !failed && <>
          <span>{patch.strength === "unknown" ? "局部纹理不足" : "局部边缘强度 " + patch.strength}</span>
          <small>{patch.width} × {patch.height} px</small>
        </>}
      </div>
    </div>
    <div tabIndex={0} className="loupe-tile" aria-label={side + " 原尺寸局部，方向键移动取样点"}
      onKeyDown={e => {
        if (e.ctrlKey || e.altKey || e.metaKey || e.target !== e.currentTarget) return;
        const moves: Record<string, [number, number]> = {
          ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
        };
        const delta = moves[e.key];
        if (!delta) return;
        e.preventDefault();
        const step = e.shiftKey ? 500 : 50;
        change({ x: clamp(point.x + delta[0] * step), y: clamp(point.y + delta[1] * step) });
      }}
      onClick={e => {
        if (!patch || failed || !e.detail) return;
        const rect = e.currentTarget.getBoundingClientRect();
        change({
          x: clamp(point.x + 10000 * (e.clientX - rect.left - rect.width / 2) / (patch.width * magnification)),
          y: clamp(point.y + 10000 * (e.clientY - rect.top - rect.height / 2) / (patch.height * magnification)),
        });
      }}>
      {failed ? <div role="alert">JPG 局部不可用，请检查原片或索引。<button onClick={retry}>重试局部</button></div>
        : patch ? <img src={patch.url} alt={stem + " 原尺寸局部"} draggable={false} onError={fail}
          style={{ width: 512 * magnification, height: 512 * magnification }} />
        : <span role="status">正在读取 JPG 局部…</span>}
    </div>
  </section>;
}

export function DetailLoupe({ photos }: { photos: [ComparePhoto, ComparePhoto] }) {
  const [linked, setLinked] = useState(true);
  const [magnification, setMagnification] = useState(1);
  const [common, setCommon] = useState(center);
  const [offsets, setOffsets] = useState<Record<number, Point>>({});
  const position = (id: number) => linked ? common : offsets[id] ?? common;
  return <div className="detail-loupe">
    <div className="comparison-toolbar">
      <label><input type="checkbox" checked={linked} onChange={() => {
        setCommon(position(photos[0].id)); setOffsets({}); setLinked(!linked);
      }} /> 同步位置</label>
      {[1, 2].map(n => <button key={n} aria-pressed={magnification === n}
        onClick={() => setMagnification(n)}>{n * 100}%</button>)}
      <button onClick={() => { setCommon(center); setOffsets({}); }}>回到中心</button>
      <small>点定位图或局部选位置，方向键微调。取消同步可分别定位，恢复同步以 A 为准。</small>
    </div>
    <div className="loupe-pair">
      {photos.map((photo, index) => <LoupePane key={photo.id} photo={photo} side={index ? "B" : "A"}
        point={position(photo.id)} magnification={magnification} change={point => {
          if (linked) setCommon(point);
          else setOffsets(old => ({ ...old, [photo.id]: point }));
        }} />)}
    </div>
    <small>100% 按 JPG 原始像素显示。局部边缘强度取中心最多 160 × 160 像素，适合比较同一部位，噪点和背景纹理也会影响数值。</small>
  </div>;
}
