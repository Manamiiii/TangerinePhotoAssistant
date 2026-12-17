// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getJson, developRaw, exportDeveloped } from "../../api";
import { preferenceKey } from "../details/RawDevelopmentPanel";
import { LightroomView } from "./LightroomView";
import { compare, measure } from "./lightMatch";
import { luminance } from "./Histogram";
import { initial } from "../details/RawAdjustments";
import type { Work } from "./DevelopedGallery";
import { DevelopmentView } from "./DevelopmentView";

vi.mock("../../api", async importOriginal => ({
  ...await importOriginal<typeof import("../../api")>(), getJson: vi.fn(), developRaw: vi.fn(), exportDeveloped: vi.fn(),
}));
vi.mock("../library/LibraryThumbnail", () => ({ LibraryThumbnail: () => <span /> }));
let root: Root;
let host: HTMLDivElement;
const openCapture = vi.fn();
const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name)!;
function work(id: string, number = 1): Work {
  return { id: id.repeat(32), stem: "P1", capture_id: 1, number, total: 2,
    created_at: "2026-12-15T00:00:00Z", linked: true, jpeg_present: true,
    source_key: "1".repeat(64), exports: [], album_name: "飞行",
    recipe: { ...initial.darktable, engine: "darktable", output: "full" } };
}
async function click(name: string) { await act(() => button(name).click()); }
async function mount(engines: string[], batch = false) {
  vi.mocked(getJson).mockImplementation(async (url, opts) => {
    if (url === "/api/raw-engines") return { engines };
    if (url.startsWith("/api/library/captures")) return {
      count: 2, items: [1, 2].map(id => ({ id, stem: "P" + id, thumbnail_url: "jpg", pairing_status: "paired", raw_key: batch ? String(id).repeat(64) : undefined })),
    };
    if (url.startsWith("/api/exports/raw-development")) return {
      id: url.split("save_version=")[1], capture_id: Number(url.match(/capture_id=(\d+)/)?.[1]),
      recipe: JSON.parse(String(opts?.body)),
    };
    if (url === "/api/developed/summary") return { total: 2, counts: { ["1:" + "1".repeat(64)]: 2 } };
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
    removeItem: (key: string) => storage.delete(key),
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  let counter = 0;
  vi.stubGlobal("URL", { createObjectURL: () => "blob:" + ++counter, revokeObjectURL: vi.fn() });
  vi.mocked(developRaw).mockResolvedValue(new Blob());
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks();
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
  expect(getJson).toHaveBeenLastCalledWith(expect.stringContaining("rating=5&selection=picked&development=true&paired_only=true"), expect.anything());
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
    ...work("a"), id,
    recipe: { engine: "alcedo", output: "full", exposure: 2, contrast: 0, highlights: 0, shadows: 0, saturation: 0, sharpness: 0 },
  }] });
  await act(() => {
    const gallery = host.querySelector<HTMLDetailsElement>("details.dev-fold")!;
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

async function input(label: string, value: string) {
  const field = host.querySelector<HTMLInputElement>('[aria-label="' + label + '"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const saves = () => vi.mocked(getJson).mock.calls.filter(([url]) => url.startsWith("/api/exports/raw-development"));

it("keeps presets per engine, preserves local crop and never runs automatically", async () => {
  await mount(["darktable", "alcedo"], true);
  await input("RAW 色温 · 冷 / 暖", "18");
  await input("RAW 左", "15");
  await input("RAW 去暖雾强度", "25");
  await input("预设名称", "晴天");
  await click("保存预设");
  await click("Alcedo Studio");
  const options = () => host.querySelector<HTMLSelectElement>('[aria-label="本机修图预设"]')!;
  expect(options().options.length).toBe(1);
  await click("darktable");
  await click("重置参数");
  await input("RAW 左", "10");
  await input("RAW 去暖雾强度", "8");
  await act(() => {
    options().value = "晴天";
    options().dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.querySelector<HTMLInputElement>('[aria-label="RAW 左"]')?.value).toBe("10");
  expect(host.querySelector<HTMLInputElement>('[aria-label="RAW 去暖雾强度"]')?.value).toBe("8");
  expect(host.querySelector<HTMLInputElement>('[aria-label="RAW 色温 · 冷 / 暖"]')?.value).toBe("18");
  expect(saves()).toHaveLength(0);
  expect(developRaw).not.toHaveBeenCalled();
});

it("stages without writing, preserves separate crops and exports the adjusted versions exactly once", async () => {
  vi.stubGlobal("confirm", vi.fn(() => true));
  await mount(["darktable", "alcedo"], true);
  await click("选中本页配对照片");
  await input("RAW 左", "10");
  await input("RAW 去暖雾强度", "16");
  await input("RAW 区域高宽比", "30");
  await input("RAW 蓝天去灰", "28");
  await click("压低高光");
  await click("套用到所选 · 2");
  await click("P2 · darktable 微调");
  expect(window.confirm).not.toHaveBeenCalled();
  await input("RAW 曝光", "1.2");
  expect(button("批量生成并保存 · 2").disabled).toBe(true);
  await click("更新本张草稿");
  expect(saves()).toHaveLength(0);
  await act(() => { const save = button("批量生成并保存 · 2"); save.click(); save.click(); });
  const calls = saves();
  expect(calls).toHaveLength(2);
  expect(calls[1][0]).toContain("source_key=" + "2".repeat(64));
  expect(JSON.parse(String(calls[0][1]?.body))).toMatchObject({ crop_left: 10, veil: 16, veil_aspect: 30, sky: 28, highlights: -45, output: "full" });
  expect(JSON.parse(String(calls[1][1]?.body))).toMatchObject({ crop_left: 0, veil: 0, veil_aspect: 100, sky: 28, highlights: -45, exposure: 1.2 });
  expect(button("批量生成并保存 · 0").disabled).toBe(true);
  vi.mocked(exportDeveloped).mockResolvedValueOnce(new Blob());
  await click("打包本批成片");
  expect(exportDeveloped).toHaveBeenCalledWith(calls.map(([url]) => url.split("save_version=")[1]));
});

it("stops at an uncertain result and continues with untouched items only", async () => {
  vi.stubGlobal("confirm", vi.fn(() => true));
  await mount(["alcedo"], true);
  await click("选中本页配对照片");
  await click("套用到所选 · 2");
  vi.mocked(getJson).mockRejectedValueOnce(new Error("连接中断"));
  await click("批量生成并保存 · 2");
  expect(saves()).toHaveLength(1);
  expect(host.textContent).toContain("待核对");
  await click("批量生成并保存 · 1");
  expect(saves()).toHaveLength(2);
  expect(saves()[1][0]).toContain("capture_id=2");
});

it("finishes only the in-flight item when asked to stop", async () => {
  vi.stubGlobal("confirm", vi.fn(() => true));
  await mount(["alcedo"], true);
  await click("选中本页配对照片");
  await click("套用到所选 · 2");
  let finish!: () => void;
  vi.mocked(getJson).mockImplementationOnce((url, opts) => new Promise(resolve => {
    finish = () => resolve({ id: url.split("save_version=")[1], capture_id: 1, recipe: JSON.parse(String(opts?.body)) });
  }));
  await click("批量生成并保存 · 2");
  await click("本张完成后停止");
  await act(() => finish());
  expect(saves()).toHaveLength(1);
  expect(host.textContent).toContain("已停止");
  expect(button("批量生成并保存 · 1").disabled).toBe(false);
});

it("computes sampled shadow and highlight percentages from the actual displayed pixels", () => {
  const stats = luminance(new Uint8ClampedArray([0,0,0,255, 255,255,255,255, 128,128,128,255, 255,0,0,255]));
  expect(stats.black).toBe("25.0");
  expect(stats.white).toBe("25.0");
  expect(stats.bins[64]).toBe(1);
});

it("counts only matching versions and compares two saved works across pages without launching an engine", async () => {
  await mount([], true);
  expect(host.querySelector(".work-count")?.textContent).toBe("2 版");
  expect(host.querySelectorAll(".work-count")).toHaveLength(1);
  const a = work("a"), b = work("b", 2);
  vi.mocked(getJson).mockResolvedValueOnce({ count: 21, items: [b] });
  await click("作品库 · 2");
  expect(button("载入版本")).toBeUndefined();
  await click("原片详情");
  expect(openCapture).toHaveBeenCalledWith(1, [1], "analyze");
  const check = async () => { await act(() => host.querySelector<HTMLInputElement>(".dev-record input")!.click()); };
  await check();
  vi.mocked(getJson).mockResolvedValueOnce({ count: 21, items: [a] });
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="下一页作品"]')!.click());
  await check();
  await click("对比两个版本");
  expect([...host.querySelectorAll(".work-viewer img")].map(img => img.getAttribute("src"))).toEqual(
    [b, a].map(v => "/api/developed/" + v.id));
  await click("V1 · darktable 与 JPG");
  expect([...host.querySelectorAll(".work-viewer img")].map(img => img.getAttribute("src"))).toEqual(
    ["/api/developed/" + a.id, "/api/thumbnails/1?size=1280"]);
  await click("两版并排");
  expect(host.querySelector(".work-viewer img")?.getAttribute("src")).toBe("/api/developed/" + b.id);
  expect(developRaw).not.toHaveBeenCalled();
  await act(() => host.querySelector<HTMLButtonElement>('[role=dialog] [aria-label="关闭"]')!.click());
  await click("同源版本");
  expect(getJson).toHaveBeenLastCalledWith(expect.stringContaining("related=" + a.id), expect.anything());
});

it("does not join unrelated or stale works by filename and still allows export history lookup", async () => {
  await mount(["darktable"], true);
  const old = { ...work("a"), linked: false, jpeg_present: false,
    exports: [{ id: "b".repeat(32), created_at: "2026-12-15T01:00:00Z", format: "zip", count: 3, size_bytes: 1000 }] };
  vi.mocked(getJson).mockResolvedValueOnce({ count: 2, items: [old, { ...old, id: "c".repeat(32), source_key: "2".repeat(64) }] });
  await click("作品库 · 2");
  expect(button("原片详情")).toBeUndefined();
  expect(button("载入版本")).toBeUndefined();
  for (const input of host.querySelectorAll<HTMLInputElement>(".dev-record input")) await act(() => input.click());
  expect(button("对比两个版本").disabled).toBe(true);
  await click("查看本批 · 3");
  expect(getJson).toHaveBeenLastCalledWith(expect.stringContaining("export_id=" + old.exports[0].id), expect.anything());
});

it("keeps a prepared JPEG downloadable when it leaves the unrecorded filter", async () => {
  await mount(["darktable"], true);
  await click("作品库 · 2");
  const item = work("c");
  vi.mocked(getJson).mockResolvedValueOnce({ count: 1, items: [item] });
  const status = host.querySelector<HTMLSelectElement>('[aria-label="筛选作品状态"]')!;
  await act(() => { status.value = "unrecorded"; status.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(getJson).toHaveBeenLastCalledWith(expect.stringContaining("status=unrecorded"), expect.anything());
  vi.mocked(exportDeveloped).mockResolvedValueOnce(new Blob());
  await click("准备 JPEG");
  expect(exportDeveloped).toHaveBeenCalledWith([item.id], "jpeg");
  expect(host.querySelector(".dev-record")).toBeNull();
  expect(host.querySelector<HTMLAnchorElement>(".dev-gallery a")?.download).toBe("P1-darktable-cccccccc.jpg");
});

it("loads an off-page work against its own RAW without writing or rendering", async () => {
  await mount(["darktable"], true);
  const item = { ...work("e"), capture_id: 55, stem: "Other", source_key: "5".repeat(64) };
  vi.mocked(getJson).mockResolvedValueOnce({ count: 1, items: [item] });
  await click("作品库 · 2");
  await click("载入版本");
  expect(host.querySelector(".dev-controls strong")?.textContent).toBe("Other");
  expect(host.querySelector(".dev-canvas img")?.getAttribute("src")).toBe("/api/developed/" + item.id);
  expect(developRaw).not.toHaveBeenCalled();
  expect(exportDeveloped).not.toHaveBeenCalled();
  await click("生成预览");
  expect(developRaw).toHaveBeenCalledWith(55, expect.objectContaining({ engine: "darktable" }), item.source_key);
});

it("offers five manual airshow starting points without rendering or changing the local adjustment", async () => {
  await mount(["alcedo"], true);
  await click("Alcedo Studio");
  await input("RAW 去暖雾强度", "12");
  await input("RAW 曝光", "0.8");
  const menu = host.querySelector<HTMLSelectElement>('[aria-label="航展试调"]')!;
  expect(menu.options).toHaveLength(6);
  for (const [index, shadows] of [12, 10, 40, 16, 8].entries()) {
    await act(() => {
      menu.selectedIndex = index + 1;
      menu.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelector<HTMLInputElement>('[aria-label="RAW 阴影"]')?.value).toBe(String(shadows));
    expect(host.querySelector<HTMLInputElement>('[aria-label="RAW 去暖雾强度"]')?.value).toBe("12");
    expect(host.querySelector<HTMLInputElement>('[aria-label="RAW 曝光"]')?.value).toBe("0.8");
  }
  expect(saves()).toHaveLength(0);
  expect(developRaw).not.toHaveBeenCalled();
});

it("limits exposure and colour deltas, rejects clipped or very different scenes", () => {
  const tone = (v: number) => measure(new Uint8ClampedArray([v,v,v,255]))!;
  const ref = tone(160);
  const propose = (v: number) => compare(2, "P2", initial.darktable, ref, tone(v));
  expect(propose(100).after?.exposure).toBe(1.1);
  expect(propose(160).after).toBeUndefined();
  expect(propose(225).after!.exposure).toBeLessThan(.5);
  expect(propose(255).reason).toContain("中间调");
  expect(propose(40).reason).toContain("差异");
  const cool = measure(new Uint8ClampedArray([120, 130, 140, 255]));
  expect(compare(1, "A", initial.darktable, ref, cool).after?.warmth).toBe(15);
});

function mockPixels() {
  const close = vi.fn();
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ close })));
  const colors = [[155,155,155,255], [122,120,118,255]];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
    drawImage: vi.fn(), getImageData: () => ({data: new Uint8ClampedArray(colors.shift()!)})
  }) as unknown as CanvasRenderingContext2D);
  return close;
}

