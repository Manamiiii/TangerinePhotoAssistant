// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getJson, developRaw } from "../../api";
import { RawDevelopmentPanel } from "./RawDevelopmentPanel";

vi.mock("../../api", () => ({ getJson: vi.fn(), developRaw: vi.fn() }));
let root: Root;
let host: HTMLDivElement;
const show = vi.fn();
const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name)!;
async function click(name: string) { await act(() => button(name).click()); }
async function mount(engines: string[], count = 1) {
  vi.mocked(getJson).mockResolvedValue({ engines });
  await act(() => root.render(<RawDevelopmentPanel id={13} stem="TEST" count={count} show={show} />));
  expect(getJson).not.toHaveBeenCalled();
  await act(() => {
    const panel = host.querySelector("details")!;
    panel.open = true;
    panel.dispatchEvent(new Event("toggle"));
  });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  vi.stubGlobal("localStorage", { getItem: () => null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  let number = 0;
  vi.stubGlobal("URL", { createObjectURL: () => "blob:" + ++number, revokeObjectURL: vi.fn() });
  vi.mocked(developRaw).mockResolvedValue(new Blob());
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("never invokes an engine just by opening, keeps results separate and revokes both on exit", async () => {
  await mount(["alcedo", "darktable"]);
  expect(button("darktable").getAttribute("aria-pressed")).toBe("true");
  expect(developRaw).not.toHaveBeenCalled();
  await click("生成预览");
  expect(developRaw).toHaveBeenCalledWith(13, expect.objectContaining({ engine: "darktable", output: "preview" }));
  expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ url: "blob:1" }));
  await click("Alcedo Studio");
  expect(show).toHaveBeenLastCalledWith(null);
  await click("生成全尺寸 JPEG");
  expect(developRaw).toHaveBeenLastCalledWith(13, expect.objectContaining({ engine: "alcedo", output: "full" }));
  expect(host.querySelector("a")?.download).toBe("TEST-alcedo.jpg");
  await click("darktable");
  expect(host.querySelector("a")).toBeNull();
  expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ url: "blob:1" }));
  await click("查看图库预览");
  expect(show).toHaveBeenLastCalledWith(null);
  await act(() => root.render(null));
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
});

it("respects Alcedo-only setup, prevents double submission and marks an old image after adjustment", async () => {
  await mount(["alcedo"]);
  expect(button("darktable").disabled).toBe(true);
  await act(() => { button("生成全尺寸 JPEG").click(); button("生成全尺寸 JPEG").click(); });
  expect(developRaw).toHaveBeenCalledTimes(1);
  const slider = host.querySelector("input")!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "1");
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.textContent).toContain("尚未更新");
  expect(host.querySelector("a")).toBeNull();
  vi.mocked(developRaw).mockRejectedValueOnce(new Error("显影超时"));
  await click("生成预览");
  expect(host.querySelector("[role=alert]")?.textContent).toBe("显影超时");
  expect(developRaw).toHaveBeenCalledTimes(2);
  await click("重置参数");
  expect(host.querySelector("a")?.download).toBe("TEST-alcedo.jpg");
});

it("leaves the workbench optional with neither tool configured", async () => {
  await mount([]);
  expect(host.textContent).toContain("未配置");
  expect(host.querySelector("button")).toBeNull();
  expect(developRaw).not.toHaveBeenCalled();
});

it("does not guess a source for duplicate RAW roles", async () => {
  await mount(["darktable"], 2);
  expect(host.textContent).toContain("多份 RAW");
  expect(getJson).not.toHaveBeenCalled();
});
