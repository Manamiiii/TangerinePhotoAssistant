// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getJson, libraryCapturesUrl } from "../../api";
import { navigationHash, readNavigationState } from "../../navigationState";
import { AlbumCollections } from "./AlbumCollections";

vi.mock("../../api", async (original) => ({ ...await original<typeof import("../../api")>(), getJson: vi.fn() }));

it("retains a collection through navigation and never sends its ID as a single album", () => {
  const state = readNavigationState("#library?album=set%3A17&collapsed=1&offset=40");
  expect(readNavigationState(navigationHash(state))).toEqual(state);
  const url = new URL(libraryCapturesUrl(state.libraryQuery, 40), "http://localhost");
  expect(url.searchParams.get("collection_id")).toBe("17");
  expect(url.searchParams.has("album_id")).toBe(false);
  expect(url.searchParams.get("collapse_groups")).toBe("true");
});

it("selects across pages without stealing other collections and retains the draft on conflict", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const refresh = vi.fn(), open = vi.fn(), child = vi.fn();
  const albums = Array.from({ length: 45 }, (_, index) => ({
    id: index + 1, name: "Album " + (index + 1), category: "日常", status: "confirmed",
    capture_count: 3, collection_id: index === 0 ? 8 : index === 1 ? 9 : null,
  }));
  const click = async (label: string) => act(() => {
    [...host.querySelectorAll("button")].find((button) => button.textContent?.startsWith(label))!.click();
  });
  try {
    await act(() => root.render(<AlbumCollections filters={{ albums, collections: [{ id: 8, name: "trip", revision: 5 }],
      album_types: [], tags: [], model_problems: [], cameras: [], lenses: [] }} refresh={refresh} openCollection={open} selected={8} select={child} />));
    await click("查看整组照片");
    expect(open).toHaveBeenCalledWith(8);
    await click("全部相册");
    expect(child).toHaveBeenCalledWith(null);
    await click("trip");
    expect(child).toHaveBeenCalledWith(8);
    await click("管理相册集");
    const boxes = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(boxes.length).toBe(44);
    await act(() => boxes[43].click());
    vi.mocked(getJson).mockRejectedValueOnce(new Error("相册集已更改"));
    await click("保存");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("已更改");
    expect(boxes[43].checked).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    expect(JSON.parse(String(vi.mocked(getJson).mock.calls[0][1]?.body))).toEqual({ name: "trip", revision: 5, album_ids: [1, 45] });
  } finally {
    await act(() => root.unmount());
    host.remove();
  }
});
