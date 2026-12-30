// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readOriginalJpeg } from "../../api";
import { CaptureImageViewer } from "./CaptureImageViewer";

vi.mock("../../api", () => ({ readOriginalJpeg: vi.fn() }));
let root: Root;
let host: HTMLDivElement;
const render = (id: number) => act(() => root.render(
  <CaptureImageViewer key={id} originalId={id} url={`/thumb/${id}`} name="sample" paired immersive controls={null} />
));
const click = (label: string) => act(() => [...host.querySelectorAll("button")].find(b => b.textContent === label)!.click());
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(600); });
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preferences = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => preferences.get(key) ?? null,
    setItem: (key: string, value: string) => preferences.set(key, value),
  });
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:jpg"), revokeObjectURL: vi.fn() });
  vi.mocked(readOriginalJpeg).mockResolvedValue(new Blob(["photo"]));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("only records the new photo after an image loads, once across preview and original", async () => {
  const viewed = vi.fn();
  const show = (id: number) => act(() => root.render(<CaptureImageViewer key={id}
    onViewed={() => viewed(id)} originalId={id} url={"/preview/" + id} name="test" paired immersive controls={null} />));
  await show(1);
  await act(() => { host.querySelector("img")!.dispatchEvent(new Event("error")); });
  await show(2);
  expect(viewed).not.toHaveBeenCalled();
  await act(() => { host.querySelector("img")!.dispatchEvent(new Event("load")); });
  await tick();
  await act(() => { host.querySelector(".viewer-original")!.dispatchEvent(new Event("load")); });
  expect(viewed.mock.calls).toEqual([[2]]);
});

it("skips fast flips, swaps only after decoding, and releases the original on navigation", async () => {
  await render(1);
  await render(2);
  await tick();
  expect(readOriginalJpeg).toHaveBeenCalledTimes(1);
  expect(readOriginalJpeg).toHaveBeenCalledWith(2, expect.any(AbortSignal));
  const photo = host.querySelector<HTMLImageElement>(".viewer-original")!;
  expect(photo.style.visibility).toBe("hidden");
  Object.defineProperties(photo, { naturalWidth: { value: 8256 }, naturalHeight: { value: 5504 } });
  Object.defineProperties(host.firstElementChild!, { clientWidth: { value: 2064 }, clientHeight: { value: 1376 } });
  await act(() => { photo.dispatchEvent(new Event("load")); });
  expect(host.textContent).toContain("8256×5504");
  await click("原图 1:1");
  expect(photo.style.transform).toContain("scale(4)");
  expect(host.textContent).toContain("100%");
  await render(3);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:jpg");
  expect(vi.mocked(readOriginalJpeg).mock.calls[0][1].aborted).toBe(true);
});

it("remembers fast mode, permits one-off native viewing and leaves the preview on failure", async () => {
  await render(1);
  await click("快速预览");
  await render(2);
  await tick();
  expect(readOriginalJpeg).not.toHaveBeenCalled();
  vi.mocked(readOriginalJpeg).mockRejectedValueOnce(new Error("offline"));
  await click("原图 1:1");
  await tick();
  expect(host.textContent).toContain("原图不可用");
  expect(host.querySelector("img")!.style.visibility).toBe("visible");
  await click("重试原图");
  await tick();
  expect(host.querySelector(".viewer-original")).toBeTruthy();
  await render(3);
  await tick();
  expect(readOriginalJpeg).toHaveBeenCalledTimes(2);
});

it("keeps the current full JPEG when leaving immersive and lets stars change without reloading", async () => {
  const rate = vi.fn();
  const view = (immersive: boolean) => <CaptureImageViewer originalId={4} url="/thumb/4" name="sample"
    paired immersive={immersive} controls={null} rating={2} rate={rate} />;
  await act(() => root.render(view(true)));
  await tick();
  const photo = host.querySelector(".viewer-original");
  expect(photo).toBeTruthy();
  await act(() => host.querySelector<HTMLButtonElement>('.viewer-rating button[aria-label="4 星"]')!.click());
  expect(rate).toHaveBeenCalledWith(4);
  await act(() => root.render(view(false)));
  expect(host.querySelector(".viewer-original")).toBe(photo);
  await act(() => root.render(view(true)));
  await tick();
  expect(readOriginalJpeg).toHaveBeenCalledTimes(1);
  await click("快速预览");
  expect(host.textContent).not.toContain("100%");
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:jpg");
});
