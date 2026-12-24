import { useEffect, useRef, useState } from "react";
import { getJson } from "../../api";

type Camera = { model: string; count: number; seconds: number };

export function AlbumClocks({ albumId, refresh, disabled }: {
  albumId: number; refresh: () => void; disabled: boolean;
}) {
  const endpoint = `/api/albums/${albumId}/clocks`;
  const [rows, setRows] = useState<Camera[] | null>(null);
  const [values, setValues] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const opened = useRef(false);
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const changes = (rows ?? []).flatMap((r,i) => Number(values[i]) === r.seconds ? [] :
    [{model:r.model, previous:r.seconds, seconds:Number(values[i])}]);
  const invalid = values.some(v=>!v.trim() || !Number.isInteger(Number(v)) || Math.abs(Number(v))>86400);
  async function request(save: boolean) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setNotice("");
    try {
      const result = await getJson<Camera[]>(endpoint, save ? {
        method: "PUT", headers: {"Content-Type":"application/json"}, body: JSON.stringify({changes})
      } : {});
      if (!mounted.current) return;
      setRows(result); setValues(result.map(r=>String(r.seconds)));
      if (save) {
        setNotice("已保存。图库按校正时间排序，已有分组请在相似选片中更新。");
        refresh();
      }
    } catch (e) {
      setNotice((save ? "保存结果未确认，请重新读取后核对。" : "") + String(e));
    } finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  return <details className="panel album-clocks" onToggle={e => {
    if (e.currentTarget.open && !opened.current) {
      opened.current = true;
      void request(false);
    }
  }}>
    <summary>相机校时 · 仅此相册</summary>
    <p>按相机型号填写秒数，慢了填正，快了填负。慢 8 分 25 秒填 505，填 0 恢复。仅用于时间排序和下次更新连拍分组，原始时间、拍摄日和文件保持不变。</p>
    {rows?.length === 0 && <p>当前相册没有可用的相机型号。</p>}
    {rows?.map((r,i)=><div className="import-actions" key={r.model}>
      <label>{r.model}（{r.count} 组）<input type="number" disabled={busy} min={-86400} max={86400} step={1}
        value={values[i]} onChange={e=>setValues(values.map((v,j)=>j===i?e.target.value:v))} /> 秒</label>
      <button className="toolbar-button" disabled={busy} onClick={()=>setValues(values.map((v,j)=>j===i?"0":v))}>归零</button>
    </div>)}
    {invalid && <p role="alert">请输入 -86400 到 86400 之间的整数。</p>}
    <div className="import-actions">
      <button className="toolbar-button primary" disabled={busy||disabled||!changes.length||invalid} onClick={()=>void request(true)}>保存校时</button>
      <button className="toolbar-button" disabled={busy} onClick={()=>void request(false)}>重新读取</button>
      <span role="status">{busy?"处理中…":notice}</span>
    </div>
  </details>;
}
