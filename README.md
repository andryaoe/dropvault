# DropVault

DropVault is a personal file vault for sharing videos, images, documents, and
any other files. Only the owner (admin) can upload, organize, and delete
files; visitors can only view and download what the owner shares.

- **Frontend:** static site in `frontend/`, deployed to GitHub Pages by
  `.github/workflows/pages.yml` on every push to `main`.
- **Backend:** Cloudflare Worker in `worker/`, storing files in the
  `dropvault-videos` R2 bucket (the historical name — it holds all file
  types, under the `videos/<id>` key prefix).

## Sharing: one link, many files

There are two kinds of share links:

| Link | What it opens |
| --- | --- |
| `https://andryaoe.github.io/dropvault/?v=<file-id>` | A single shared file (original behavior, still supported) |
| `https://dropvault-api.andryaoe.workers.dev/c/<slug>` | A **collection**: many files behind one link, with title, description, cover, credits, and a Download All button |

Collection links are served by the Worker (`GET /c/<slug>`) so each one
carries its own Open Graph title, description, and cover image — link
previews on Farcaster, X, and similar platforms show the collection, not a
generic app page. The same collection also renders in the GitHub Pages
frontend at `?c=<slug>`.

A collection has:

- title, description, and a cover file (used as the link-preview image)
- an ordered list of files (PDF, PNG, SVG, source files, video, anything)
- credits & links, rendered as clickable links (for example bounty
  attribution such as the original author and license)
- a template: **General** or **Bounty entry**
- visibility: **Unlisted** (anyone with the link), **Public** (same access,
  marked public), **Password protected**, or **Expiring** (link stops
  working after a date)
- a published/draft state — only published collections open from their link

Deleting a collection removes only the collection and its link; the files
stay in the vault. Deleting a file removes it from the vault and from every
collection that contained it. "Remove from Collection" takes a file out of
one collection without deleting it.

Note on password collections: the password gates the collection page and
its file listing. Individual file download/stream links keep working for
anyone who already has them, the same as single-file share links always
have.

## Admin features

- Bulk upload: drag & drop or pick many files at once; uploads run in
  parallel (3 at a time) with per-file progress, cancel, and retry. Files
  over 15 MB use resumable multipart chunks automatically.
- Vault: search, type filter, sorting, grid/list view, multi-select with
  bulk delete and "Add to Collection".
- Collections: create/edit, reorder files, cover picker, publish/unpublish,
  copy share link, delete collection.
- English UI, black + maroon / YouTube-red theme, mobile-first layout with
  bottom navigation like a phone app.

## API overview

Admin routes require `Authorization: Bearer <token>` from
`POST /api/auth/login` (admin password verified by the Worker).

| Route | Access | Purpose |
| --- | --- | --- |
| `GET /api/health` | public | Health check |
| `POST /api/auth/login`, `GET /api/auth/verify` | public / admin | Admin session |
| `GET /api/videos` | admin | List all files |
| `PUT /api/videos/upload` | admin | Single-file upload (≤ 15 MB path) |
| `POST /api/upload/create`, `PUT /api/upload/part`, `POST /api/upload/complete`, `DELETE /api/upload/abort` | admin | Multipart upload |
| `GET /api/videos/:id/meta` \| `/stream` \| `/download` \| `/thumb` | public | File metadata, inline preview/stream, download, thumbnail |
| `PUT /api/videos/:id/thumb` | admin | Upload thumbnail |
| `DELETE /api/videos/:id` | admin | Delete file (also removed from collections) |
| `GET /api/collections`, `POST /api/collections` | admin | List / create collections |
| `PUT /api/collections/:slug`, `DELETE /api/collections/:slug` | admin | Update / delete a collection |
| `GET /api/collections/:slug` | public | Published collection + file metadata (password via `X-Collection-Password` header when protected) |
| `GET /c/:slug` | public | Server-rendered collection page with Open Graph tags |

Collection records are stored in R2 as JSON at `collections/<slug>.json`;
no extra database or bucket is needed.

## Deploying

Frontend: push to `main`; GitHub Actions deploys `frontend/` to GitHub
Pages automatically.

Worker (required for collections, bulk-upload queue backend behavior, and
the `/c/<slug>` share pages): from your machine with Wrangler logged in to
the Cloudflare account that owns the Worker and R2 bucket:

```bash
cd worker
npx wrangler deploy
```

The Worker expects these secrets/vars (already configured in production;
see `worker/wrangler.toml` for vars):

- `ADMIN_PASSWORD` — owner password for the admin sign-in
- `AUTH_SECRET` — secret used to sign admin session tokens
- `ALLOWED_ORIGIN` — the GitHub Pages origin allowed by CORS
- `PUBLIC_LIBRARY` — keep `"false"` so the file list stays admin-only

Deploy the Worker **before or together with** the frontend: the new
frontend calls the collections API, while old single-file share links keep
working either way.
