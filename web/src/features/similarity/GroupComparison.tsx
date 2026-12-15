import { useEffect, useRef, useState } from "react";
import { ModalShell } from "../../components/ModalShell";
import { ignorePhotoShortcut } from "../../components/dialogFocus";
import { formatExposure } from "../../formatters";
import type { ReviewPayload } from "../analysis/types";
import { PhotoComparison, type ComparePhoto } from "../details/PhotoComparison";
import type { GroupCapture, SimilarityGroupDetail } from "./types";

export function bySharpness(left: GroupCapture, right: GroupCapture) {
  return (right.sharpness_score ?? -1) - (left.sharpness_score ?? -1)
    || left.sequence_index - right.sequence_index;
}

export function cameraLabel(item: GroupCapture) {
  return [item.camera_model, item.captured_at?.slice(11, 19)].filter(Boolean).join(" · ");
}

function asPhoto(item: GroupCapture): ComparePhoto {
  const score = item.sharpness_score == null ? "未检测" : item.sharpness_score.toFixed(1);
  const status = item.user_pick ? "已保留" : item.user_reject ? "已排除" : item.auto_pick ? "技术推荐" : "";
  return { id: item.capture_id, stem: item.stem,
    info: [cameraLabel(item), "全图清晰度 " + score, formatExposure(item.exposure_time), "ISO " + (item.iso ?? "—"),
      item.user_rating ? item.user_rating + "★" : "", status].filter(Boolean).join(" · ") };
}

/** Key this entry by group ID so candidates cannot leak into another group. */
export function GroupComparison({ group, saveReview }: {
  group: SimilarityGroupDetail; saveReview?: (captureId: number, review: ReviewPayload) => void;
}) {
  const [open, setOpen] = useState(false);
  const [sharp, setSharp] = useState(false);
  const [leftId, setLeftId] = useState(group.items[0]?.capture_id);
  const [rightId, setRightId] = useState(group.items[1]?.capture_id);
  const controls = useRef<HTMLDivElement>(null);
  const items = [...group.items].sort(sharp ? bySharpness : (a, b) => a.sequence_index - b.sequence_index);
  const left = items.find(item => item.capture_id === leftId) ?? items[0];
  const candidates = items.filter(item => item.capture_id !== left?.capture_id);
  const right = candidates.find(item => item.capture_id === rightId) ?? candidates[0];
  const index = candidates.indexOf(right);
  const step = (delta: number) => {
    const target = candidates[index + delta];
    if (target) setRightId(target.capture_id);
  };
  useEffect(() => {
    if (!open || !right) return;
    function keys(event: KeyboardEvent) {
      const modal = controls.current?.closest('[aria-modal="true"]');
      if (!modal || Array.from(document.querySelectorAll('[aria-modal="true"]')).at(-1) !== modal
        || ignorePhotoShortcut(event, event.target instanceof HTMLElement ? event.target : null)) return;
      if (event.key.toLowerCase() === "j" || event.key.toLowerCase() === "k") {
        event.preventDefault();
        step(event.key.toLowerCase() === "j" ? -1 : 1);
      }
    }
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  });
  function pick(item: GroupCapture) {
    if (item.user_pick || item.user_reject) return;
    saveReview?.(item.capture_id, { user_rating: item.user_rating, user_pick: true,
      user_reject: false, user_note: item.user_note, selection_reasons: item.selection_reasons });
  }
  return <>
    <button className="toolbar-button" disabled={!left || !right} onClick={() => setOpen(true)}>双图对比</button>
    {open && left && right && <ModalShell title={group.event_name + " · 组内双图对比"} expanded close={() => setOpen(false)}>
      <div ref={controls} className="group-comparison-choices">
        {([["A", left, right, setLeftId], ["B", right, left, setRightId]] as const).map(([label, current, other, update]) =>
          <div className="burst-side" key={label}>
            <label>{label === "A" ? "A 基准" : "B 候选"}
              <select aria-label={label + " 对比照片"} value={current.capture_id} onChange={event => update(Number(event.target.value))}>
                {items.map(item => <option key={item.capture_id} value={item.capture_id} disabled={item === other}>
                  {item.stem}{cameraLabel(item) && " · " + cameraLabel(item)}
                  {item.sharpness_score != null ? " · 清晰度 " + item.sharpness_score.toFixed(1) : ""}
                  {item.user_pick ? " · 已保留" : item.user_reject ? " · 已排除" : item.auto_pick ? " · 技术推荐" : ""}
                </option>)}
              </select>
            </label>
            {saveReview && <button disabled={!!current.user_pick || !!current.user_reject}
              onClick={() => pick(current)}>{current.user_pick ? "已保留" : current.user_reject ? "已排除" : "保留 " + label}</button>}
          </div>)}
        <div className="burst-step">
          <button disabled={index <= 0} onClick={() => step(-1)}>上一张 J</button>
          <span aria-live="polite">B {index + 1} / {candidates.length}</span>
          <button disabled={index + 1 >= candidates.length} onClick={() => step(1)}>下一张 K</button>
          <button onClick={() => { setLeftId(right.capture_id); setRightId(left.capture_id); }}>交换 A/B</button>
          <select aria-label="候选顺序" value={sharp ? "sharp" : "time"} onChange={e => setSharp(e.target.value === "sharp")}>
            <option value="time">拍摄顺序</option><option value="sharp">清晰度优先</option>
          </select>
        </div>
      </div>
      <PhotoComparison photos={[asPhoto(left), asPhoto(right)]} backLabel="返回相似组" back={() => setOpen(false)} />
    </ModalShell>}
  </>;
}
