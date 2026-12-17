import { useEffect, useRef, useState } from "react";
import { exportDeveloped } from "../../api";
import { useUnsavedChanges } from "../../unsavedChanges";
import { localValues, noCrop, type Draft } from "../details/RawAdjustments";
import { names, saveRaw, type Engine, type Version } from "../details/RawDevelopmentPanel";
import { compare, measureDraft, type Suggestion } from "./lightMatch";
import type { LibraryCapture } from "../library/types";

export type Entry = { photo: LibraryCapture; draft?: Draft; version?: Version; issue?: string };
const limit = 20;
const editable = (item: Entry) => !item.version && !item.issue;
const pending = (item: Entry) => editable(item) && !!item.draft;

export function useRawBatch(onExport: () => void) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [active, setActive] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [packing, setPacking] = useState(false);
  const [bundle, setBundle] = useState("");
  const [message, setMessage] = useState("");
  const [matching, setMatching] = useState(false);
  const [proposals, setProposals] = useState<Suggestion[]>([]);
  const [copyCrop, setCopyCrop] = useState(false);
  const lock = useRef(false);
  const stop = useRef(false);
  const mounted = useRef(true);
  const busy = active !== null || packing || matching;
  const ready = entries.filter(pending);
  const finished = entries.flatMap(item => item.version ? [item.version.id] : []);
  const retained = useUnsavedChanges(entries.some(e => e.draft && !e.version), busy);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; stop.current = true; };
  }, []);
  useEffect(() => () => { if (bundle) URL.revokeObjectURL(bundle); }, [bundle]);

  function update(next: Entry[]) {
    setProposals([]); setEntries(next); setMessage(""); setBundle("");
  }
  function add(items: LibraryCapture[]) {
    const extra = items.filter(p => p.raw_key && !entries.some(e => e.photo.id === p.id));
    if (entries.length + extra.length > limit) {
      setMessage("每批最多 20 张，请单独勾选或先完成当前批次。"); return;
    }
    update([...entries, ...extra.map(photo => ({ photo }))]);
  }
  function remove(id?: number) {
    const affected = entries.filter(e => id === undefined || e.photo.id === id);
    if (affected.some(e => e.draft && !e.version) && !window.confirm("移除所选草稿？已保存的版本会保留。")) return;
    update(entries.filter(e => !affected.includes(e)));
  }
  function stage(current: number, draft: Draft, single: boolean) {
    const affected = entries.filter(e => editable(e) && (!single || e.photo.id === current));
    if (!affected.length) return false;
    if (!single && affected.some(pending) && !window.confirm("用当前参数替换所选照片的草稿？已保存版本不受影响。")) return false;
    update(entries.map(e => {
      if (!affected.includes(e)) return e;
      const { crop_top, crop_left, crop_right, crop_bottom } = e.draft?.parameters ?? noCrop;
      const parameters = single || e.photo.id === current ? draft.parameters : {
        ...draft.parameters,
        ...(copyCrop ? {} : { crop_top, crop_left, crop_right, crop_bottom }),
        ...localValues(e.draft?.parameters),
      };
      return { ...e, draft: { engine: draft.engine, parameters } };
    }));
    setMessage("已暂存 " + affected.length + " 张。点击批次中的照片可微调，尚未生成成片。");
    return affected.some(e => e.photo.id === current);
  }
  async function match(reference: number) {
    const ref = ready.find(e => e.photo.id === reference);
    if (lock.current || !ref?.draft || !ref.photo.raw_key || ready.length < 2) return;
    lock.current = true; stop.current = false;
    setProposals([]); setMatching(true); setStopping(false);
    const next: Suggestion[] = [];
    const ordered = [ref, ...ready.filter(e => e !== ref)];
    let source: Awaited<ReturnType<typeof measureDraft>> = null;
    try {
      for (const item of ordered) {
        if (stop.current || !mounted.current) break;
        if (!item.draft || !item.photo.raw_key) throw new Error("原片关联不可用");
        setActive(item.photo.id);
        setMessage("正在分析临时预览 " + (ordered.indexOf(item) + 1) + " / " + ordered.length);
        const tone = await measureDraft(item.photo.id, item.photo.raw_key, item.draft);
        if (item === ref) {
          if (!tone) throw new Error("参考图可用中间调不足，请另选一张");
          source = tone;
        } else if (source) {
          next.push(compare(item.photo.id, item.photo.stem, item.draft.parameters, source, tone));
        }
      }
      if (!mounted.current) return;
      if (stop.current) setMessage("已停止分析，草稿保持不变。");
      else {
        setProposals(next);
        setMessage("已对照 " + ref.photo.stem + "，请勾选要调整的草稿。尚未保存成片。");
      }
    } catch (reason) {
      if (mounted.current) setMessage("分析中止，草稿保持不变。" + (reason as Error).message);
    } finally {
      lock.current = false;
      if (mounted.current) { setActive(null); setMatching(false); setStopping(false); }
    }
  }
  function apply(selected: number[], sync: (entry: Entry) => void) {
    if (lock.current) return;
    const changed: Entry[] = [];
    const next = entries.map(item => {
      const suggestion = proposals.find(p => p.id === item.photo.id && selected.includes(p.id));
      if (!pending(item) || !item.draft || !suggestion?.after || item.draft.parameters !== suggestion.before) return item;
      const updated = { ...item, draft: { ...item.draft, parameters: { ...item.draft.parameters, ...suggestion.after } } };
      changed.push(updated);
      return updated;
    });
    update(next);
    changed.forEach(sync);
    setMessage("已更新 " + changed.length + " 张草稿，可逐张微调。尚未生成成片。");
  }
  async function run(refresh: () => void) {
    if (lock.current || proposals.length || !ready.length || !window.confirm(
      "将按各张草稿逐张显影并在工作区新增 " + ready.length + " 个 JPEG 版本及参数。未套用的照片会跳过。继续？"
    )) return;
    lock.current = true; stop.current = false; setStopping(false); setMessage(""); setBundle(""); setProposals([]);
    let count = 0;
    try {
      for (const { photo, draft } of ready) {
        if (stop.current || !mounted.current || !draft) break;
        setActive(photo.id);
        try {
          const key = crypto.randomUUID().replaceAll("-", "");
          const version = await saveRaw(photo.id, key, draft, photo.raw_key);
          if (version.id !== key || version.capture_id !== photo.id || version.recipe.engine !== draft.engine)
            throw new Error("返回的版本与请求不符");
          setEntries(old => old.map(e => e.photo.id === photo.id ? { ...e, version } : e));
          count++;
        } catch (reason) {
          const issue = (reason as Error).message;
          setEntries(old => old.map(e => e.photo.id === photo.id ? { ...e, issue } : e));
          setMessage(photo.stem + " 未确认完成，已暂停。请先核对作品历史，继续时会跳过这张。");
          return;
        }
      }
      setMessage((count === ready.length ? "本轮完成" : "已停止") + "，新增 " + count + " 个版本。");
    } finally {
      lock.current = false;
      if (mounted.current) {
        setActive(null); setStopping(false);
        if (count) refresh();
      }
    }
  }
  async function pack() {
    if (lock.current) return;
    lock.current = true; setPacking(true); setMessage(""); setBundle("");
    try {
      const zip = await exportDeveloped(finished);
      if (mounted.current) {
        onExport();
        setBundle(URL.createObjectURL(zip));
      }
    } catch (error) { setMessage((error as Error).message); }
    finally { lock.current = false; setPacking(false); }
  }
  return { entries, retained, active, busy, stopping, packing, copyCrop, setCopyCrop, message, bundle,
    targets: entries.filter(editable), ready, finished, add, remove, stage, run, pack,
    matching, proposals, match, apply, discard() { setProposals([]); setMessage(""); },
    stop() { stop.current = true; setStopping(true); } };
}