it("matches real draft previews only on request and applies only checked suggestions to the open draft", async () => {
  const close = mockPixels();
  await mount(["darktable"], true);
  await click("选中本页配对照片");
  await click("套用到所选 · 2");
  await click("P2 · darktable 微调");
  await input("RAW 去暖雾强度", "8");
  await click("更新本张草稿");
  expect(developRaw).not.toHaveBeenCalled();
  await click("分析临时预览");
  expect(developRaw).toHaveBeenNthCalledWith(1,1,expect.objectContaining({output:"preview"}),"1".repeat(64));
  expect(developRaw).toHaveBeenNthCalledWith(2,2,expect.objectContaining({output:"preview",veil:8}),"2".repeat(64));
  expect(close).toHaveBeenCalledTimes(2);
  expect(button("更新勾选草稿 · 0").disabled).toBe(true);
  expect(button("批量生成并保存 · 2").disabled).toBe(true);
  const value = (label: string) => host.querySelector<HTMLInputElement>('[aria-label="RAW ' + label + '"]')!.value;
  expect(value("曝光")).toBe("0.5");
  await act(() => host.querySelector<HTMLInputElement>(".match-list input")!.click());
  await click("更新勾选草稿 · 1");
  expect(Number(value("曝光"))).toBeGreaterThan(.5);
  expect(value("去暖雾强度")).toBe("8");
  await click("P1 · darktable 微调");
  expect(value("曝光")).toBe("0.5");
  expect(saves()).toHaveLength(0);
});

