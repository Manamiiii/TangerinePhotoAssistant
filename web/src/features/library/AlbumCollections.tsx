import { useRef, useState } from "react";
import { getJson } from "../../api";
import { ModalShell } from "../../components/ModalShell";
import { confirmLeave, useUnsavedChanges } from "../../unsavedChanges";
import type { AlbumCollection, LibraryFilters } from "./types";
import "./albumCollections.css";

type Props = {
  filters: LibraryFilters | null;
  selected: number | null;
  select: (id: number | null) => void;
  openCollection: (id: number) => void;
  refresh: () => void;
};

export function AlbumCollections({ filters, selected, select, openCollection, refresh }: Props) {
  const [editing, setEditing] = useState<AlbumCollection | "new" | null>(null);
  const sets = filters?.collections ?? [];
  const active = sets.find(group => group.id === selected);
  const albums = filters?.albums ?? [];
  const members = albums.filter(album => album.collection_id === selected);
  return <section className="collection-heading" aria-label="相册集">
    <div className="collection-switch" role="group" aria-label="按相册集筛选">
      <button aria-pressed={selected === null} onClick={() => select(null)}>全部相册</button>
      {sets.map(group => <button key={group.id} aria-pressed={selected === group.id}
        onClick={() => select(group.id)}>{group.name}</button>)}
    </div>
    {active && <>
      <span className="batch-count">{members.length} 个相册 · {members.reduce((n, a) => n + a.capture_count, 0).toLocaleString()} 张照片</span>
      <button className="toolbar-button primary" disabled={!members.length} onClick={() => openCollection(active.id)}>查看整组照片</button>
      <button className="toolbar-button" onClick={() => setEditing(active)}>管理相册集</button>
    </>}
    <button className="toolbar-button" disabled={!filters} onClick={() => setEditing("new")}>新建相册集</button>
    {editing && filters && <CollectionEditor group={editing} albums={albums} close={() => setEditing(null)} refresh={refresh} />}
  </section>;
}

function CollectionEditor({ group, albums, close, refresh }: {
  group: AlbumCollection | "new"; albums: LibraryFilters["albums"]; close: () => void; refresh: () => void;
}) {
  const existing = group === "new" ? null : group;
  const [original] = useState(() => albums.filter((a) => existing && a.collection_id === existing.id).map((a) => a.id));
  const [ids, setIds] = useState(original);
  const [name, setName] = useState(existing?.name ?? "");
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  useUnsavedChanges(name !== (existing?.name ?? "") || ids.length !== original.length || original.some((id) => !ids.includes(id)), saving);
  const cancel = () => { if (!lock.current && confirmLeave()) close(); };
  const eligible = albums.filter((a) => a.status === "confirmed" && (!a.collection_id || a.collection_id === existing?.id));
  const visible = eligible.filter((a) => a.name.toLowerCase().includes(search.trim().toLowerCase()));
  const submit = async (remove: boolean) => {
    if (lock.current) return;
    if (remove && (!existing || !window.confirm(`解散“${existing.name}”？所有子相册和照片都会保留。`))) return;
    lock.current = true;
    setSaving(true);
    setError("");
    try {
      const url = "/api/album-collections" + (existing ? "/" + existing.id : "");
      if (remove && existing) {
        await getJson(url + "?revision=" + existing.revision, { method: "DELETE" });
      } else {
        await getJson(url, { method: existing ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: name.trim(), album_ids: ids, revision: existing?.revision }) });
      }
      close();
      refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "操作失败，修改已保留。");
    } finally { lock.current = false; setSaving(false); }
  };
  return <ModalShell title={existing ? "管理相册集" : "新建相册集"} close={cancel}>
    <form className="editor-form" onSubmit={(event) => { event.preventDefault(); void submit(false); }}>
      <label>相册集名称<input autoFocus required maxLength={100} disabled={saving} value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label>子相册 · 已选 {ids.length} 个<input type="search" placeholder="搜索所有页的相册" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
      <small>仅列出已确认且未加入其他相册集的相册。取消勾选只会解除分组。</small>
      <div className="collection-options">{visible.map((album) => <label key={album.id}>
        <input type="checkbox" checked={ids.includes(album.id)} disabled={saving}
          onChange={(e) => setIds(e.target.checked ? [...ids, album.id] : ids.filter((id) => id !== album.id))} />
        {album.name} · {album.capture_count} 张</label>)}
        {!visible.length && <p>没有符合条件的相册</p>}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer>{existing && <button className="toolbar-button collection-remove" type="button" disabled={saving} onClick={() => void submit(true)}>解散相册集</button>}
        <button type="button" className="toolbar-button" disabled={saving} onClick={cancel}>取消</button>
        <button className="toolbar-button primary" disabled={saving || !name.trim()}>{saving ? "保存中…" : "保存"}</button>
      </footer>
    </form>
  </ModalShell>;
}
