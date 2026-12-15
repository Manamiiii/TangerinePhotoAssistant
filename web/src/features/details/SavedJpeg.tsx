import { useEffect, useRef, useState } from "react";
import { exportDeveloped } from "../../api";
import { useUnsavedChanges } from "../../unsavedChanges";

export function SavedJpeg({ id, filename, onExport, disabled }: {
  id: string; filename: string; onExport: () => void; disabled: boolean;
}) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const alive = useRef(true);
  useUnsavedChanges(false, busy);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

  async function prepare() {
    if (lock.current || disabled) return;
    lock.current = true;
    setBusy(true); setError("");
    try {
      const blob = await exportDeveloped([id], "jpeg");
      if (alive.current) {
        setUrl(URL.createObjectURL(blob));
        onExport();
      }
    } catch (reason) {
      if (alive.current) setError((reason as Error).message + "，请核对导出记录。");
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }

  return <>
    {url ? <a href={url} download={filename}>下载 JPEG</a> :
      <button disabled={busy || disabled} onClick={() => void prepare()}>{busy ? "准备中…" : "准备 JPEG"}</button>}
    {error && <small role="alert">{error}</small>}
  </>;
}