it("stopping or losing the preview leaves the whole draft set unchanged", async () => {
  mockPixels();
  await mount(["darktable"], true);
  await click("选中本页配对照片");
  await click("套用到所选 · 2");
  let finish!: () => void;
  vi.mocked(developRaw).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(new Blob()); }));
  await click("分析临时预览");
  await click("本张完成后停止");
  await act(() => finish());
  expect(developRaw).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("已停止分析");
  vi.mocked(developRaw).mockResolvedValueOnce(new Blob()).mockRejectedValueOnce(new Error("来源变更"));
  await click("分析临时预览");
  expect(host.textContent).toContain("分析中止，草稿保持不变");
  expect(host.querySelector(".match-list")).toBeNull();
  expect(button("批量生成并保存 · 2").disabled).toBe(false);
  expect(saves()).toHaveLength(0);
});

it("loads older presets with neutral flight settings and retains the local mask", async () => {
  const old = { ...initial.darktable, contrast: 9 } as Record<string, number>;
  for (const k of ["sky","texture","shadow_lift","veil_aspect"]) delete old[k];
  window.localStorage.setItem("tangerine-raw-presets-v1-darktable", JSON.stringify([{name:"旧预设",values:old}]));
  await mount(["darktable"], true);
  await input("RAW 蓝天去灰", "42");
  await input("RAW 区域高宽比", "25");
  const menu = host.querySelector<HTMLSelectElement>('[aria-label="本机修图预设"]')!;
  await act(() => { menu.value="旧预设"; menu.dispatchEvent(new Event("change",{bubbles:true})); });
  expect(host.querySelector<HTMLInputElement>('[aria-label="RAW 蓝天去灰"]')?.value).toBe("0");
  expect(host.querySelector<HTMLInputElement>('[aria-label="RAW 区域高宽比"]')?.value).toBe("25");
  expect(host.querySelector<HTMLInputElement>('[aria-label="RAW 对比度"]')?.value).toBe("9");
});

it("marks only one local final per source and keeps revisions and same-name works independent", async () => {
  await mount([], true);
  const approve = vi.fn(() => false);
  vi.stubGlobal("confirm", approve);
  const items = [work("a"), work("b",2), { ...work("c"), source_key:"5".repeat(64) }];
  vi.mocked(getJson).mockResolvedValueOnce({ count: 3, items });
  await click("作品库 · 2");
  const marks = () => [...host.querySelectorAll<HTMLButtonElement>(".work-info button[aria-pressed]")];
  const flags = () => marks().map(b => b.getAttribute("aria-pressed"));
  await act(() => marks()[0].click());
  await act(() => marks()[2].click());
  await act(() => marks()[1].click());
  expect(flags()).toEqual(["true","false","true"]);
  expect(approve).toHaveBeenCalledOnce();
  approve.mockReturnValue(true);
  await act(() => marks()[1].click());
  expect(flags()).toEqual(["false","true","true"]);
  await act(() => marks()[1].click());
  expect(flags()).toEqual(["false","false","true"]);
  expect(saves()).toHaveLength(0);
  expect(exportDeveloped).not.toHaveBeenCalled();
});
