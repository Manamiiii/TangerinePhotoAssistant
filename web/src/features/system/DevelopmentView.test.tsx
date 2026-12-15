// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getJson, developRaw, exportDeveloped } from "../../api";
import { preferenceKey } from "../details/RawDevelopmentPanel";
import { LightroomView } from "./LightroomView";
import { DevelopmentView } from "./DevelopmentView";

vi.mock("../../api", async importOriginal => ({
  ...await importOriginal<typeof import("../../api")>(), getJson: vi.fn(), developRaw: vi.fn(), exportDeveloped: vi.fn(),
}));
vi.mock("../library/LibraryThumbnail", () => ({ LibraryThumbnail: () => <span /> }));
let root: Root;
let host: HTMLDivElement;
const openCapture = vi.fn();
const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name)!;
async function click(name: string) { await act(() => button(name).click()); }
async function mount(engines: string[]) {
  vi.mocked(getJson).mockImplementation(async url => {
    if (url === "/api/raw-engines") return { engines };
    if (url.startsWith("/api/library/captures")) return {
      count: 2, items: [1, 2].map(id => ({ id, stem: "P" + id, thumbnail_url: "jpg", pairing_status: "paired" })),
    };
    if (url.startsWith("/api/exports/raw-development")) return { id: "a".repeat(32) };
    if (url.startsWith("/api/developed")) return { count: 0, damaged: 0, items: [] };
    if (url === "/api/lightroom/status") throw new Error("预检不可用");
    throw new Error("unexpected " + url);
  });
  await act(() => root.render(<DevelopmentView filters={null} revision="1" openCapture={openCapture}>
    <LightroomView revision="1" manifest={null} albums={[]} generateManifest={vi.fn()} capabilities={null} />
  </DevelopmentView>));
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  let counter = 0;
  vi.stubGlobal("URL", { createObjectURL: () => "blob:" + ++counter, revokeObjectURL: vi.fn() });
  vi.mocked(developRaw).mockResolvedValue(new Blob());
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove(); vi.unstubAllGlobals();
});

it("loads Lightroom only on expansion and keeps JPG available when optional tools are missing", async () => {
  await mount([]);
  expect(getJson).not.toHaveBeenCalledWith("/api/lightroom/status", expect.anything());
  expect(button("仅用 JPG").getAttribute("aria-pressed")).toBe("true");
  expect(button("darktable").disabled).toBe(true);
  expect(developRaw).not.toHaveBeenCalled();
  await act(() => {
    const legacy = [...host.querySelectorAll("details")].at(-1)!;
    legacy.open = true;
    legacy.dispatchEvent(new Event("toggle"));
  });
  expect(host.textContent).toContain("预检不可用");
  await click("详情与 JPG 方案");
  expect(openCapture).toHaveBeenCalledWith(1, [1, 2], "analyze");
});

it("keeps temporary choice separate, compares renders, then clears old images on photo change", async () => {
  await mount(["darktable", "alcedo"]);
  await click("Alcedo Studio");
  expect(window.localStorage.getItem(preferenceKey)).toBeNull();
  await click("设为本机默认");
  await click("生成预览");
  await click("darktable");
  await click("生成预览");
  await click("双引擎对比");
  expect(window.localStorage.getItem(preferenceKey)).toBe("alcedo");
  expect(host.querySelectorAll(".dev-canvas img")).toHaveLength(2);
  expect(developRaw).toHaveBeenCalledTimes(2);
  await act(() => host.querySelectorAll<HTMLButtonElement>(".dev-strip button")[1].click());
  expect(host.querySelector(".dev-canvas img")?.getAttribute("src")).toContain("/thumbnails/2");
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
});

it("does not silently select the other engine when the preference is missing", async () => {
  window.localStorage.setItem(preferenceKey, "darktable");
  await mount(["alcedo"]);
  expect(button("仅用 JPG").getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).toContain("默认工具不可用");
  await click("Alcedo Studio");
  expect(developRaw).not.toHaveBeenCalled();
  await click("生成并保存版本");
  expect(getJson).toHaveBeenCalledWith(expect.stringMatching(/save_version=[0-9a-f]{32}/), expect.objectContaining({ method: "POST" }));
  expect(host.querySelector(".dev-canvas img")?.getAttribute("src")).toContain("/api/developed/");
  expect(getJson).toHaveBeenCalledWith(expect.stringContaining("/api/developed?offset=0&capture_id=1"), expect.anything());
});

it("combines pair filtering with exact rating and pick status", async () => {
  await mount(["alcedo"]);
  await act(() => host.querySelector<HTMLInputElement>(".dev-filters input")!.click());
  for (const [label, value] of [["人工星级", "5"], ["选片标记", "picked"]]) {
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
    await act(() => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
  }
  expect(getJson).toHaveBeenLastCalledWith(expect.stringContaining("rating=5&selection=picked&paired_only=true"), expect.anything());
});

it("protects an unsaved draft from reordering and cancelled navigation", async () => {
  await mount(["darktable"]);
  const slider = host.querySelector<HTMLInputElement>('[aria-label="RAW 曝光"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "2");
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });
  vi.mocked(getJson).mockClear();
  await act(() => root.render(<DevelopmentView filters={null} revision="2" openCapture={openCapture}>{null}</DevelopmentView>));
  expect(getJson).not.toHaveBeenCalled();
  vi.stubGlobal("confirm", vi.fn(() => false));
  await act(() => host.querySelectorAll<HTMLButtonElement>(".dev-strip button")[1].click());
  expect(window.confirm).toHaveBeenCalledOnce();
  expect(slider.value).toBe("2");
  await click("生成预览");
  expect(developRaw).toHaveBeenCalledWith(1, expect.objectContaining({ exposure: 2 }));
});

it("restores a saved version without rendering and packs only checked works", async () => {
  await mount(["darktable", "alcedo"]);
  const id = "a".repeat(32);
  vi.mocked(getJson).mockResolvedValueOnce({ count: 1, items: [{
    id, capture_id: 1, stem: "P1", created_at: "2026-12-15T00:00:00Z",
    recipe: { engine: "alcedo", output: "full", exposure: 2, contrast: 0, highlights: 0, shadows: 0, saturation: 0, sharpness: 0 },
  }] });
  await act(() => {
    const gallery = host.querySelector("details")!;
    gallery.open = true;
    gallery.dispatchEvent(new Event("toggle"));
  });
  await click("载入版本");
  expect(host.querySelector<HTMLInputElement>('[aria-label="RAW 曝光"]')?.value).toBe("2");
  expect(host.querySelector(".dev-canvas img")?.getAttribute("src")).toBe("/api/developed/" + id);
  expect(developRaw).not.toHaveBeenCalled();
  vi.mocked(exportDeveloped).mockResolvedValueOnce(new Blob());
  await act(() => host.querySelector<HTMLInputElement>(".dev-record input")!.click());
  await click("打包所选 · 1");
  expect(exportDeveloped).toHaveBeenCalledWith([id]);
  expect(host.querySelector('[download="developed.zip"]')).toBeTruthy();
});
