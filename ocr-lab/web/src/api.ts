export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function token(): string {
  return localStorage.getItem("ocrLabToken") ?? "";
}

export function setToken(value: string): void {
  if (value) localStorage.setItem("ocrLabToken", value);
  else localStorage.removeItem("ocrLabToken");
}

export async function api<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  const auth = token();
  if (auth) headers.set("Authorization", `Bearer ${auth}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(path, { ...init, headers });
  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = text;
  }
  if (!response.ok) {
    const message =
      payload && typeof payload === "object" && "error" in payload
        ? String((payload as { error: unknown }).error)
        : `HTTP ${response.status}`;
    throw new ApiError(response.status, message);
  }
  return payload as T;
}

export function post<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: "POST", body: JSON.stringify(body) });
}

export function downloadUrl(path: string): string {
  const auth = token();
  if (!auth) return path;
  // Downloads cannot attach headers from an <a>. The server also accepts the
  // token as a query parameter; it is loopback-only and short-lived in a tab.
  return `${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(auth)}`;
}
