import { useState } from "react";
import type { Engine } from "./RawDevelopmentPanel";

const basic = [
  ["exposure", "曝光", -3, 3, .1], ["contrast", "对比度", -50, 50, 1],
  ["highlights", "高光", -80, 80, 1], ["shadows", "阴影", -80, 80, 1],
  ["saturation", "饱和度", -50, 50, 1], ["sharpness", "锐化", 0, 100, 1],
] as const;
const extra = [
  ["warmth", "色温 · 冷 / 暖", -100, 100, 1], ["tint", "色调 · 绿 / 洋红", -100, 100, 1],
  ["denoise", "降噪", 0, 100, 1],
  ["recovery", "高光保护", 0, 100, 1],
] as const;
const crop = [
  ["crop_left", "左", 0, 45, 1], ["crop_right", "右", 0, 45, 1],
  ["crop_top", "上", 0, 45, 1], ["crop_bottom", "下", 0, 45, 1],
] as const;
const flight = [
  ["sky", "蓝天去灰", 0, 100, 1], ["shadow_lift", "逆光提亮", 0, 100, 1],
  ["texture", "机身细节", 0, 100, 1],
] as const;
const noFlight = { sky: 0, shadow_lift: 0, texture: 0 };
const local = [
  ["veil", "去暖雾强度", 0, 50, 1], ["veil_x", "中心距左", 0, 100, 1],
  ["veil_y", "中心距上", 0, 100, 1], ["veil_radius", "范围半径", 5, 100, 1],
  ["veil_aspect", "区域高宽比", 20, 200, 1],
] as const;
const scenes = [
  { name: "蓝天 · 保留机身高光", contrast: 5, highlights: -30, shadows: 12, saturation: 4, sharpness: 20 },
  { name: "阴天 · 增加层次", contrast: 14, highlights: -15, shadows: 10, saturation: 8, sharpness: 25 },
  { name: "逆光 · 提亮暗部", contrast: 3, highlights: -40, shadows: 40, saturation: 3, sharpness: 15 },
  { name: "机身 · 强调细节", contrast: 8, highlights: -20, shadows: 16, saturation: 0, sharpness: 40 },
  { name: "彩烟 · 保留层次", contrast: 6, highlights: -35, shadows: 8, saturation: 12, sharpness: 10 },
];
const controls = [...basic, ...extra, ...crop];
const all = [...controls, ...flight, ...local];
const noVeil = { veil: 0, veil_x: 50, veil_y: 50, veil_radius: 35, veil_aspect: 100 };
export function localValues({ veil, veil_x, veil_y, veil_radius, veil_aspect } = noVeil) {
  return { veil, veil_x, veil_y, veil_radius, veil_aspect };
}
export const noCrop = { crop_left: 0, crop_right: 0, crop_top: 0, crop_bottom: 0 };
const standard = { exposure: .5, contrast: 0, highlights: 0, shadows: 0, saturation: 0, sharpness: 0,
  warmth: 0, tint: 0, denoise: 0, recovery: 0, ...noCrop, ...noFlight, ...noVeil };
export const initial = { darktable: standard, alcedo: { ...standard, exposure: 1.5, saturation: 15 } };
export type Parameters = typeof standard;
export type Draft = { engine: Engine; parameters: Parameters };
export function same(a: Parameters, b: Parameters) {
  return all.every(([key]) => a[key] === b[key]);
}

type Preset = { name: string; values: Parameters };
function readPresets(storage: string): Preset[] {
  const list = JSON.parse(window.localStorage.getItem(storage) ?? "[]");
  if (!Array.isArray(list) || !list.every(p => typeof p?.name === "string" && p.name.trim()
    && flight.every(([key]) => !Object.hasOwn(p.values ?? {}, key) ||
      (Number.isInteger(p.values[key]) && p.values[key] >= 0 && p.values[key] <= 100))
    && controls.every(([key, , min, max, step]) => {
      const value = p.values?.[key];
      return Number.isFinite(value) && value >= min && value <= max && (step !== 1 || Number.isInteger(value));
    }))) throw new Error("预设数据损坏");
  return list.map(p => ({ name: p.name, values: { ...Object.fromEntries(
    controls.map(([key]) => [key, p.values[key]])), ...noFlight,
    ...Object.fromEntries(flight.map(([key]) => [key, p.values[key] ?? 0])), ...noVeil } as Parameters }));
}

