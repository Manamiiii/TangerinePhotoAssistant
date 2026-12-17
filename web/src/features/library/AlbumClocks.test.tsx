// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getJson } from "../../api";
import { AlbumClocks } from "./AlbumClocks";

vi.mock("../../api", () => ({ getJson: vi.fn() }));
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(() => root.unmount()); host.remove(); vi.resetAllMocks(); });

it("loads only when expanded, saves seconds with the previous value, and can reset", async () => {
  const refresh = vi.fn();
  const api = vi.mocked(getJson);
  const row = { model: "N", count: 6, seconds: 0 };
  api.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...row, seconds: 505 }]).mockResolvedValueOnce([row]);
  await act(() => root.render(<AlbumClocks albumId={5} disabled={false} refresh={refresh} />));
  expect(api).not.toHaveBeenCalled();
  await act(() => {
    const panel = host.querySelector("details")!;
    panel.open = true;
    panel.dispatchEvent(new Event("toggle"));
  });
  const field = host.querySelector("input")!;
  const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "505");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => button("保存校时").click());
  expect(api).toHaveBeenCalledWith("/api/albums/5/clocks", expect.objectContaining({
    method: "PUT", body: JSON.stringify({ changes: [{ model: "N", previous: 0, seconds: 505 }] }),
  }));
  await act(() => button("归零").click());
  await act(() => button("保存校时").click());
  expect(api).toHaveBeenLastCalledWith("/api/albums/5/clocks", expect.objectContaining({
    body: JSON.stringify({ changes: [{ model: "N", previous: 505, seconds: 0 }] }),
  }));
  expect(refresh).toHaveBeenCalledTimes(2);
});
