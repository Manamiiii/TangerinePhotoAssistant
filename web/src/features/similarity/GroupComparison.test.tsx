// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GroupComparison } from "./GroupComparison";
import type { SimilarityGroupDetail } from "./types";

let root: Root;
let host: HTMLDivElement;
const group = (ids: number[]) => ({ id: 1, event_name: "相册", items: ids.map((capture_id) => ({ capture_id, stem: `photo-${capture_id}` })) }) as SimilarityGroupDetail;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount()); host.remove();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name)!;
const click = async (name: string) => { await act(() => button(name).click()); };
const key = async (key: string, target: EventTarget = document) => {
  await act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
};
const side = (label: string) => host.querySelector<HTMLSelectElement>('[aria-label="' + label + ' 对比照片"]')!;

it("distinguishes matching filenames from two cameras by model and shooting time", async () => {
  const data = group([1, 2]);
  Object.assign(data.items[0], { stem: "DSC1", camera_model: "Camera A", captured_at: "2026-12-10T09:12:14+08:00" });
  Object.assign(data.items[1], { stem: "DSC1", camera_model: "Camera B", captured_at: "2026-12-10T09:12:16" });
  await act(() => root.render(<GroupComparison group={data} />));
  await click("双图对比");
  expect(side("A").selectedOptions[0].textContent).toContain("DSC1 · Camera A · 09:12:14");
  expect(side("B").selectedOptions[0].textContent).toContain("DSC1 · Camera B · 09:12:16");
  await click("交换 A/B");
  expect(side("A").selectedOptions[0].textContent).toContain("Camera B");
});

it("pins the reference, preserves zoom and switches the visible candidate without changing reviews", async () => {
  const save = vi.fn();
  const data = group([1, 2, 3, 4]);
  Object.assign(data.items[2], { user_rating: 4, user_note: "note", selection_reasons: ["关键瞬间"] });
  await act(() => root.render(<GroupComparison group={data} saveReview={save} />));
  await click("双图对比");
  await click("单图切换");
  await click("＋");
  await key("k", side("A"));
  expect(side("B").value).toBe("2");
  await key("K");
  expect(side("A").value).toBe("1");
  expect(side("B").value).toBe("3");
  const image = host.querySelector<HTMLImageElement>(".photo-comparison-panes section:not([hidden]) img")!;
  expect(image.alt).toBe("photo-3");
  expect(image.style.transform).toContain("scale(1.25)");
  await click("交换 A/B");
  await key("k");
  await key("k");
  expect(side("A").value).toBe("3");
  expect(side("B").value).toBe("4");
  expect(button("下一张 K").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
  await click("保留 A");
  expect(save).toHaveBeenCalledWith(3, { user_rating: 4, user_pick: true, user_reject: false,
    user_note: "note", selection_reasons: ["关键瞬间"] });
});

it("orders measured scores first and protects rejected photos", async () => {
  const data = group([1, 2, 3, 4]);
  Object.assign(data.items[0], { user_reject: 1 });
  data.items[1].sharpness_score = 0;
  data.items[3].sharpness_score = 77.36;
  await act(() => root.render(<GroupComparison group={data} saveReview={vi.fn()} />));
  await click("双图对比");
  const order = host.querySelector<HTMLSelectElement>('[aria-label="候选顺序"]')!;
  await act(() => { order.value = "sharp"; order.dispatchEvent(new Event("change", { bubbles: true })); });
  expect([...side("B").options].map(o => o.value)).toEqual(["4", "2", "1", "3"]);
  expect(button("已排除").disabled).toBe(true);
  expect(host.textContent).toContain("全图清晰度 0.0");
  expect(host.textContent).toContain("未检测");
});

it("compares group members, prevents duplicate sides and restores the group entry on exit", async () => {
  await act(() => root.render(<GroupComparison group={group([1, 2, 3])} />));
  await act(() => host.querySelector("button")!.click());
  const right = host.querySelector<HTMLSelectElement>('[aria-label="B 对比照片"]')!;
  expect(right.querySelector<HTMLOptionElement>('option[value="1"]')!.disabled).toBe(true);
  await act(() => { right.value = "3"; right.dispatchEvent(new Event("change", { bubbles: true })); });
  expect([...host.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual(["/api/thumbnails/1?size=1280", "/api/thumbnails/3?size=1280"]);
  await act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "返回相似组")!.click());
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.textContent).toBe("双图对比");
});

