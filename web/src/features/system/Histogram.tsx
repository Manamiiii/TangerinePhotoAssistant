import { useMemo } from "react";

export function luminance(data: Uint8ClampedArray) {
  const bins = Array<number>(128).fill(0);
  let black = 0, white = 0;
  for (let i = 0; i < data.length; i += 4) {
    const value = Math.round(.2126 * data[i] + .7152 * data[i + 1] + .0722 * data[i + 2]);
    bins[value >> 1]++;
    if (value <= 2) black++;
    if (value >= 253) white++;
  }
  const total = Math.max(1, data.length / 4);
  return { bins, black: (100 * black / total).toFixed(1), white: (100 * white / total).toFixed(1) };
}

function sample(image: HTMLImageElement) {
  try {
    const scale = Math.min(1, 768 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return luminance(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
  } catch { return null; }
}

export function Histogram({ image, label }: { image: HTMLImageElement | null; label: string }) {
  const stats = useMemo(() => image && sample(image), [image]);
  if (!stats) return null;
  const peak = Math.max(...stats.bins, 1);
  return <div className="raw-histogram">
    <svg viewBox="0 0 256 48" preserveAspectRatio="none" role="img" aria-label={label + " 亮度直方图"}>
      {stats.bins.map((n, i) => {
        const height = Math.sqrt(n / peak) * 47;
        return <rect key={i} x={i * 2} width={2} y={48 - height} height={height} fill={i < 2 || i > 125 ? "#ffac68" : "#b9b0a6"} />;
      })}
    </svg>
    <span>{label} · 亮度采样<br />近黑 {stats.black}%　近白 {stats.white}%</span>
  </div>;
}
