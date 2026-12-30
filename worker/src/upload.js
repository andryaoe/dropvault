import { jsonResponse, errorResponse } from "./cors.js";

const ALLOWED_MIME_PREFIX = "video/";
const ALLOWED_EXT = [".mp4", ".mov", ".webm", ".mkv", ".m4v"];
const MAX_VIDEO_BYTES = 5 * 1024 * 1024 * 1024;

function isValidVideo(filename, mimeType) {
  const lower = (filename || "").toLowerCase();
  const extOk = ALLOWED_EXT.some((ext) => lower.endsWith(ext));
  const mimeOk = typeof mimeType === "string" && mimeType.startsWith(ALLOWED_MIME_PREFIX);
  return extOk || mimeOk;
}

export function formatVideoObject(obj) {
  const meta = obj.customMetadata || {};
  return {
    id: meta.id || obj.key.replace(/^videos\//, ""),
    filename: meta.originalName || obj.key.replace(/^videos\//, ""),
    size: Number(meta.size || obj.size || 0),
    mimeType: meta.mimeType || obj.httpMetadata?.contentType || "video/mp4",
    uploadedAt: meta.uploadedAt || (obj.uploaded ? obj.uploaded.toISOString() : new Date().toISOString()),
    hasThumb: meta.hasThumb === "true"
  };
}

export async function handleSingleUpload(request, env) {
  const rawName = request.headers.get("X-File-Name");
  const filename = rawName ? decodeURIComponent(rawName) : `video-${Date.now()}.mp4`;
  const mimeType = request.headers.get("X-File-Type") || "video/mp4";
  const hasThumb = request.headers.get("X-Has-Thumb") === "true";
  const contentLength = Number(request.headers.get("Content-Length") || 0);

  if (!isValidVideo(filename, mimeType)) {
    return errorResponse("Unsupported video format", 400, request, env);
  }
  if (!request.body || contentLength > MAX_VIDEO_BYTES) {
    return errorResponse("Invalid or oversized upload", 400, request, env);
  }

  const id = crypto.randomUUID();
  const key = `videos/${id}`;
  const uploadedAt = new Date().toISOString();

  const obj = await env.VIDEOS_BUCKET.put(key, request.body, {
    httpMetadata: { contentType: mimeType },
    customMetadata: {
      id,
      originalName: filename,
      size: String(contentLength),
      mimeType,
      uploadedAt,
      hasThumb: hasThumb ? "true" : "false"
    }
  });

  return jsonResponse({ video: formatVideoObject(obj) }, 201, request, env);
}

export async function handleMultipartCreate(request, env) {
  const body = await request.json();
  const { filename, contentType, size, hasThumb } = body || {};

  if (!filename || !isValidVideo(filename, contentType)) {
    return errorResponse("Unsupported video format", 400, request, env);
  }
  if (!size || size <= 0 || size > MAX_VIDEO_BYTES) {
    return errorResponse("Invalid file size (max 5 GB)", 400, request, env);
  }

  const id = crypto.randomUUID();
  const key = `videos/${id}`;
  const uploadedAt = new Date().toISOString();

  const mpu = await env.VIDEOS_BUCKET.createMultipartUpload(key, {
    httpMetadata: { contentType: contentType || "video/mp4" },
    customMetadata: {
      id,
      originalName: filename,
      size: String(size),
      mimeType: contentType || "video/mp4",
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