export function Presets({ engine, value, change }: {
  engine: Engine; value: Parameters; change: (value: Parameters) => void;
}) {
  const storage = "tangerine-raw-presets-v1-" + engine;
  const [list, setList] = useState(() => {
    try { return readPresets(storage); } catch { return null; }
  });
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  if (!list) return <small role="alert">本机预设读取失败，未覆盖原有数据。</small>;
  const selected = list.find(p => p.name === name.trim());
  function save(remove: boolean) {
    const label = name.trim();
    if (!label || !list) return;
    if (selected && !window.confirm((remove ? "删除" : "覆盖") + "预设「" + label + "」？")) return;
    try {
      const current = readPresets(storage);
      if (current.length !== list.length || current.some((preset, index) =>
        preset.name !== list[index].name || !same(preset.values, list[index].values))) {
        setList(current); setMessage("预设已从其他窗口更新，请重新确认。"); return;
      }
      const next = list.filter(p => p.name !== label);
      if (!remove) next.push({ name: label, values: { ...value, ...noCrop, ...noVeil } });
      window.localStorage.setItem(storage, JSON.stringify(next));
      setList(next); setName(remove ? "" : label); setMessage(remove ? "已删除预设" : "已保存，不含裁剪和局部去暖雾");
    } catch { setMessage("无法保存预设，请检查本机存储空间。"); }
  }
  return <div className="raw-presets">
    <select aria-label="本机修图预设" value="" onChange={e => {
      const preset = list.find(p => p.name === e.target.value);
      if (!preset) return;
      const { crop_left, crop_right, crop_top, crop_bottom } = value;
      change({ ...preset.values, ...localValues(value), crop_left, crop_right, crop_top, crop_bottom });
      setName(preset.name); setMessage("已套用，保留本张裁剪和局部去暖雾");
    }}>
      <option value="" disabled>套用本机预设 · {list.length}</option>
      {list.map(p => <option value={p.name} key={p.name}>{p.name}</option>)}
    </select>
    <input aria-label="预设名称" placeholder="预设名称（不含裁剪）" maxLength={40} value={name}
      onChange={e => { setName(e.target.value); setMessage(""); }} />
    <button disabled={!name.trim()} onClick={() => save(false)}>{selected ? "更新预设" : "保存预设"}</button>
    {selected && <button onClick={() => save(true)}>删除预设</button>}
    {message && <small role="status">{message}</small>}
  </div>;
}

export function Adjustments({ value, change }: { value: Parameters; change: (value: Parameters) => void }) {
  function sliders(group: readonly (typeof all[number])[]) {
    return <div className="edit-parameter-grid">{group.map(([key, label, min, max, step]) =>
      <label key={key}><span>{label}<b>{value[key]}{key === "exposure" ? " EV" : (key.startsWith("crop_") || key.startsWith("veil")) ? "%" : ""}</b></span>
        <input type="range" aria-label={"RAW " + label} min={min} max={max} step={step}
          value={value[key]} onChange={event => change({ ...value, [key]: Number(event.target.value) })} />
      </label>)}</div>;
  }
  return <>
    <div className="raw-presets">
      <select aria-label="航展试调" value="" onChange={event => {
        const scene = scenes.find(s => s.name === event.target.value);
        if (!scene) return;
        const { contrast, highlights, shadows, saturation, sharpness } = scene;
        change({ ...value, contrast, highlights, shadows, saturation, sharpness });
      }}>
        <option value="" disabled>航展试调 · 保留曝光与白平衡</option>
        {scenes.map(s => <option key={s.name}>{s.name}</option>)}
      </select>
    </div>
    {sliders(basic)}
    <div className="edit-recipe-actions">
      <button onClick={() => change({ ...value, highlights: Math.min(-45, value.highlights) })}>压低高光</button>
      <button onClick={() => change({ ...value, warmth: 0, tint: 0 })}>还原白平衡</button>
    </div>
    <details className="edit-advanced-controls">
      <summary>高光保护、白平衡与降噪{value.warmth || value.tint || value.denoise || value.recovery ? " · 已调整" : ""}</summary>
      {sliders(extra)}
      <small>白平衡为相对调整，降噪不使用 AI。高光保护先降低显影曝光再提回中间调，最多 1 EV，最低曝光 −3 EV。</small>
    </details>
    <details className="edit-advanced-controls">
      <summary>天空与机身{value.sky || value.shadow_lift || value.texture ? " · 已调整" : ""}</summary>
      {sliders(flight)}
      <small>蓝天去灰按偏蓝程度加深颜色，也可能影响蓝色涂装。逆光提亮主要影响暗部。机身细节增强边缘，建议放大查看。</small>
      <button onClick={() => change({ ...value, ...noFlight })}>还原天空与机身</button>
    </details>
    <details className="edit-advanced-controls">
      <summary>局部去暖雾{value.veil ? " · 已调整" : ""}</summary>
      <small>适合前景遮挡造成的淡肉色偏色。按裁剪后的画面定位，水平半径按长边计算。降低高宽比可处理横向遮挡。建议从 5% 开始预览，无法恢复被完全挡住的细节。仅用于本张，不跟随预设或批量套用。</small>
      {sliders(local)}
      <button onClick={() => change({ ...value, ...noVeil })}>取消局部去暖雾</button>
    </details>
    <details className="edit-advanced-controls">
      <summary>裁剪 · 按边缘百分比{!same(value, { ...value, ...noCrop }) ? " · 已调整" : ""}</summary>
      {sliders(crop)}
      <div className="edit-recipe-actions"><button onClick={() => change({ ...value, ...noCrop })}>取消裁剪</button>
        <small>生成预览后查看构图</small></div>
    </details>
  </>;
}
