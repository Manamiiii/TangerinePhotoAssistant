import { developRaw } from "../../api";
import type { Draft } from "../details/RawAdjustments";

type Tone = { luma: number; warm: number; tint: number; spread: number };
type Values = Pick<Draft["parameters"], "exposure" | "warmth" | "tint">;
export type Suggestion = { id: number; name: string; before: Values; after?: Values; reason?: string };

const clamp = (v: number, limit: number) => Math.max(-limit, Math.min(v, limit));
const quantile = (sorted: number[], q: number) => sorted[Math.floor((sorted.length - 1) * q)];

// Robust statistics over usable midtones. Avoid learning a colour correction
// from clipped highlights, black borders or dense coloured smoke.
export function measure(pixels: Uint8ClampedArray): Tone | null {
  const light: number[] = [], warm: number[] = [], tint: number[] = [];
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i], g = pixels[i+1], b = pixels[i+2];
    const y = .2126 * r + .7152 * g + .0722 * b;
    if (pixels[i+3] < 250 || y < 25 || y > 232 || Math.max(r,g,b) > 250 || Math.min(r,g,b) < 10) continue;
    if (Math.max(r,g,b) - Math.min(r,g,b) > 115) continue;
    light.push(y);
    const weight = Math.max(28, y * (1 - y / 255));
    warm.push((r - b) / (.96 * weight));
    tint.push(((r + b) / 2 - g) / (.5 * weight));
  }
  if (!light.length || light.length < pixels.length / 4 * .3) return null;
  for (const sample of [light, warm, tint]) sample.sort((a,b) => a - b);
  return { luma: quantile(light, .5), warm: quantile(warm, .5), tint: quantile(tint, .5),
    spread: quantile(light, .85) - quantile(light, .15) };
}

export async function measureDraft(id: number, key: string, draft: Draft) {
  const image = await developRaw(id, { ...draft.parameters, engine: draft.engine, output: "preview" }, key);
  const bitmap = await createImageBitmap(image);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法采样预览");
    ctx.drawImage(bitmap, 0, 0, 96, 96);
    return measure(ctx.getImageData(0, 0, 96, 96).data);
  } finally { bitmap.close(); }
}

export function compare(id: number, name: string, before: Values, ref: Tone, target: Tone | null): Suggestion {
  const base = { id, name, before };
  if (!target) return { ...base, reason: "可用中间调不足" };
  const ev = 2.4 * Math.log2((ref.luma + 14.025) / (target.luma + 14.025));
  const warm = ref.warm - target.warm, tint = ref.tint - target.tint;
  if (Math.abs(ev) > 1.5 || Math.abs(warm) > .65 || Math.abs(tint) > .65 ||
      Math.abs(ref.spread - target.spread) > 75) return { ...base, reason: "光线或构图差异较大，请单独调整" };
  const after = {
    exposure: clamp(Number((before.exposure + Math.round(clamp(ev * .7, .6) * 10) / 10).toFixed(6)), 3),
    warmth: clamp(before.warmth + Math.round(clamp(warm * 55, 15)), 100),
    tint: clamp(before.tint + Math.round(clamp(tint * 55, 15)), 100),
  };
  if (after.exposure === before.exposure && after.warmth === before.warmth && after.tint === before.tint)
    return { ...base, reason: "无需调整或已达参数上限" };
  return { ...base, after };
}
