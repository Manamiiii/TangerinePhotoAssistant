import { useEffect, useRef, useState } from "react";
import { getJson } from "../../api";

export function useRead<T>(url: string, revision: string, paused = false) {
  const [state, setState] = useState<{ url: string; data?: T; error?: string }>({ url: "" });
  const loaded = useRef("");
  useEffect(() => {
    const key = url + ":" + revision;
    if (paused || loaded.current === key) return;
    const controller = new AbortController();
    if (url) getJson<T>(url, { signal: controller.signal, cache: "no-store" }).then(data => {
      if (!controller.signal.aborted) {
        loaded.current = key;
        setState({ url, data });
      }
    }).catch((error: Error) => {
      if (controller.signal.aborted) return;
      loaded.current = "";
      setState(old => ({
        url, data: old.url === url ? old.data : undefined, error: error.message,
      }));
    });
    return () => controller.abort();
  }, [url, revision, paused]);
  return state.url === url ? state : { url };
}