export function RawBatch({ batch: b, open, available, disabled, editing, refresh, sync }: {
  batch: ReturnType<typeof useRawBatch>; open: (item: Entry) => void; available: Engine[];
  disabled: boolean; editing: boolean; refresh: () => void; sync: (entry: Entry) => void;
}) {
  const [reference, setReference] = useState(0);
  const [selected, setSelected] = useState<number[]>([]);
  const eligible = b.proposals.filter(p => p.after).map(p => p.id);
  const ref = b.ready.find(e => e.photo.id === reference) ?? b.ready[0];
  if (!b.entries.length && !b.message) return null;
  const missing = b.ready.some(e => e.draft && !available.includes(e.draft.engine));
  return <section className="raw-batch" aria-label="批量显影">
    <div className="dev-toolbar">
      <strong>本批 {b.entries.length} / 20</strong>
      <span>待生成 {b.ready.length} · 已保存 {b.finished.length}</span>
      <label><input type="checkbox" disabled={disabled} checked={b.copyCrop}
        onChange={e => b.setCopyCrop(e.target.checked)} /> 套用时同步裁剪</label>
      {b.active !== null ? <button disabled={b.stopping} onClick={b.stop}>{b.stopping ? "正在收尾…" : "本张完成后停止"}</button>
        : <button disabled={disabled || !b.ready.length || missing || editing || !!b.proposals.length} onClick={() => void b.run(refresh)}>批量生成并保存 · {b.ready.length}</button>}
      {!!b.finished.length && <button disabled={disabled} onClick={() => void b.pack()}>{b.packing ? "打包中…" : "打包本批成片"}</button>}
      {b.bundle && <a href={b.bundle} download="developed-batch.zip">下载本批 ZIP</a>}
      <button disabled={disabled} onClick={() => b.remove()}>清空批次</button>
    </div>
    {b.ready.length > 1 && <details className="batch-light">
      <summary>同场光色匹配 · 可选</summary>
      <small>请只选光线和构图接近的草稿。按各自的显影工具生成临时预览，估算曝光、色温和色调。每轮曝光最多调整 0.6 EV，色温和色调各最多调整 15。</small>
      <div className="dev-toolbar">
        <label>参考图<select disabled={disabled || !!b.proposals.length} value={ref.photo.id}
          onChange={e => setReference(Number(e.target.value))}>
          {b.ready.map(e => <option key={e.photo.id} value={e.photo.id}>{e.photo.stem} · #{e.photo.id}</option>)}
        </select></label>
        <button disabled={disabled || editing || missing || !!b.proposals.length} onClick={() => {
          setSelected([]); void b.match(ref.photo.id);
        }}>{b.matching ? "分析中…" : "分析临时预览"}</button>
      </div>
      {!!b.proposals.length && <>
        <div className="match-list">{b.proposals.map(({id, name, before, after, reason}) =>
          <label key={id}><input type="checkbox" checked={selected.includes(id)} disabled={disabled || !after}
            onChange={e => setSelected(e.target.checked ? [...selected, id] : selected.filter(n => n !== id))} />
            {name} · #{id}　{after ? "曝光 " + before.exposure + " → " + after.exposure + " EV　色温 " +
              before.warmth + " → " + after.warmth + "　色调 " + before.tint + " → " + after.tint : reason}
          </label>)}</div>
        <div className="dev-toolbar">
          {eligible.length > 1 && <button disabled={disabled} onClick={() =>
            setSelected(selected.length === eligible.length ? [] : eligible)}>
            {selected.length === eligible.length ? "取消全选建议" : "全选可用建议"}
          </button>}
          <button disabled={disabled || editing || !selected.length} onClick={() => b.apply(selected, sync)}>更新勾选草稿 · {selected.length}</button>
          <button disabled={disabled} onClick={b.discard}>放弃建议</button>
        </div>
      </>}
    </details>}
    <div className="raw-queue">{b.entries.map(item => <div key={item.photo.id}>
      <button disabled={disabled || (!!item.draft && !available.includes(item.draft.engine))}
        onClick={() => open(item)}>{item.photo.stem} · {item.draft ? names[item.draft.engine] + " " : ""}
        {item.version ? "已保存" : item.issue ? "待核对" : item.photo.id === b.active ? (b.matching ? "分析中…" : "生成中…") : item.draft ? "微调" : "待套用"}</button>
      <button disabled={disabled} aria-label={"移除 " + item.photo.stem} onClick={() => b.remove(item.photo.id)}>×</button>
    </div>)}</div>
    {b.entries.filter(e => e.issue).map(e => <p role="alert" key={e.photo.id}>{e.photo.stem} · {e.issue}，请在作品历史核对后再决定是否重新加入。</p>)}
    <p role="status">{b.message || "选择工具并套用参数，跨页保留本批草稿。离开工作台会清除未生成的草稿。"}</p>
    {editing && <p>当前参数已改动，请先套用、更新本张草稿或还原参数。</p>}
    {missing && <p role="alert">草稿所用的程序不可用，请检查配置。</p>}
  </section>;
}
