import { getCorsHeaders, jsonResponse, errorResponse } from "./cors.js";
import { formatVideoObject } from "./upload.js";

// Collections let one share link expose many files.
// A collection record is a JSON object in R2 at collections/<slug>.json:
// {
//   slug, title, description, template: "general" | "bounty",
//   visibility: "public" | "unlisted" | "password" | "expiring",
//   credits: [{ label, url }], coverFileId, fileIds: [ordered ids],
//   published, passwordSalt, passwordHash, expiresAt,
//   createdAt, updatedAt
// }
// Files themselves stay under videos/<id> exactly as before; a collection
// only references file ids, so deleting a collection never deletes files.

const COLLECTION_PREFIX = "collections/";
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const TEMPLATES = new Set(["general", "bounty"]);
const VISIBILITIES = new Set(["public", "unlisted", "password", "expiring"]);
const MAX_TITLE = 160;
const MAX_DESCRIPTION = 4000;
const MAX_CREDITS = 24;
const MAX_FILES = 500;

const encoder = new TextEncoder();

export function slugify(text) {
  const slug = String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return slug || "collection";
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomSaltHex() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashCollectionPassword(password, salt) {
  return sha256Hex(`${salt}:${password}`);
}

async function verifyCollectionPassword(collection, candidate) {
  if (!collection.passwordHash || !collection.passwordSalt) return false;
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  const hash = await hashCollectionPassword(candidate, collection.passwordSalt);
  return constantTimeEqual(hash, collection.passwordHash);
}

function sanitizeCredits(input) {
  if (!Array.isArray(input)) return [];
  const credits = [];
  for (const entry of input.slice(0, MAX_CREDITS)) {
    if (!entry || typeof entry !== "object") continue;
    const label = String(entry.label || "").trim().slice(0, 160);
    const url = String(entry.url || "").trim().slice(0, 2048);
    if (!label && !url) continue;
    // Only web links are rendered as clickable credits.
    if (url && !/^https?:\/\//i.test(url)) continue;
    credits.push({ label: label || url, url });
  }
  return credits;
}

function sanitizeFileIds(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const ids = [];
  for (const raw of input) {
    const id = String(raw || "").trim();
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= MAX_FILES) break;
  }
  return ids;
}

// Normalize + validate an admin payload. `existing` is the stored record on
// update (null on create). Returns { value } or { error }.
async function sanitizeCollectionInput(body, existing) {
  const title = String(body?.title ?? existing?.title ?? "").trim().slice(0, MAX_TITLE);
  if (!title) return { error: "Collection title is required" };

  const description = String(body?.description ?? existing?.description ?? "")
    .trim()
    .slice(0, MAX_DESCRIPTION);

  const template = TEMPLATES.has(body?.template) ? body.template : (existing?.template || "general");
  const visibility = VISIBILITIES.has(body?.visibility)
    ? body.visibility
    : (existing?.visibility || "unlisted");

  const fileIds = body?.fileIds !== undefined
    ? sanitizeFileIds(body.fileIds)
    : (existing?.fileIds || []);

  let coverFileId = body?.coverFileId !== undefined
    ? (body.coverFileId ? String(body.coverFileId) : null)
    : (existing?.coverFileId || null);
  if (coverFileId && !fileIds.includes(coverFileId)) coverFileId = null;

  let expiresAt = body?.expiresAt !== undefined
    ? (body.expiresAt ? String(body.expiresAt) : null)
    : (existing?.expiresAt || null);
  if (expiresAt) {
    const parsed = new Date(expiresAt);
    if (Number.isNaN(parsed.getTime())) return { error: "expiresAt must be a valid date" };
    expiresAt = parsed.toISOString();
  }
  if (visibility === "expiring" && !expiresAt) {
    return { error: "An expiry date is required for expiring collections" };
  }

  // Password handling: a non-empty `password` sets/replaces it; an empty or
  // missing one keeps the stored hash on update. Switching away from the
  // "password" visibility clears the stored password.
  let passwordSalt = existing?.passwordSalt || null;
  let passwordHash = existing?.passwordHash || null;
  if (visibility === "password") {
    if (typeof body?.password === "string" && body.password.length > 0) {
      if (body.password.length < 4) return { error: "Collection password must be at least 4 characters" };
      passwordSalt = randomSaltHex();
      passwordHash = await hashCollectionPassword(body.password, passwordSalt);
    } else if (!passwordHash) {
      return { error: "A password is required for password-protected collections" };
    }
  } else {
    passwordSalt = null;
    passwordHash = null;
  }

  return {
    value: {
      title,
      description,
      template,
      visibility,
      credits: body?.credits !== undefined ? sanitizeCredits(body.credits) : (existing?.credits || []),
      coverFileId,
      fileIds,
      published: body?.published !== undefined ? Boolean(body.published) : Boolean(existing?.published),
      passwordSalt,
      passwordHash,
      expiresAt
    }
  };
}

function publicCollectionView(collection, files) {
  return {
    slug: collection.slug,
    title: collection.title,
    description: collection.description,
    template: collection.template,
    visibility: collection.visibility,
    credits: collection.credits || [],
    coverFileId: collection.coverFileId || null,
    fileIds: collection.fileIds || [],
    published: Boolean(collection.published),
    hasPassword: Boolean(collection.passwordHash),
    expiresAt: collection.expiresAt || null,
    createdAt: collection.createdAt,
    updatedAt: collection.updatedAt,
    fileCount: (collection.fileIds || []).length,
    ...(files ? { files } : {})
  };
}

async function readCollection(env, slug) {
  if (!SLUG_RE.test(slug)) return null;
  const obj = await env.VIDEOS_BUCKET.get(`${COLLECTION_PREFIX}${slug}.json`);
  if (!obj) return null;
  try {
    const parsed = await obj.json();
    if (!parsed || typeof parsed !== "object" || parsed.slug !== slug) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeCollection(env, collection) {
  await env.VIDEOS_BUCKET.put(
    `${COLLECTION_PREFIX}${collection.slug}.json`,
    JSON.stringify(collection),
    { httpMetadata: { contentType: "application/json" } }
  );
}

async function listCollections(env) {
  const collections = [];
  let cursor;
  do {
    const listed = await env.VIDEOS_BUCKET.list({ prefix: COLLECTION_PREFIX, cursor });
    for (const obj of listed.objects) {
      if (!obj.key.endsWith(".json")) continue;
      const slug = obj.key.slice(COLLECTION_PREFIX.length, -".json".length);
      const collection = await readCollection(env, slug);
      if (collection) collections.push(collection);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  collections.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  return collections;
}

async function loadCollectionFiles(env, collection) {
  const files = [];
  for (const id of collection.fileIds || []) {
    const head = await env.VIDEOS_BUCKET.head(`videos/${id}`);
    // Files deleted from the vault simply drop out of the public listing.
    if (head) files.push(formatVideoObject(head));
  }
  return files;
}

function isExpired(collection) {
  return Boolean(collection.expiresAt) && new Date(collection.expiresAt).getTime() <= Date.now();
}

// Returns null when the collection may be shown publicly, otherwise a
// reason string: "not-found" | "password" (password required/incorrect).
async function publicAccessBlock(collection, candidatePassword) {
  if (!collection || !collection.published || isExpired(collection)) return "not-found";
  if (collection.visibility === "password") {
    const ok = await verifyCollectionPassword(collection, candidatePassword);
    if (!ok) return "password";
  }
  // "public" and "unlisted" are both readable by anyone with the link;
  // unlisted collections are simply never listed anywhere public.
  return null;
}

// ---------- Admin handlers (caller has verified the admin token) ----------

export async function handleListCollections(request, env) {
  const collections = await listCollections(env);
  return jsonResponse(
    { collections: collections.map((c) => publicCollectionView(c)) },
    200, request, env
  );
}

export async function handleCreateCollection(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) return errorResponse("Invalid JSON body", 400, request, env);

  const { value, error } = await sanitizeCollectionInput(body, null);
  if (error) return errorResponse(error, 400, request, env);

  const baseSlug = slugify(body.slug || value.title);
  let slug = baseSlug;
  for (let n = 2; await readCollection(env, slug); n++) {
    slug = `${baseSlug.slice(0, 76)}-${n}`;
  }

  const now = new Date().toISOString();
  const collection = { slug, ...value, createdAt: now, updatedAt: now };
  await writeCollection(env, collection);
  return jsonResponse({ collection: publicCollectionView(collection) }, 201, request, env);
}

export async function handleUpdateCollection(request, env, slug) {
  const existing = await readCollection(env, slug);
  if (!existing) return errorResponse("Collection not found", 404, request, env);

  const body = await request.json().catch(() => null);
  if (!body) return errorResponse("Invalid JSON body", 400, request, env);

  const { value, error } = await sanitizeCollectionInput(body, existing);
  if (error) return errorResponse(error, 400, request, env);

  // The slug is the share-link identity, so it never changes on update.
  const collection = {
    ...existing,
    ...value,
    slug: existing.slug,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString()
  };
  await writeCollection(env, collection);
  return jsonResponse({ collection: publicCollectionView(collection) }, 200, request, env);
}

export async function handleDeleteCollection(request, env, slug) {
  const existing = await readCollection(env, slug);
  if (!existing) return errorResponse("Collection not found", 404, request, env);
  // Only the collection record (and therefore its share link) is removed.
  // The files stay in the vault.
  await env.VIDEOS_BUCKET.delete(`${COLLECTION_PREFIX}${slug}.json`);
  return jsonResponse({ deleted: true, slug }, 200, request, env);
}

// Best-effort cleanup when a file is deleted from the vault: remove its id
// from every collection that references it.
export async function removeFileFromCollections(env, fileId) {
  try {
    const collections = await listCollections(env);
    for (const collection of collections) {
      if (!(collection.fileIds || []).includes(fileId)) continue;
      collection.fileIds = collection.fileIds.filter((id) => id !== fileId);
      if (collection.coverFileId === fileId) collection.coverFileId = null;
      collection.updatedAt = new Date().toISOString();
      await writeCollection(env, collection);
    }
  } catch {
    // Cleanup must never block the file deletion itself.
  }
}

// ---------- Public handlers ----------

export async function handlePublicCollection(request, env, slug, url) {
  const collection = await readCollection(env, slug);
  const candidate =
    request.headers.get("X-Collection-Password") || url.searchParams.get("password") || "";
  const block = await publicAccessBlock(collection, candidate);

  if (block === "not-found") return errorResponse("Collection not found", 404, request, env);
  if (block === "password") {
    return jsonResponse(
      { error: "This collection is password protected", passwordRequired: true },
      401, request, env
    );
  }

  const files = await loadCollectionFiles(env, collection);
  return jsonResponse({ collection: publicCollectionView(collection, files) }, 200, request, env);
}

function kindIcon(kind) {
  if (kind === "video") return "🎬";
  if (kind === "image") return "🖼️";
  if (kind === "audio") return "🎵";
  if (kind === "document") return "📄";
  return "📦";
}

function kindLabel(kind) {
  if (kind === "video") return "Video";
  if (kind === "image") return "Image";
  if (kind === "audio") return "Audio";
  if (kind === "document") return "Document";
  return "File";
}

const PAGE_CSS = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0a0a0a; color: #f5f5f5; line-height: 1.55; }
  .wrap { max-width: 880px; margin: 0 auto; padding: 20px 16px 56px; }
  .brand { display: flex; align-items: center; gap: 10px; padding: 6px 0 20px; font-weight: 700; }
  .brand-mark { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 9px;
    background: linear-gradient(145deg, #7f1d1d, #ff0033); color: #fff; font-size: 0.85rem; }
  .brand small { display: block; font-weight: 400; color: #a3a3a3; font-size: 0.75rem; }
  .cover { width: 100%; max-height: 62vh; object-fit: contain; border-radius: 16px;
    background: #16090b; border: 1px solid #3f1218; display: block; }
  .badge { display: inline-block; margin: 18px 0 8px; padding: 4px 12px; border-radius: 999px;
    background: rgba(255,0,51,0.14); color: #fda4af; border: 1px solid rgba(255,0,51,0.35);
    font-size: 0.75rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
  h1 { font-size: clamp(1.5rem, 5vw, 2.2rem); line-height: 1.2; word-break: break-word; }
  .desc { color: #d4d4d4; margin-top: 10px; white-space: pre-wrap; word-break: break-word; }
  .meta { color: #a3a3a3; font-size: 0.88rem; margin-top: 10px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin: 20px 0 8px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px;
    min-height: 46px; padding: 10px 20px; border-radius: 12px; border: 1px solid transparent;
    font-size: 0.95rem; font-weight: 700; cursor: pointer; text-decoration: none; }
  .btn-primary { background: #ff0033; color: #fff; }
  .btn-primary:hover { background: #e0002d; }
  .btn-ghost { background: #1c0d10; color: #f5f5f5; border-color: #3f1218; }
  h2 { font-size: 1.1rem; margin: 30px 0 12px; }
  .file { display: flex; gap: 14px; align-items: center; background: #140a0c;
    border: 1px solid #2c1014; border-radius: 14px; padding: 12px; margin-bottom: 10px; }
  .thumb { width: 96px; height: 64px; flex-shrink: 0; border-radius: 9px; overflow: hidden;
    background: #000; display: grid; place-items: center; font-size: 1.7rem; }
  .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .file-main { flex: 1; min-width: 0; }
  .file-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .file-meta { color: #a3a3a3; font-size: 0.82rem; margin-top: 2px; }
  .file .btn { min-height: 40px; padding: 8px 14px; font-size: 0.86rem; flex-shrink: 0; }
  .preview { margin-top: 10px; }
  .preview video, .preview img { width: 100%; max-height: 60vh; border-radius: 12px; background: #000; display: block; }
  .preview audio { width: 100%; }
  .credits { background: #140a0c; border: 1px solid #2c1014; border-radius: 14px; padding: 16px; }
  .credits li { margin: 6px 0 6px 18px; }
  .credits a { color: #fb7185; }
  footer { margin-top: 40px; padding-top: 18px; border-top: 1px solid #2c1014;
    color: #737373; font-size: 0.82rem; text-align: center; }
  .center-card { max-width: 420px; margin: 12vh auto 0; background: #140a0c;
    border: 1px solid #2c1014; border-radius: 16px; padding: 28px 22px; text-align: center; }
  .center-card p { color: #a3a3a3; margin: 10px 0 18px; }
  .center-card input { width: 100%; min-height: 46px; padding: 10px 14px; border-radius: 12px;
    border: 1px solid #3f1218; background: #0a0a0a; color: #f5f5f5; font-size: 1rem; margin-bottom: 12px; }
  .center-card .btn { width: 100%; }
  .error { color: #fda4af; font-size: 0.9rem; margin-bottom: 12px; }
  @media (max-width: 560px) {
    .thumb { width: 72px; height: 54px; }
    .file { flex-wrap: wrap; }
    .file .btn { width: 100%; }
  }
`;

function htmlResponse(html, status, request, env) {
  return new Response(html, {
    status,
    headers: {
      ...getCorsHeaders(request, env),
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'self'",
      "Cache-Control": "no-store"
    }
  });
}

function pageShell({ title, description, ogImage, bodyHtml }) {
  const safeTitle = escapeHtml(title);
  const safeDesc = escapeHtml(description || "");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<meta name="theme-color" content="#0a0a0a" />
<title>${safeTitle} — DropVault</title>
<meta name="description" content="${safeDesc}" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="DropVault" />
<meta property="og:title" content="${safeTitle}" />
<meta property="og:description" content="${safeDesc}" />
${ogImage ? `<meta property="og:image" content="${escapeHtml(ogImage)}" />` : ""}
<meta name="twitter:card" content="${ogImage ? "summary_large_image" : "summary"}" />
<meta name="twitter:title" content="${safeTitle}" />
<meta name="twitter:description" content="${safeDesc}" />
${ogImage ? `<meta name="twitter:image" content="${escapeHtml(ogImage)}" />` : ""}
<style>${PAGE_CSS}</style>
</head>
<body>
<div class="wrap">
  <div class="brand"><span class="brand-mark">▶</span><span>DropVault<small>Shared collection</small></span></div>
  ${bodyHtml}
  <footer>Shared via DropVault</footer>
</div>
</body>
</html>`;
}

function notFoundPage(request, env) {
  const body = `<div class="center-card">
    <h1>Collection not found</h1>
    <p>This link may be unpublished, expired, or no longer available.</p>
  </div>`;
  return htmlResponse(
    pageShell({ title: "Collection not found", description: "This DropVault collection is not available.", bodyHtml: body }),
    404, request, env
  );
}

function passwordPage(request, env, slug, wrongPassword) {
  const body = `<div class="center-card">
    <h1>Password protected</h1>
    <p>This collection is protected. Enter the password to view and download its files.</p>
    ${wrongPassword ? `<p class="error">Incorrect password. Please try again.</p>` : ""}
    <form method="POST" action="/c/${escapeHtml(slug)}">
      <input type="password" name="password" placeholder="Collection password" required autocomplete="current-password" />
      <button type="submit" class="btn btn-primary">Unlock collection</button>
    </form>
  </div>`;
  // Deliberately generic metadata: nothing about the collection leaks
  // into link previews before the password is entered.
  return htmlResponse(
    pageShell({ title: "Protected collection", description: "A password-protected DropVault collection.", bodyHtml: body }),
    401, request, env
  );
}

export async function handleCollectionPage(request, env, slug, url) {
  const collection = await readCollection(env, slug);
  if (!collection || !collection.published || isExpired(collection)) {
    return notFoundPage(request, env);
  }

  let candidate = url.searchParams.get("password") || "";
  let attempted = Boolean(candidate);
  if (request.method === "POST") {
    const form = await request.formData().catch(() => null);
    candidate = form ? String(form.get("password") || "") : "";
    attempted = true;
  }

  const block = await publicAccessBlock(collection, candidate);
  if (block === "password") return passwordPage(request, env, slug, attempted);
  if (block) return notFoundPage(request, env);

  const files = await loadCollectionFiles(env, collection);
  const origin = url.origin;
  const fileById = new Map(files.map((f) => [f.id, f]));
  const cover = collection.coverFileId ? fileById.get(collection.coverFileId) : null;

  let ogImage = "";
  if (cover?.hasThumb) ogImage = `${origin}/api/videos/${encodeURIComponent(cover.id)}/thumb`;
  else if (cover?.kind === "image") ogImage = `${origin}/api/videos/${encodeURIComponent(cover.id)}/stream`;

  const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
  const downloadUrls = files.map((f) => `${origin}/api/videos/${encodeURIComponent(f.id)}/download`);

  const coverHtml = cover
    ? (cover.kind === "video"
        ? `<video class="cover" controls playsinline preload="metadata" src="${origin}/api/videos/${encodeURIComponent(cover.id)}/stream"></video>`
        : ogImage
          ? `<img class="cover" src="${escapeHtml(ogImage)}" alt="${escapeHtml(cover.filename)}" />`
          : "")
    : "";

  const filesHtml = files.length === 0
    ? `<p class="desc">This collection has no files yet.</p>`
    : files.map((f) => {
        const streamUrl = `${origin}/api/videos/${encodeURIComponent(f.id)}/stream`;
        const downloadUrl = `${origin}/api/videos/${encodeURIComponent(f.id)}/download`;
        const thumbHtml = f.hasThumb
          ? `<img src="${origin}/api/videos/${encodeURIComponent(f.id)}/thumb" alt="" loading="lazy" />`
          : escapeHtml(kindIcon(f.kind));
        let previewHtml = "";
        if (f.kind === "video" && f.id !== cover?.id) {
          previewHtml = `<div class="preview"><video controls playsinline preload="metadata" src="${streamUrl}"></video></div>`;
        } else if (f.kind === "audio") {
          previewHtml = `<div class="preview"><audio controls preload="metadata" src="${streamUrl}"></audio></div>`;
        }
        return `<article>
          <div class="file">
            <div class="thumb">${thumbHtml}</div>
            <div class="file-main">
              <div class="file-name" title="${escapeHtml(f.filename)}">${escapeHtml(f.filename)}</div>
              <div class="file-meta">${kindLabel(f.kind)} • ${formatBytes(f.size)}</div>
            </div>
            <a class="btn btn-ghost" href="${downloadUrl}" download>Download</a>
          </div>
          ${previewHtml}
        </article>`;
      }).join("\n");

  const credits = (collection.credits || []).filter((c) => c.label || c.url);
  const creditsHtml = credits.length === 0 ? "" : `
    <h2>Credits &amp; links</h2>
    <div class="credits"><ul>
      ${credits.map((c) => c.url
        ? `<li><a href="${escapeHtml(c.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.label)}</a></li>`
        : `<li>${escapeHtml(c.label)}</li>`).join("\n")}
    </ul></div>`;

  const badge = collection.template === "bounty" ? "Bounty entry" : "Collection";
  const body = `
    ${coverHtml}
    <span class="badge">${badge}</span>
    <h1>${escapeHtml(collection.title)}</h1>
    ${collection.description ? `<p class="desc">${escapeHtml(collection.description)}</p>` : ""}
    <p class="meta">${files.length} file${files.length === 1 ? "" : "s"} • ${formatBytes(totalBytes)} total • Free to download</p>
    <div class="actions">
      <button type="button" class="btn btn-primary" id="download-all" ${files.length === 0 ? "disabled" : ""}>Download all (${files.length})</button>
    </div>
    <h2>Files</h2>
    ${filesHtml}
    ${creditsHtml}
    <script>
      document.getElementById("download-all").addEventListener("click", function () {
        var urls = ${JSON.stringify(downloadUrls)};
        urls.forEach(function (u, i) {
          setTimeout(function () {
            var a = document.createElement("a");
            a.href = u;
            a.setAttribute("download", "");
            document.body.appendChild(a);
            a.click();
            a.remove();
          }, i * 700);
        });
      });
    </script>`;

  const ogDescription = collection.description
    || `${files.length} file${files.length === 1 ? "" : "s"} shared via DropVault. Free to download.`;

  return htmlResponse(
    pageShell({ title: collection.title, description: ogDescription.slice(0, 300), ogImage, bodyHtml: body }),
    200, request, env
  );
}