it("disables comparison when fewer than two group members remain", async () => {
  await act(() => root.render(<GroupComparison group={group([1])} />));
  expect(host.querySelector("button")!.disabled).toBe(true);
});

function patchResponse(strength: string) {
  return { ok: true, headers: new Headers({
    "Content-Type": "image/png", "X-Photo-Width": "4000", "X-Photo-Height": "3000", "X-Edge-Strength": strength,
  }), blob: async () => new Blob() } as Response;
}
async function openLoupe() {
  vi.useFakeTimers();
  const read = vi.fn(async (_url: string, _options: RequestInit) => patchResponse("8.27"));
  vi.stubGlobal("fetch", read);
  let count = 0;
  vi.stubGlobal("URL", { createObjectURL: () => "blob:" + ++count, revokeObjectURL: vi.fn() });
  await act(() => root.render(<GroupComparison group={group([1, 2, 3, 4])} />));
  await click("双图对比");
  expect(read).not.toHaveBeenCalled();
  await click("原尺寸局部");
  return read;
}
async function settle() { await act(async () => { await vi.advanceTimersByTimeAsync(180); }); }

it("links native JPG patches, allows independent targeting and coalesces rapid frame changes", async () => {
  const read = await openLoupe();
  await settle();
  expect(read).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("局部边缘强度 8.27");
  const map = host.querySelector<HTMLButtonElement>(".loupe-map")!;
  vi.spyOn(map, "getBoundingClientRect").mockReturnValue({ left: 20, top: 10, width: 200, height: 100 } as DOMRect);
  await act(() => { map.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1, clientX: 70, clientY: 85 })); });
  await settle();
  expect(read.mock.calls.slice(-2).map(c => c[0])).toEqual([
    "/api/comparison/1/detail?x=2500&y=7500", "/api/comparison/2/detail?x=2500&y=7500",
  ]);
  await click("200%");
  expect(host.querySelector<HTMLImageElement>(".loupe-tile img")?.style.width).toBe("1024px");
  await key("k"); await key("k"); await settle();
  expect(read).toHaveBeenCalledTimes(5);
  expect(read.mock.calls.at(-1)?.[0]).toBe("/api/comparison/4/detail?x=2500&y=7500");
  await act(() => host.querySelector<HTMLInputElement>(".detail-loupe input")!.click());
  await key("ArrowLeft", host.querySelectorAll(".loupe-tile")[1]);
  await settle();
  expect(read).toHaveBeenCalledTimes(6);
  expect(read.mock.calls.at(-1)?.[0]).toBe("/api/comparison/4/detail?x=2450&y=7500");
  await click("交换 A/B");
  await act(() => host.querySelector<HTMLInputElement>(".detail-loupe input")!.click());
  await settle();
  expect(read.mock.calls.at(-1)?.[0]).toBe("/api/comparison/1/detail?x=2450&y=7500");
  await click("返回整图");
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(7);
});

it("discards late responses and retries only the unreadable side", async () => {
  const read = await openLoupe();
  let deliver!: (response: Response) => void;
  read.mockResolvedValueOnce(patchResponse("unknown"))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { deliver = resolve; }));
  await settle();
  expect(host.textContent).toContain("局部纹理不足");
  read.mockRejectedValueOnce(new Error("offline"));
  await key("k"); await settle();
  expect(read.mock.calls[1][1].signal?.aborted).toBe(true);
  await act(() => deliver(patchResponse("99")));
  expect(host.textContent).not.toContain("局部边缘强度 99");
  await click("重试局部"); await settle();
  expect(read).toHaveBeenCalledTimes(4);
  expect(host.querySelectorAll(".loupe-tile img")).toHaveLength(2);
});
