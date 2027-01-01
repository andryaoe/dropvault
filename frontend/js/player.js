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

export function getKindIcon(kind) {
  if (kind === "video") return "🎬";
  if (kind === "image") return "🖼️";
  if (kind === "audio") return "🎵";
  if (kind === "document") return "📄";
  return "📦";
}

export function buildShareUrl(id) {
  const url = new URL(window.location.href);
  url.search = `?v=${encodeURIComponent(id)}`;
  url.hash = "";
  return url.toString();
}

// The canonical collection share link is served by the Worker so it carries
// per-collection Open Graph tags for link previews.
export function buildCollectionShareUrl(slug) {
  return `${getApiBaseUrl()}/c/${encodeURIComponent(slug)}`;
}

// Same collection rendered by this GitHub Pages frontend.
export function buildCollectionPageUrl(slug) {
  const url = new URL(window.location.href);
  url.search = `?c=${encodeURIComponent(slug)}`;
  url.hash = "";
  return url.toString();
}

export function getKindLabel(kind) {
  if (kind === "video") return "Video";
  if (kind === "image") return "Image";
  if (kind === "audio") return "Audio";
  if (kind === "document") return "Document";
  return "File";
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

function resetPreviewElements() {
  const videoEl = document.getElementById("main-player");
  const imgEl = document.getElementById("image-preview");
  const audioWrap = document.getElementById("audio-wrap");
  const audioEl = document.getElementById("audio-preview");
  const pdfEl = document.getElementById("pdf-preview");
  const textEl = document.getElementById("text-preview");
  const fallbackEl = document.getElementById("file-fallback-preview");

  videoEl.pause();
  videoEl.removeAttribute("src");
  audioEl.pause();
  audioEl.removeAttribute("src");
  imgEl.removeAttribute("src");
  pdfEl.removeAttribute("src");
  textEl.textContent = "";

  [videoEl, imgEl, audioWrap, pdfEl, textEl, fallbackEl].forEach((el) => el.classList.add("hidden"));
}

export async function loadWatchView(fileId, { onCopy, onToast }) {
  const titleEl = document.getElementById("watch-title");
  const detailsEl = document.getElementById("watch-details");
  const dlBtn = document.getElementById("watch-download-btn");
  const copyBtn = document.getElementById("watch-copy-btn");
  const directBtn = document.getElementById("watch-direct-btn");

  resetPreviewElements();
  titleEl.textContent = "Loading file...";
  detailsEl.textContent = "Fetching metadata...";

  const res = await fetch(`${getApiBaseUrl()}/api/videos/${encodeURIComponent(fileId)}/meta`);
  const data = await res.json();
  if (!res.ok || !data.video) {
    titleEl.textContent = "File not found";
    detailsEl.textContent = data.error || "This file may have been deleted.";
    onToast(detailsEl.textContent, "error");
    return;
  }

  const f = data.video;
  const streamUrl = getStreamUrl(f.id);
  const mime = (f.mimeType || "").toLowerCase();
  const name = (f.filename || "").toLowerCase();

  titleEl.textContent = f.filename;
  detailsEl.textContent = `${formatBytes(f.size)} • ${f.mimeType || "file"} • Uploaded ${formatDate(f.uploadedAt)}`;
  dlBtn.href = getDownloadUrl(f.id);
  dlBtn.setAttribute("download", f.filename);

  copyBtn.onclick = () => onCopy(buildShareUrl(f.id));
  directBtn.onclick = () => onCopy(streamUrl);

  if (f.kind === "video") {
    const videoEl = document.getElementById("main-player");
    videoEl.src = streamUrl;
    videoEl.classList.remove("hidden");
  } else if (f.kind === "image" || name.endsWith(".svg")) {
    const imgEl = document.getElementById("image-preview");
    imgEl.src = streamUrl;
    imgEl.classList.remove("hidden");
  } else if (f.kind === "audio") {
    const audioWrap = document.getElementById("audio-wrap");
    const audioEl = document.getElementById("audio-preview");
    audioEl.src = streamUrl;
    audioWrap.classList.remove("hidden");
  } else if (mime === "application/pdf" || name.endsWith(".pdf")) {
    const pdfEl = document.getElementById("pdf-preview");
    pdfEl.src = streamUrl;
    pdfEl.classList.remove("hidden");
  } else if (
    (mime.startsWith("text/") && mime !== "text/html") ||
    mime === "application/json" ||
    /\.(txt|md|json|csv|log)$/.test(name)
  ) {
    const textEl = document.getElementById("text-preview");
    textEl.textContent = "Loading text preview...";
    textEl.classList.remove("hidden");
    try {
      const txtRes = await fetch(streamUrl);
      const text = await txtRes.text();
      textEl.textContent = text.slice(0, 200000) + (text.length > 200000 ? "\n\n... (truncated for preview, download original for full file)" : "");
    } catch {
      textEl.textContent = "Could not load inline text preview. Use Download Original.";
    }
  } else {
    document.getElementById("file-fallback-icon").textContent = getKindIcon(f.kind);
    document.getElementById("file-fallback-name").textContent = `${f.filename} (${formatBytes(f.size)}) — Click "Download Original" below.`;
    document.getElementById("file-fallback-preview").classList.remove("hidden");
  }
}
