export const DEFAULT_CONFIG = {
  API_BASE_URL: "https://dropvault-api.andryaoe.workers.dev",
  FREE_TIER_BYTES: 10 * 1024 * 1024 * 1024,
  MULTIPART_THRESHOLD: 15 * 1024 * 1024,
  CHUNK_SIZE: 10 * 1024 * 1024,
  MAX_FILE_SIZE: 5 * 1024 * 1024 * 1024
};

export function getApiBaseUrl() {
  const saved = localStorage.getItem("dropvault_api_url");
  return (saved || DEFAULT_CONFIG.API_BASE_URL).replace(/\/+$/, "");
}

export function setApiBaseUrl(url) {
  localStorage.setItem("dropvault_api_url", url.trim().replace(/\/+$/, ""));
}
