import { getCorsHeaders, jsonResponse, errorResponse } from "./cors.js";
import { formatVideoObject } from "./upload.js";

const SAFE_INLINE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
  "application/pdf",
  "application/json",
  "text/plain",
  "text/markdown",
  "text/csv"
]);

function getSafeInlineHeaders(obj) {
  const originalName = obj.customMetadata?.originalName || "download.bin";
  const lowerName = originalName.toLowerCase();
  let rawMime = (obj.httpMetadata?.contentType || obj.customMetadata?.mimeType || "application/octet-stream").toLowerCase();

  if (lowerName.endsWith(".svg")) {
    rawMime = "image/svg+xml";
  }

  if (rawMime === "image/svg+xml") {
    return {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      "X-Content-Type-Options": "nosniff"
    };
  }

  const isMedia = rawMime.startsWith("video/") || rawMime.startsWith("audio/");
  if (isMedia || SAFE_INLINE_MIMES.has(rawMime)) {
    return {
      "Content-Type": rawMime,
      "X-Content-Type-Options": "nosniff"
    };
  }

  const asciiFallback = originalName.replace(/[^\w.\- ]+/g, "_");
  return {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${asciiFallback}"`,
    "X-Content-Type-Options": "nosniff"
  };
}

function parseByteRange(rangeHeader, totalSize) {
  const match = /^bytes=(\d*)-(\d*)$/.exec((rangeHeader || "").trim());
  if (!match) return null;

  const [, startStr, endStr] = match;
  if (startStr === "" && endStr === "") return null;

  let start;
  let end;
  if (startStr === "") {
    const suffixLen = Number(endStr);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return null;
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Math.min(Number(endStr), totalSize - 1) : totalSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return { invalid: true };
  }
  return { offset: start, length: end - start + 1, end };
}

export async function handleVideoMeta(request, env, id) {
  const head = await env.VIDEOS_BUCKET.head(`videos/${id}`);
  if (!head) return errorResponse("File not found", 404, request, env);
  return jsonResponse({ video: formatVideoObject(head) }, 200, request, env);
}

export async function handleVideoStream(request, env, id) {
  const key = `videos/${id}`;
  const cors = getCorsHeaders(request, env);
  const rangeHeader = request.headers.get("Range");

  if (!rangeHeader) {
    const obj = await env.VIDEOS_BUCKET.get(key);
    if (!obj) return errorResponse("File not found", 404, request, env);

    return new Response(obj.body, {
      status: 200,
      headers: {
        ...cors,
        ...getSafeInlineHeaders(obj),
        "Content-Length": String(obj.size),
        "Accept-Ranges": "bytes",
        "ETag": obj.httpEtag,
        "Cache-Control": "public, max-age=3600"
      }
    });
  }

  const head = await env.VIDEOS_BUCKET.head(key);
  if (!head) return errorResponse("File not found", 404, request, env);

  const parsed = parseByteRange(rangeHeader, head.size);
  if (!parsed || parsed.invalid) {
    return new Response(null, {
      status: 416,
      headers: { ...cors, "Content-Range": `bytes */${head.size}` }
    });
  }

  const obj = await env.VIDEOS_BUCKET.get(key, {
    range: { offset: parsed.offset, length: parsed.length }
  });
  if (!obj) return errorResponse("File not found", 404, request, env);

  return new Response(obj.body, {
    status: 206,
    headers: {
      ...cors,
      ...getSafeInlineHeaders(obj),
      "Content-Range": `bytes ${parsed.offset}-${parsed.end}/${head.size}`,
      "Content-Length": String(parsed.length),
      "Accept-Ranges": "bytes",
      "ETag": obj.httpEtag,
      "Cache-Control": "public, max-age=3600"
    }
  });
}

export async function handleVideoDownload(request, env, id) {
  const obj = await env.VIDEOS_BUCKET.get(`videos/${id}`);
  if (!obj) return errorResponse("File not found", 404, request, env);

  const originalName = obj.customMetadata?.originalName || `${id}.bin`;
  const asciiFallback = originalName.replace(/[^\w.\- ]+/g, "_");
  const encodedName = encodeURIComponent(originalName);

  return new Response(obj.body, {
    status: 200,
    headers: {
      ...getCorsHeaders(request, env),
      "Content-Type": "application/octet-stream",
      "Content-Length": String(obj.size),
      "Content-Disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store"
    }
  });
}

export async function handleThumbGet(request, env, id) {
  const obj = await env.VIDEOS_BUCKET.get(`thumbs/${id}.jpg`);
  if (!obj) return errorResponse("Thumbnail not found", 404, request, env);

  return new Response(obj.body, {
    status: 200,
    headers: {
      ...getCorsHeaders(request, env),
      "Content-Type": "image/jpeg",
      "Content-Length": String(obj.size),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=86400"
    }
  });
}
