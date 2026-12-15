import { useState } from "react";
import type { RawView } from "../details/RawDevelopmentPanel";
import { Histogram } from "./Histogram";

export function Stage({ image, view, paired = false, pairLabel = "双引擎对比" }: {
  image: string; view: RawView | null; paired?: boolean; pairLabel?: string;
}) {
  const [compare, setCompare] = useState(paired);
  const [zoom, setZoom] = useState(1);
  const [position, setPosition] = useState([50, 50]);
  const [failed, setFailed] = useState<string[]>([]);
  const [loaded, setLoaded] = useState<HTMLImageElement | null>(null);
  const main = view ?? { url: image, label: "图库 JPG" };
  const second = view?.other ?? { url: image, label: "图库 JPG" };
  const dual = compare && !!view;
  return <div className="dev-stage">
    <div className="dev-toolbar">
      <button disabled={!view || (!view.other && !image)} aria-pressed={dual} onClick={() => setCompare(!dual)}>
        {dual ? "单图" : view?.other ? pairLabel : "与 JPG 对比"}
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
