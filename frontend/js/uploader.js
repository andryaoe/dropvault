import { DEFAULT_CONFIG, getApiBaseUrl } from "./config.js";
import { getAuthToken } from "./api.js";

export function validateFile(file) {
  if (!file) return "No file selected.";
  if (file.size <= 0) return "File is empty.";
  if (file.size > DEFAULT_CONFIG.MAX_FILE_SIZE) return "File exceeds 5 GB limit.";
  return null;
}

export async function generateThumbnailBlob(file) {
  const isSvg = file.type === "image/svg+xml" || /\.svg$/i.test(file.name);
  if (file.type.startsWith("image/") || isSvg) {
    return new Promise((resolve) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        try {
          const canvas = document.createElement("canvas");
          const w = img.naturalWidth || img.width || 480;
          const h = img.naturalHeight || img.height || 270;
          const maxW = 480;
          const scale = Math.min(1, maxW / w);
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((blob) => {
            URL.revokeObjectURL(url);
            resolve(blob);
          }, "image/jpeg", 0.82);
        } catch {
          URL.revokeObjectURL(url);
          resolve(null);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  }

  if (!file.type.startsWith("video/") && !/\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name)) {
    return null;
  }

  return new Promise((resolve) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(file);
    let done = false;

    const cleanup = (result) => {
      if (done) return;
      done = true;
      URL.revokeObjectURL(url);
      video.remove();
      resolve(result);
    };

    const timer = setTimeout(() => cleanup(null), 6000);
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    video.src = url;

    video.onloadeddata = () => {
      video.currentTime = Math.min(1, (video.duration || 2) / 2);
    };

    video.onseeked = () => {
      clearTimeout(timer);
      try {
        const canvas = document.createElement("canvas");
        const maxW = 480;
        const scale = Math.min(1, maxW / (video.videoWidth || maxW));
        canvas.width = Math.round((video.videoWidth || 480) * scale);
        canvas.height = Math.round((video.videoHeight || 270) * scale);
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => cleanup(blob), "image/jpeg", 0.78);
      } catch {
        cleanup(null);
      }
    };

    video.onerror = () => {
      clearTimeout(timer);
      cleanup(null);
    };
  });
}

function xhrSend({ method, url, headers = {}, body = null, onProgress, registerXhr }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    if (registerXhr) registerXhr(xhr);
    xhr.open(method, url, true);

    Object.entries(headers).forEach(([k, v]) => xhr.setRequestHeader(k, v));

    if (xhr.upload && onProgress) {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded, e.total);
      };
    }

    xhr.onload = () => {
      let parsed = null;
      try { parsed = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(parsed);
      } else {
        reject(new Error(parsed?.error || `HTTP ${xhr.status}`));
      }
    };

    xhr.onerror = () => reject(new Error("Network error during upload"));
    xhr.onabort = () => reject(new DOMException("Upload aborted", "AbortError"));
    xhr.send(body);
  });
}

export class VideoUploader {
  constructor() {
    this.aborted = false;
    this.activeXhr = null;
    this.multipartSession = null;
  }

  async abort() {
    this.aborted = true;
    if (this.activeXhr) this.activeXhr.abort();
    if (this.multipartSession) {
      const { id, uploadId } = this.multipartSession;
      this.multipartSession = null;
      try {
        await fetch(`${getApiBaseUrl()}/api/upload/abort`, {
          method: "DELETE",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${getAuthToken()}`
          },
          body: JSON.stringify({ id, uploadId })
        });
      } catch {}
    }
  }

  async upload(file, onProgress) {
    this.aborted = false;
    this.multipartSession = null;
    const baseUrl = getApiBaseUrl();
    const token = getAuthToken();
    const startedAt = Date.now();

    const thumbBlob = await generateThumbnailBlob(file);
    const hasThumb = Boolean(thumbBlob);
    const mimeType = file.type || (/\.svg$/i.test(file.name) ? "image/svg+xml" : "application/octet-stream");

    const report = (loaded) => {
      const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
      const speedBps = loaded / elapsedSec;
      const percent = Math.min(100, Math.round((loaded / file.size) * 100));
      onProgress({ loaded, total: file.size, percent, speedBps });
    };

    let createdFile = null;

    if (file.size <= DEFAULT_CONFIG.MULTIPART_THRESHOLD) {
      const res = await xhrSend({
        method: "PUT",
        url: `${baseUrl}/api/videos/upload`,
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": mimeType,
          "X-File-Name": encodeURIComponent(file.name),
          "X-File-Type": mimeType,
          "X-Has-Thumb": String(hasThumb)
        },
        body: file,
        registerXhr: (x) => { this.activeXhr = x; },
        onProgress: (loaded) => report(loaded)
      });
      createdFile = res.video;
    } else {
      const createRes = await fetch(`${baseUrl}/api/upload/create`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`
        },
        body: JSON.stringify({
          filename: file.name,
          contentType: mimeType,
          size: file.size,
          hasThumb
        })
      });
      const createJson = await createRes.json();
      if (!createRes.ok) throw new Error(createJson.error || "Failed to initiate upload");

      const { id, uploadId } = createJson;
      this.multipartSession = { id, uploadId };

      const chunkSize = DEFAULT_CONFIG.CHUNK_SIZE;
      const totalParts = Math.ceil(file.size / chunkSize);
      const parts = [];
      let completedBytes = 0;

      for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
        if (this.aborted) throw new DOMException("Upload aborted", "AbortError");
        const start = (partNumber - 1) * chunkSize;
        const end = Math.min(start + chunkSize, file.size);
        const chunk = file.slice(start, end);

        let partResult = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            partResult = await xhrSend({
              method: "PUT",
              url: `${baseUrl}/api/upload/part?id=${encodeURIComponent(id)}&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`,
              headers: {
                "Authorization": `Bearer ${token}`,
                "Content-Type": "application/octet-stream"
              },
              body: chunk,
              registerXhr: (x) => { this.activeXhr = x; },
              onProgress: (chunkLoaded) => report(completedBytes + chunkLoaded)
            });
            break;
          } catch (err) {
            if (this.aborted || err.name === "AbortError" || attempt === 3) throw err;
            await new Promise((r) => setTimeout(r, attempt * 1000));
          }
        }

        completedBytes += chunk.size;
        report(completedBytes);
        parts.push({ partNumber: partResult.partNumber, etag: partResult.etag });
      }

      const completeRes = await fetch(`${baseUrl}/api/upload/complete`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`
        },
        body: JSON.stringify({ id, uploadId, parts })
      });
      const completeJson = await completeRes.json();
      if (!completeRes.ok) throw new Error(completeJson.error || "Failed to complete upload");

      this.multipartSession = null;
      createdFile = completeJson.video;
    }

    if (thumbBlob && createdFile?.id) {
      try {
        await fetch(`${baseUrl}/api/videos/${encodeURIComponent(createdFile.id)}/thumb`, {
          method: "PUT",
          headers: {
            "Authorization": `Bearer ${token}`,
            "Content-Type": "image/jpeg"
          },
          body: thumbBlob
        });
      } catch {}
    }

    return createdFile;
  }
}
