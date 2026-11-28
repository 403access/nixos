import { useCallback, useEffect, useMemo, useState } from "react";

export interface Route {
  path: string;
  segments: string[];
  query: URLSearchParams;
}

function parseHash(): Route {
  const raw = window.location.hash.replace(/^#/, "") || "/";
  const [pathPart, queryPart] = raw.split("?", 2);
  const path = pathPart || "/";
  return {
    path,
    segments: path.split("/").filter(Boolean),
    query: new URLSearchParams(queryPart ?? ""),
  };
}

export function navigate(to: string): void {
  window.location.hash = to.startsWith("#") ? to : `#${to}`;
}

export function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash());
  useEffect(() => {
    const update = () => setRoute(parseHash());
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return route;
}

export interface AsyncState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

export function useAsync<T>(
  load: () => Promise<T>,
  deps: unknown[],
  options: { pollMs?: number; enabled?: boolean } = {},
): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(options.enabled !== false);
  const [tick, setTick] = useState(0);
  const enabled = options.enabled !== false;

  const run = useCallback(async () => {
    if (!enabled) return;
    try {
      const value = await load();
      setData(value);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, tick, ...deps]);

  useEffect(() => {
    let cancelled = false;
    if (!enabled) return;
    setLoading((current) => current || data === null);
    void run().then(() => {
      if (cancelled) return;
    });
    return () => {
      cancelled = true;
    };
  }, [run, enabled]);

  useEffect(() => {
    if (!options.pollMs || !enabled) return;
    const timer = window.setInterval(() => {
      void run();
    }, options.pollMs);
    return () => window.clearInterval(timer);
  }, [options.pollMs, run, enabled]);

  return {
    data,
    error,
    loading,
    reload: () => {
      setLoading(true);
      setTick((value) => value + 1);
    },
  };
}

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title ? `${title} · OCR Lab` : "OCR Lab";
  }, [title]);
}

export function useSelection(initial: number[] = []) {
  const [selected, setSelected] = useState<Set<number>>(() => new Set(initial));
  const toggle = useCallback((id: number) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const clear = useCallback(() => setSelected(new Set()), []);
  const all = useCallback((ids: number[]) => setSelected(new Set(ids)), []);
  return useMemo(
    () => ({
      selected,
      toggle,
      clear,
      all,
      array: [...selected],
      has: (id: number) => selected.has(id),
    }),
    [selected, toggle, clear, all],
  );
}
