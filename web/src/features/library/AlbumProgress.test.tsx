// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getJson } from "../../api";
import { defaultLibraryQuery } from "../../navigationState";
import { AlbumProgress, loadBookmark, readProgress, remember, useAlbumProgress } from "./AlbumProgress";

vi.mock("../../api", async original => ({ ...await original<typeof import("../../api")>(), getJson: vi.fn() }));

const mark = (id: number, albumId = "7") => ({
  id, stem: "IMG_" + id, offset: 100,
  query: { ...defaultLibraryQuery, albumId, pageSize: 20, sort: "oldest", selection: "unreviewed",
    camera: "Z 8", dateFrom: "2026-12-10", collapseGroups: true },
});
const a = { scope: "a", ids: [1, 2, 3, 4] };
const b = { scope: "b", ids: [5, 6, 7] };
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const records = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

it("counts unique viewed members across restarts, ignores jumps and other albums, reconciles removals", () => {
  let saved = readProgress("7", a);
  for (const id of [1, 4, 1, 1]) saved = remember(saved, mark(id));
  remember(readProgress("8", b), mark(6, "8"));
  expect(remember(saved, mark(6))).toBe(saved);
  expect(remember(saved, mark(4, "8"))).toBe(saved);
  expect(readProgress("7", a).last).toEqual(mark(1));
  expect(readProgress("7", a).seen).toEqual(new Set([1, 4]));
  expect(readProgress("7", { ...a, ids: [1, 2, 3, 10] }).seen).toEqual(new Set([1]));
  expect(readProgress("8", b).last).toEqual(mark(6, "8"));
  expect(readProgress("7", { ...a, scope: "new-catalog" }).last).toBeNull();
});

it("uses server rank, retains a hidden member and never substitutes a lookalike", async () => {
  const request = vi.mocked(getJson);
  const signal = new AbortController().signal;
  const page = { offset: 40, items: [
    { id: 1, album_id: 7, selection_capture_ids: [1] },
    { id: 2, album_id: 7, selection_capture_ids: [2, 3] },
  ] };
  request.mockResolvedValueOnce(page).mockResolvedValueOnce({ id: 3, stem: "IMG_3" });
  const result = await loadBookmark(mark(3), signal);
  expect(result.context).toEqual([1, 3]);
  expect(result.page.offset).toBe(40);
  expect(result.detail?.id).toBe(3);
  const url = new URL(request.mock.calls[0][0], "http://localhost");
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    album_id: "7", locate_id: "3", offset: "100", limit: "20", sort: "oldest",
    collapse_groups: "true", selection: "unreviewed", camera_model: "Z 8",
  });
  request.mockResolvedValueOnce(page);
  expect((await loadBookmark(mark(4), signal)).detail).toBeNull();
  expect(request).toHaveBeenCalledTimes(3);
  request.mockResolvedValueOnce(page).mockResolvedValueOnce({ id: 3, stem: "changed" });
  expect((await loadBookmark(mark(3), signal)).detail).toBeNull();
});

it("does not show a late response from another album and restores the actual continue button", async () => {
  let finish!: (value: typeof a) => void;
  vi.mocked(getJson).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(b).mockResolvedValueOnce(b);
  const host = document.createElement("div");
  const root = createRoot(host);
  const resume = vi.fn();
  function Panel({ album }: { album: string }) {
    const state = useAlbumProgress(album, 0);
    return <><button id="show" onClick={() => state.viewed(mark(6, album))}>Show</button>
      <AlbumProgress {...state} busy={false} resume={resume} /></>;
  }
  try {
    await act(async () => root.render(<Panel album="7" />));
    await act(async () => root.render(<Panel album="8" />));
    await act(async () => finish(a));
    await act(async () => host.querySelector<HTMLButtonElement>("#show")!.click());
    await act(async () => root.render(null));
    await act(async () => root.render(<Panel album="8" />));
    expect(host.textContent).toContain("1 / 3");
    expect(host.textContent).toContain("继续上次选片");
    await act(async () => host.querySelector<HTMLButtonElement>(".album-progress button")!.click());
    expect(resume).toHaveBeenCalledWith(mark(6, "8"));
    expect(readProgress("7", a).last).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

it("handles malformed bookmarks and reports storage failures", () => {
  const { key } = readProgress("7", a);
  localStorage.setItem(key, "{");
  const saved = readProgress("7", a);
  expect(saved.last).toBeNull();
  expect(saved.warning).toContain("无法读取");
  vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error(); });
  const next = remember(saved, mark(2));
  expect(next.last).toEqual(mark(2));
  expect(next.warning).toContain("仅本次");
});
