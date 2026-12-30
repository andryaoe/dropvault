import { getApiBaseUrl } from "./config.js";

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

export function formatDate(iso) {
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      year: "numeric", month: "short", day: "numeric"
    });
  } catch {
    return iso || "";
  }
}

export function buildShareUrl(id) {
  const url = new URL(window.location.href);
  url.search = `?v=${encodeURIComponent(id)}`;
  url.hash = "";
  return url.toString();
}

export function getStreamUrl(id) {
  return `${getApiBaseUrl()}/api/videos/${encodeURIComponent(id)}/stream`;
}

export function getDownloadUrl(id) {
  return `${getApiBaseUrl()}/api/videos/${encodeURIComponent(id)}/download`;
}

export function getThumbUrl(id) {
  return `${getApiBaseUrl()}/api/videos/${encodeURIComponent(id)}/thumb`;
}

export async function loadWatchView(videoId, { onCopy, onToast }) {
  const videoEl = document.getElementById("main-player");
  const titleEl = document.getElementById("watch-title");
  const detailsEl = document.getElementById("watch-details");
  const dlBtn = document.getElementById("watch-download-btn");
  const copyBtn = document.getElementById("watch-copy-btn");

  titleEl.textContent = "Loading video...";
  detailsEl.textContent = "Fetching metadata...";
  videoEl.removeAttribute("src");

  const res = await fetch(`${getApiBaseUrl()}/api/videos/${encodeURIComponent(videoId)}/meta`);
  const data = await res.json();
  if (!res.ok || !data.video) {
    titleEl.textContent = "Video not found";
    detailsEl.textContent = data.error || "This video may have been deleted.";
    onToast(detailsEl.textContent, "error");
    return;
  }

  const v = data.video;
  titleEl.textContent = v.filename;
  detailsEl.textContent = `${formatBytes(v.size)} • Uploaded ${formatDate(v.uploadedAt)}`;
  videoEl.src = getStreamUrl(v.id);
  dlBtn.href = getDownloadUrl(v.id);
  dlBtn.setAttribute("download", v.filename);

  copyBtn.onclick = () => onCopy(buildShareUrl(v.id));
}
