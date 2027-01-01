import { getCorsHeaders, jsonResponse, errorResponse } from "./cors.js";
import { verifyAdminPassword, issueAdminToken, verifyAdminRequest } from "./auth.js";
import {
  formatVideoObject,
  handleSingleUpload,
  handleMultipartCreate,
  handleMultipartPart,
  handleMultipartComplete,
  handleMultipartAbort,
  handleThumbUpload
} from "./upload.js";
import {
  handleVideoMeta,
  handleVideoStream,
  handleVideoDownload,
  handleThumbGet
} from "./stream.js";
import {
  handleListCollections,
  handleCreateCollection,
  handleUpdateCollection,
  handleDeleteCollection,
  handlePublicCollection,
  handleCollectionPage,
  removeFileFromCollections
} from "./collections.js";

async function listAllVideos(env) {
  const videos = [];
  let cursor;
  do {
    const listed = await env.VIDEOS_BUCKET.list({
      prefix: "videos/",
      include: ["customMetadata", "httpMetadata"],
      cursor
    });
    for (const obj of listed.objects) {
      videos.push(formatVideoObject(obj));
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  videos.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
  return videos;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: getCorsHeaders(request, env) });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    try {
      if (path === "/api/health" && method === "GET") {
        return jsonResponse({ ok: true, service: "DropVault API" }, 200, request, env);
      }

      if (path === "/api/auth/login" && method === "POST") {
        const body = await request.json();
        const valid = await verifyAdminPassword(body?.password, env);
        if (!valid) return errorResponse("Invalid admin password", 401, request, env);
        const token = await issueAdminToken(env);
        return jsonResponse({ token }, 200, request, env);
      }

      if (path === "/api/auth/verify" && method === "GET") {
        const ok = await verifyAdminRequest(request, env);
        return jsonResponse({ authenticated: ok }, ok ? 200 : 401, request, env);
      }

      const matchMeta = path.match(/^\/api\/videos\/([^/]+)\/meta$/);
      if (matchMeta && method === "GET") return handleVideoMeta(request, env, decodeURIComponent(matchMeta[1]));

      const matchStream = path.match(/^\/api\/videos\/([^/]+)\/stream$/);
      if (matchStream && method === "GET") return handleVideoStream(request, env, decodeURIComponent(matchStream[1]));

      const matchDownload = path.match(/^\/api\/videos\/([^/]+)\/download$/);
      if (matchDownload && method === "GET") return handleVideoDownload(request, env, decodeURIComponent(matchDownload[1]));

      const matchThumbGet = path.match(/^\/api\/videos\/([^/]+)\/thumb$/);
      if (matchThumbGet && method === "GET") return handleThumbGet(request, env, decodeURIComponent(matchThumbGet[1]));

      // Public collection share page with Open Graph tags, served by the
      // Worker so link previews work (GitHub Pages cannot render OG tags
      // per collection). POST is the password-unlock form submission.
      const matchCollectionPage = path.match(/^\/c\/([^/]+)$/);
      if (matchCollectionPage && (method === "GET" || method === "POST")) {
        return handleCollectionPage(request, env, decodeURIComponent(matchCollectionPage[1]), url);
      }

      // Public collection data for the GitHub Pages frontend (?c=<slug>).
      // Only published, non-expired collections are returned; password
      // collections additionally require the collection password.
      const matchPublicCollection = path.match(/^\/api\/collections\/([^/]+)$/);
      if (matchPublicCollection && method === "GET") {
        return handlePublicCollection(request, env, decodeURIComponent(matchPublicCollection[1]), url);
      }

      if (path === "/api/videos" && method === "GET") {
        if (env.PUBLIC_LIBRARY !== "true") {
          const isAdmin = await verifyAdminRequest(request, env);
          if (!isAdmin) return errorResponse("Unauthorized", 401, request, env);
        }
        const videos = await listAllVideos(env);
        const totalBytes = videos.reduce((acc, v) => acc + (v.size || 0), 0);
        return jsonResponse({ videos, totalVideos: videos.length, totalBytes }, 200, request, env);
      }

      const isAdmin = await verifyAdminRequest(request, env);
      if (!isAdmin) return errorResponse("Unauthorized", 401, request, env);

      if (path === "/api/videos/upload" && method === "PUT") return handleSingleUpload(request, env);
      if (path === "/api/upload/create" && method === "POST") return handleMultipartCreate(request, env);
      if (path === "/api/upload/part" && method === "PUT") return handleMultipartPart(request, env, url);
      if (path === "/api/upload/complete" && method === "POST") return handleMultipartComplete(request, env);
      if (path === "/api/upload/abort" && method === "DELETE") return handleMultipartAbort(request, env);

      const matchThumbPut = path.match(/^\/api\/videos\/([^/]+)\/thumb$/);
      if (matchThumbPut && method === "PUT") return handleThumbUpload(request, env, decodeURIComponent(matchThumbPut[1]));

      // Collection management is admin-only (checked above).
      if (path === "/api/collections" && method === "GET") {
        return handleListCollections(request, env);
      }
      if (path === "/api/collections" && method === "POST") {
        return handleCreateCollection(request, env);
      }
      const matchCollectionAdmin = path.match(/^\/api\/collections\/([^/]+)$/);
      if (matchCollectionAdmin && method === "PUT") {
        return handleUpdateCollection(request, env, decodeURIComponent(matchCollectionAdmin[1]));
      }
      if (matchCollectionAdmin && method === "DELETE") {
        return handleDeleteCollection(request, env, decodeURIComponent(matchCollectionAdmin[1]));
      }

      const matchDelete = path.match(/^\/api\/videos\/([^/]+)$/);
      if (matchDelete && method === "DELETE") {
        const id = decodeURIComponent(matchDelete[1]);
        await Promise.all([
          env.VIDEOS_BUCKET.delete(`videos/${id}`),
          env.VIDEOS_BUCKET.delete(`thumbs/${id}.jpg`)
        ]);
        // Keep collections consistent: a deleted file disappears from
        // every collection that referenced it (best-effort).
        await removeFileFromCollections(env, id);
        return jsonResponse({ deleted: true, id }, 200, request, env);
      }

      return errorResponse("Route not found", 404, request, env);
    } catch (err) {
      return errorResponse(err.message || "Internal server error", 500, request, env);
    }
  }
};
