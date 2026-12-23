import type { LibraryQuery } from "./features/library/types";

let sessionToken: Promise<string> | null = null;

function isWrite(options: RequestInit): boolean {
  const method = (options.method ?? "GET").toUpperCase();
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

function loadSessionToken(force = false): Promise<string> {
  if (force) sessionToken = null;
  sessionToken ??= fetch("/api/session", { cache: "no-store" })
    .then(async (response) => {
      if (!response.ok) throw new Error(`无法建立本地会话：${response.status}`);
      return (await response.json() as { token: string }).token;
    })
    .catch((reason) => {
      sessionToken = null;
      throw reason;
    });
  return sessionToken;
}

async function sessionOptions(options: RequestInit, forceToken = false): Promise<RequestInit> {
  const headers = new Headers(options.headers);
  headers.set("X-Tangerine-Session", await loadSessionToken(forceToken));
  return { ...options, headers };
}

async function request(url: string, options?: RequestInit, privateRead = false): Promise<Response> {
  const requestOptions = options ?? {};
  const authenticated = privateRead || isWrite(requestOptions);
  let response = await fetch(url, authenticated ? await sessionOptions(requestOptions) : requestOptions);
  if (response.status === 403 && authenticated) {
    const body = await response.clone().json().catch(() => ({})) as { detail?: string };
    if (body.detail === "Invalid session token") {
      response = await fetch(url, await sessionOptions(requestOptions, true));
    }
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const detail = body?.detail;
    const message = typeof detail === "string" ? detail : Array.isArray(detail)
      ? detail.map((item) => {
        const field = Array.isArray(item?.loc) ? item.loc.filter((part: unknown) => part !== "body").join(".") : "";
        return typeof item?.msg === "string" ? `${field ? `${field}：` : ""}${item.msg}` : "参数不符合要求";
      }).join("；") : null;
    throw new Error(message || `请求失败：${response.status}`);
  }
  return response;
}

export async function readOriginalJpeg(id: number, signal: AbortSignal): Promise<Blob> {
  const response = await request(`/api/captures/${id}/original.jpg`, { cache: "no-store", signal }, true);
  if (response.headers.get("content-type") !== "image/jpeg") throw new Error("未收到原尺寸 JPG");
  return response.blob();
}

export async function getJson<T>(url: string, options?: RequestInit): Promise<T> {
  return (await request(url, options)).json() as Promise<T>;
}

export function rawUrl(captureId: number, source?: string) {
  return `/api/exports/raw-development?capture_id=${captureId}` + (source ? "&source_key=" + source : "");
}

export async function developRaw(captureId: number, body: object, source?: string): Promise<Blob> {
  const response = await request(rawUrl(captureId, source), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (response.headers.get("content-type") !== "image/jpeg") throw new Error("未收到 JPEG，请检查服务版本");
  return response.blob();
}

export async function exportDeveloped(ids: string[], format: "zip" | "jpeg" = "zip") {
  const response = await request("/api/exports/developed", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids, format }),
  });
  if (response.headers.get("content-type") !== (format === "zip" ? "application/zip" : "image/jpeg"))
    throw new Error("未收到预期格式的成片，请核对导出记录");
  return response.blob();
}

export function libraryCapturesUrl(query: LibraryQuery, offset: number) {
  const parameters = new URLSearchParams({
    limit: String(query.pageSize), offset: String(offset), sort: query.sort,
  });
  if (query.albumId === "__unassigned__") parameters.set("unassigned", "true");
  else if (query.albumId.startsWith("set:")) parameters.set("collection_id", query.albumId.slice(4));
  else if (query.albumId) parameters.set("album_id", query.albumId);
  const filters: Array<[string, string]> = [
    ["category", query.category], ["camera_model", query.camera],
    ["lens_model", query.lens], ["rating", query.rating],
    ["selection", query.selection], ["quality", query.quality],
    ["tag_subject", query.tagSubject], ["tag_status", query.tagStatus],
    ["tag_problem", query.tagProblem], ["tag_location", query.tagLocation],
    ["selection_reason", query.selectionReason], ["model_problem", query.modelProblem],
    ["review_condition", query.reviewCondition], ["date_from", query.dateFrom],
    ["date_to", query.dateTo],
  ];
  for (const [name, value] of filters) if (value) parameters.set(name, value);
  if (query.search.trim()) parameters.set("search", query.search.trim());
  if (query.albumId && query.collapseGroups) parameters.set("collapse_groups", "true");
  return `/api/library/captures?${parameters}`;
}

export function similarityGroupsUrl(
  limit: number,
  offset: number,
  reviewFilter: "all" | "pending" | "completed" | "adjusted",
  albumId: string,
  confidenceFilter: "all" | "high" | "medium" | "low" = "all",
  ageFilter: "all" | "recent" | "month" | "older" = "all",
) {
  const parameters = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
    review_filter: reviewFilter,
    confidence_filter: confidenceFilter,
    age_filter: ageFilter,
  });
  if (albumId) parameters.set("album_id", albumId);
  return `/api/similarity-groups?${parameters}`;
}
