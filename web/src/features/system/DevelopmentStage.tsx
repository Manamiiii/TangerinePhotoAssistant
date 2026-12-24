import { useState } from "react";
import type { RawView } from "../details/RawDevelopmentPanel";
import { Histogram } from "./Histogram";

export function Stage({ image, view, paired = false, pairLabel = "双引擎对比" }: {
  image: string; view: RawView | null; paired?: boolean; pairLabel?: string;
}) {
  const [compare, setCompare] = useState(paired);
  const [originalSide, setOriginalSide] = useState<"first" | "second" | null>(null);
  const [zoom, setZoom] = useState(1);
  const [position, setPosition] = useState([50, 50]);
  const [failed, setFailed] = useState<string[]>([]);
  const [loaded, setLoaded] = useState<HTMLImageElement | null>(null);
  const original = { url: image, label: "图库 JPG" };
  const main = originalSide === "second" && view?.other ? view.other : view ?? original;
  const second = originalSide ? original : view?.other ?? original;
  const dual = compare && !!view;
  return <div className="dev-stage">
    <div className="dev-toolbar">
      <button disabled={!view || (!view.other && !image)} aria-pressed={dual} onClick={() => { setOriginalSide(null); setCompare(!dual); }}>
        {dual ? "单图" : view?.other ? pairLabel : "与 JPG 对比"}
      </button>
      {paired && view?.other && image && <>
        {originalSide && <button onClick={() => { setOriginalSide(null); setCompare(true); }}>两版并排</button>}
        {(["first", "second"] as const).map(side => <button key={side} aria-pressed={originalSide === side}
          onClick={() => { setOriginalSide(side); setCompare(true); }}>
          {side === "first" ? view.label : view.other!.label} 与 JPG
        </button>)}
      </>}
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
          {url === main.url && !failed.includes(url) && loaded?.getAttribute("src") !== url &&
            <span role="status">正在读取照片…</span>}
          <figcaption>{label}</figcaption>
        </figure>)}
    </div>
    <Histogram image={loaded?.getAttribute("src") === main.url ? loaded : null} label={main.label} />
  </div>;
}
