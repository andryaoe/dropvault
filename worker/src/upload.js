import { jsonResponse, errorResponse } from "./cors.js";

const MAX_FILE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB

export function detectFileKind(filename = "", mimeType = "") {
  const mime = (mimeType || "").toLowerCase();
  const name = (filename || "").toLowerCase();

  if (mime.startsWith("video/") || /\.(mp4|mov|webm|mkv|m4v|avi)$/.test(name)) return "video";
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|avif|svg)$/.test(name)) return "image";
  if (mime.startsWith("audio/") || /\.(mp3|wav|ogg|m4a|flac|aac)$/.test(name)) return "audio";
  if (
    mime === "application/pdf" ||
    mime.startsWith("text/") ||
    mime === "application/json" ||
    /\.(pdf|txt|md|json|csv|log|doc|docx|xls|xlsx|ppt|pptx)$/.test(name)
  ) {
    return "document";
  }
  return "other";
}

export function formatVideoObject(obj) {
  const meta = obj.customMetadata || {};
  const filename = meta.originalName || obj.key.replace(/^videos\//, "");
  const mimeType = meta.mimeType || obj.httpMetadata?.contentType || "application/octet-stream";
  return {
    id: meta.id || obj.key.replace(/^videos\//, ""),
    filename,
    size: Number(obj.size || meta.size || 0),
    mimeType,
    kind: meta.kind || detectFileKind(filename, mimeType),
    uploadedAt: meta.uploadedAt || (obj.uploaded ? obj.uploaded.toISOString() : new Date().toISOString()),
    hasThumb: meta.hasThumb === "true"
  };
}

export async function handleSingleUpload(request, env) {
  const rawName = request.headers.get("X-File-Name");
  const filename = rawName ? decodeURIComponent(rawName) : `file-${Date.now()}`;
  const mimeType = request.headers.get("X-File-Type") || "application/octet-stream";
  const hasThumb = request.headers.get("X-Has-Thumb") === "true";
  const contentLength = Number(request.headers.get("Content-Length") || 0);

  if (!request.body || contentLength > MAX_FILE_BYTES) {
    return errorResponse("Invalid or oversized upload (max 5 GB)", 400, request, env);
  }

  const id = crypto.randomUUID();
  const key = `videos/${id}`;
  const uploadedAt = new Date().toISOString();
  const kind = detectFileKind(filename, mimeType);

  const obj = await env.VIDEOS_BUCKET.put(key, request.body, {
    httpMetadata: { contentType: mimeType },
    customMetadata: {
      id,
      originalName: filename,
      size: String(contentLength),
      mimeType,
      kind,
      uploadedAt,
      hasThumb: hasThumb ? "true" : "false"
    }
  });

  return jsonResponse({ video: formatVideoObject(obj) }, 201, request, env);
}

export async function handleMultipartCreate(request, env) {
  const body = await request.json();
  const { filename, contentType, size, hasThumb } = body || {};

  if (!filename) {
    return errorResponse("Filename is required", 400, request, env);
  }
  if (!size || size <= 0 || size > MAX_FILE_BYTES) {
    return errorResponse("Invalid file size (max 5 GB)", 400, request, env);
  }

  const id = crypto.randomUUID();
  const key = `videos/${id}`;
  const uploadedAt = new Date().toISOString();
  const mimeType = contentType || "application/octet-stream";
  const kind = detectFileKind(filename, mimeType);

  const mpu = await env.VIDEOS_BUCKET.createMultipartUpload(key, {
    httpMetadata: { contentType: mimeType },
    customMetadata: {
      id,
      originalName: filename,
      size: String(size),
      mimeType,
      kind,
      uploadedAt,
      hasThumb: hasThumb ? "true" : "false"
    }
  });

  return jsonResponse({ id, key, uploadId: mpu.uploadId }, 200, request, env);
}

export async function handleMultipartPart(request, env, url) {
  const id = url.searchParams.get("id");
  const uploadId = url.searchParams.get("uploadId");
  const partNumber = Number(url.searchParams.get("partNumber"));

  if (!id || !uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return errorResponse("Missing or invalid multipart parameters", 400, request, env);
  }
  if (!request.body) {
    return errorResponse("Empty chunk body", 400, request, env);
  }

  const mpu = env.VIDEOS_BUCKET.resumeMultipartUpload(`videos/${id}`, uploadId);
  const uploadedPart = await mpu.uploadPart(partNumber, request.body);

  return jsonResponse({ partNumber: uploadedPart.partNumber, etag: uploadedPart.etag }, 200, request, env);
}

export async function handleMultipartComplete(request, env) {
  const body = await request.json();
  const { id, uploadId, parts } = body || {};

  if (!id || !uploadId || !Array.isArray(parts) || parts.length === 0) {
    return errorResponse("Invalid completion payload", 400, request, env);
  }

  const mpu = env.VIDEOS_BUCKET.resumeMultipartUpload(`videos/${id}`, uploadId);
  await mpu.complete(parts);

  const head = await env.VIDEOS_BUCKET.head(`videos/${id}`);
  if (!head) {
    return errorResponse("Completed object not found", 500, request, env);
  }

  return jsonResponse({ video: formatVideoObject(head) }, 201, request, env);
}

export async function handleMultipartAbort(request, env) {
  const body = await request.json();
  const { id, uploadId } = body || {};
  if (!id || !uploadId) {
    return errorResponse("Missing id or uploadId", 400, request, env);
  }
  const mpu = env.VIDEOS_BUCKET.resumeMultipartUpload(`videos/${id}`, uploadId);
  await mpu.abort();
  return jsonResponse({ aborted: true }, 200, request, env);
}

export async function handleThumbUpload(request, env, id) {
  if (!request.body) {
    return errorResponse("Missing thumbnail body", 400, request, env);
  }
  await env.VIDEOS_BUCKET.put(`thumbs/${id}.jpg`, request.body, {
    httpMetadata: { contentType: "image/jpeg" }
  });
  return jsonResponse({ ok: true }, 200, request, env);
}
