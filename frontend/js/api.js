import { getApiBaseUrl } from "./config.js";

const TOKEN_KEY = "dropvault_admin_token";

export function getAuthToken() {
  return sessionStorage.getItem(TOKEN_KEY) || "";
}

export function setAuthToken(token) {
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  else sessionStorage.removeItem(TOKEN_KEY);
}

export async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const token = getAuthToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);

  const res = await fetch(`${getApiBaseUrl()}${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function loginAdmin(password) {
  const data = await apiFetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password })
  });
  setAuthToken(data.token);
  return data.token;
}

export async function verifySession() {
  if (!getAuthToken()) return false;
  try {
    await apiFetch("/api/auth/verify");
    return true;
  } catch {
    setAuthToken("");
    return false;
  }
}

export const fetchVideos = () => apiFetch("/api/videos");
export const deleteVideoById = (id) => apiFetch(`/api/videos/${encodeURIComponent(id)}`, { method: "DELETE" });
