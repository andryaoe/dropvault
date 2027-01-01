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

// Collections: one share link for many files. Management calls require the
// admin token (attached by apiFetch); the public read works for guests and
// only returns published collections.
export const fetchCollections = () => apiFetch("/api/collections");

export const createCollection = (payload) => apiFetch("/api/collections", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(payload)
});

export const updateCollection = (slug, payload) => apiFetch(`/api/collections/${encodeURIComponent(slug)}`, {
  method: "PUT",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(payload)
});

export const deleteCollection = (slug) => apiFetch(`/api/collections/${encodeURIComponent(slug)}`, {
  method: "DELETE"
});

export async function fetchPublicCollection(slug, password = "") {
  const headers = {};
  if (password) headers["X-Collection-Password"] = password;
  const res = await fetch(`${getApiBaseUrl()}/api/collections/${encodeURIComponent(slug)}`, { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.passwordRequired = Boolean(data.passwordRequired);
    throw err;
  }
  return data.collection;
}
