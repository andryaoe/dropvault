import { DEFAULT_CONFIG, getApiBaseUrl, setApiBaseUrl } from "./config.js";
import {
  getAuthToken, setAuthToken, loginAdmin, verifySession,
  fetchVideos, deleteVideoById,
  fetchCollections, createCollection, updateCollection, deleteCollection,
  fetchPublicCollection
} from "./api.js";
import { VideoUploader, validateFile } from "./uploader.js";
import {
  formatBytes, formatDate, getKindIcon, getKindLabel,
  buildShareUrl, buildCollectionShareUrl, buildCollectionPageUrl,
  getStreamUrl, getDownloadUrl, getThumbUrl, loadWatchView
} from "./player.js";

const MAX_PARALLEL_UPLOADS = 3;

const state = {
  isAdmin: false,
  currentView: "vault",
  videos: [],
  totalBytes: 0,
  collections: [],
  viewMode: "grid",
  selectedIds: new Set(),
  editor: null, // { slug: string|null, fileIds: string[] }
  uploadQueue: [], // { key, file, status, percent, speedBps, uploader, error, created }
  uploadsRunning: false,
  publicCollection: null,
  publicSlug: null
};

const $ = (id) => document.getElementById(id);
const fileById = (id) => state.videos.find((v) => v.id === id);

function showToast(msg, type = "info") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  $("toast-container").appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function copyLink(url) {
  try {
    await navigator.clipboard.writeText(url);
    showToast("Link copied!", "success");
  } catch {
    window.prompt("Copy this link:", url);
  }
}

// Promise-based confirmation dialog (replaces window.confirm so the copy can
// name files and explain consequences clearly on mobile).
let confirmResolve = null;
function confirmDialog({ title, body, confirmLabel = "Delete" }) {
  $("confirm-title").textContent = title;
  $("confirm-body").textContent = body;
  $("confirm-ok-btn").textContent = confirmLabel;
  $("confirm-modal").classList.remove("hidden");
  return new Promise((resolve) => { confirmResolve = resolve; });
}
function closeConfirm(result) {
  $("confirm-modal").classList.add("hidden");
  if (confirmResolve) confirmResolve(result);
  confirmResolve = null;
}

function updateAuthUI() {
  const badge = $("auth-status-badge");
  const deskBtn = $("auth-action-btn");
  const mobBtn = $("mobile-auth-btn");

  if (state.isAdmin) {
    badge.textContent = "Owner Signed In";
    deskBtn.textContent = "Sign Out";
    mobBtn.textContent = "Sign Out";
  } else {
    badge.textContent = "Guest Mode";
    deskBtn.textContent = "Admin Sign In";
    mobBtn.textContent = "Sign In";
  }
  document.body.classList.toggle("public-mode", !state.isAdmin && isPublicRoute());
  $("back-to-app-btn").classList.toggle("hidden", !state.isAdmin);
  $("collection-back-btn").classList.toggle("hidden", !state.isAdmin);
}

function isPublicRoute() {
  const params = new URLSearchParams(window.location.search);
  return Boolean(params.get("v") || params.get("c"));
}

const ADMIN_VIEWS = new Set(["vault", "collections", "collection-editor", "upload"]);

function switchView(view) {
  state.currentView = view;
  document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
  document.querySelectorAll(".nav-item, .mnav-item").forEach((b) => {
    const navView = view === "collection-editor" ? "collections" : view;
    b.classList.toggle("active", b.dataset.view === navView);
  });

  if (view === "watch" || view === "collection") {
    $(`view-${view}`).classList.remove("hidden");
    updateAuthUI();
    return;
  }

  if (!state.isAdmin && ADMIN_VIEWS.has(view)) {
    $("view-locked").classList.remove("hidden");
    return;
  }

  $(`view-${view}`).classList.remove("hidden");
  window.scrollTo({ top: 0 });
}

function clearShareParams() {
  const u = new URL(window.location.href);
  if (u.searchParams.has("v") || u.searchParams.has("c")) {
    u.searchParams.delete("v");
    u.searchParams.delete("c");
    history.pushState({}, "", u);
  }
  state.publicSlug = null;
  state.publicCollection = null;
  $("main-player").pause();
  $("audio-preview").pause();
  document.body.classList.remove("public-mode");
}

// ---------- Vault: stats, file cards, selection, delete ----------

function renderStats() {
  $("stat-total-videos").textContent = String(state.videos.length);
  $("stat-total-collections").textContent = String(state.collections.length);
  $("stat-storage-used").textContent = formatBytes(state.totalBytes);

  const freeLeft = Math.max(0, DEFAULT_CONFIG.FREE_TIER_BYTES - state.totalBytes);
  $("stat-storage-free").textContent = formatBytes(freeLeft);
  const pct = Math.min(100, (state.totalBytes / DEFAULT_CONFIG.FREE_TIER_BYTES) * 100);
  $("storage-meter-fill").style.width = `${pct.toFixed(1)}%`;
}

function collectionsContaining(fileId) {
  return state.collections.filter((c) => (c.fileIds || []).includes(fileId));
}

async function deleteSingleFile(file) {
  const inCollections = collectionsContaining(file.id);
  const warning = inCollections.length > 0
    ? `\n\nIt will also disappear from ${inCollections.length} collection${inCollections.length === 1 ? "" : "s"}: ${inCollections.map((c) => `"${c.title}"`).join(", ")}.`
    : "";
  const ok = await confirmDialog({
    title: "Delete this file?",
    body: `"${file.filename}" (${formatBytes(file.size)}) will be permanently deleted from your vault.${warning}\n\nThis cannot be undone.`,
    confirmLabel: "Delete File"
  });
  if (!ok) return;

  try {
    await deleteVideoById(file.id);
    state.selectedIds.delete(file.id);
    showToast("File deleted", "success");
    await loadAdminData();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function deleteSelectedFiles() {
  const files = state.videos.filter((v) => state.selectedIds.has(v.id));
  if (files.length === 0) return;

  const names = files.slice(0, 8).map((f) => `• ${f.filename}`).join("\n");
  const more = files.length > 8 ? `\n• …and ${files.length - 8} more` : "";
  const ok = await confirmDialog({
    title: `Delete ${files.length} file${files.length === 1 ? "" : "s"}?`,
    body: `These files will be permanently deleted from your vault and will disappear from any collection containing them:\n\n${names}${more}\n\nThis cannot be undone.`,
    confirmLabel: `Delete ${files.length} File${files.length === 1 ? "" : "s"}`
  });
  if (!ok) return;

  let deleted = 0;
  const failures = [];
  for (const file of files) {
    try {
      await deleteVideoById(file.id);
      state.selectedIds.delete(file.id);
      deleted++;
    } catch (err) {
      failures.push(`${file.filename}: ${err.message}`);
    }
  }
  if (deleted > 0) showToast(`Deleted ${deleted} file${deleted === 1 ? "" : "s"}`, "success");
  if (failures.length > 0) showToast(`Could not delete: ${failures.join("; ")}`, "error");
  await loadAdminData();
}

function updateSelectionBar() {
  const count = state.selectedIds.size;
  $("selection-bar").classList.toggle("hidden", count === 0 || !state.isAdmin);
  $("selection-count").textContent = `${count} selected`;
}

function renderFileCard(v) {
  const card = document.createElement("article");
  card.className = "video-card" + (state.selectedIds.has(v.id) ? " selected" : "");

  const thumb = document.createElement("div");
  thumb.className = "thumb-box";
  thumb.onclick = () => openWatchMode(v.id, true);

  const icon = getKindIcon(v.kind);
  if (v.hasThumb) {
    const img = document.createElement("img");
    img.src = getThumbUrl(v.id);
    img.alt = v.filename;
    img.loading = "lazy";
    img.onerror = () => { img.remove(); thumb.insertAdjacentHTML("afterbegin", `<span class="thumb-placeholder">${icon}</span>`); };
    thumb.appendChild(img);
  } else {
    thumb.innerHTML = `<span class="thumb-placeholder">${icon}</span>`;
  }

  if (v.kind === "video") {
    const play = document.createElement("div");
    play.className = "play-badge";
    play.textContent = "▶";
    thumb.appendChild(play);
  }

  const kindBadge = document.createElement("span");
  kindBadge.className = "kind-badge";
  kindBadge.textContent = getKindLabel(v.kind);
  thumb.appendChild(kindBadge);

  const check = document.createElement("input");
  check.type = "checkbox";
  check.className = "select-check";
  check.checked = state.selectedIds.has(v.id);
  check.setAttribute("aria-label", `Select ${v.filename}`);
  check.onclick = (e) => e.stopPropagation();
  check.onchange = () => {
    if (check.checked) state.selectedIds.add(v.id);
    else state.selectedIds.delete(v.id);
    card.classList.toggle("selected", check.checked);
    updateSelectionBar();
  };
  thumb.appendChild(check);

  const body = document.createElement("div");
  body.className = "video-body";

  const title = document.createElement("div");
  title.className = "video-title";
  title.title = v.filename;
  title.textContent = v.filename;

  const meta = document.createElement("div");
  meta.className = "video-meta";
  const inCount = collectionsContaining(v.id).length;
  meta.textContent = `${formatBytes(v.size)} • ${formatDate(v.uploadedAt)}${inCount ? ` • in ${inCount} collection${inCount === 1 ? "" : "s"}` : ""}`;

  const actions = document.createElement("div");
  actions.className = "video-actions";

  const btnWatch = document.createElement("button");
  btnWatch.className = "btn btn-sm btn-secondary";
  btnWatch.textContent = "Preview";
  btnWatch.onclick = () => openWatchMode(v.id, true);

  const btnShare = document.createElement("button");
  btnShare.className = "btn btn-sm btn-secondary";
  btnShare.textContent = "Share";
  btnShare.onclick = () => copyLink(buildShareUrl(v.id));

  const btnDl = document.createElement("a");
  btnDl.className = "btn btn-sm btn-secondary";
  btnDl.textContent = "Download";
  btnDl.href = getDownloadUrl(v.id);
  btnDl.setAttribute("download", v.filename);

  const btnDel = document.createElement("button");
  btnDel.className = "btn btn-sm btn-danger";
  btnDel.textContent = "Delete";
  btnDel.onclick = () => deleteSingleFile(v);

  actions.append(btnWatch, btnShare, btnDl, btnDel);
  body.append(title, meta, actions);
  card.append(thumb, body);
  return card;
}

function renderLibrary() {
  const container = $("library-container");
  container.className = state.viewMode === "grid" ? "video-grid" : "video-list";
  container.innerHTML = "";

  const q = $("search-input").value.trim().toLowerCase();
  const typeFilter = $("type-filter-select").value;
  const sort = $("sort-select").value;

  const filtered = state.videos.filter((v) => {
    const matchesName = v.filename.toLowerCase().includes(q);
    const matchesType = typeFilter === "all" || (v.kind || "video") === typeFilter;
    return matchesName && matchesType;
  });

  filtered.sort((a, b) => {
    if (sort === "oldest") return new Date(a.uploadedAt) - new Date(b.uploadedAt);
    if (sort === "largest") return b.size - a.size;
    if (sort === "smallest") return a.size - b.size;
    return new Date(b.uploadedAt) - new Date(a.uploadedAt);
  });

  if (filtered.length === 0) {
    container.innerHTML = `<div class="card empty-state"><p class="muted">${state.videos.length === 0 ? "No files uploaded yet. Tap Upload to add your first files." : "No matching files found."}</p></div>`;
    return;
  }
  filtered.forEach((v) => container.appendChild(renderFileCard(v)));
  updateSelectionBar();
}

// ---------- Collections (admin) ----------

function visibilityLabel(c) {
  if (!c.published) return "Draft";
  if (c.visibility === "password") return "Password";
  if (c.visibility === "expiring") return "Expiring";
  if (c.visibility === "public") return "Public";
  return "Unlisted";
}

function collectionPayload(c, overrides = {}) {
  return {
    title: c.title,
    description: c.description || "",
    template: c.template || "general",
    visibility: c.visibility || "unlisted",
    credits: c.credits || [],
    coverFileId: c.coverFileId || null,
    fileIds: c.fileIds || [],
    published: Boolean(c.published),
    expiresAt: c.expiresAt || null,
    ...overrides
  };
}

function renderCollections() {
  const container = $("collections-container");
  container.innerHTML = "";

  if (state.collections.length === 0) {
    container.innerHTML = `<div class="card empty-state">
      <div class="empty-icon">▦</div>
      <h2>No Collections Yet</h2>
      <p>Group files into a collection to share them all with one link — perfect for bounty entries that need a PDF, PNG, and design files together.</p>
      <button class="btn btn-primary" id="empty-new-collection-btn">+ New Collection</button>
    </div>`;
    $("empty-new-collection-btn").onclick = () => openCollectionEditor(null);
    return;
  }

  for (const c of state.collections) {
    const card = document.createElement("article");
    card.className = "collection-card";

    const cover = document.createElement("div");
    cover.className = "collection-card-cover";
    const coverFile = c.coverFileId ? fileById(c.coverFileId) : null;
    if (coverFile?.hasThumb) {
      const img = document.createElement("img");
      img.src = getThumbUrl(coverFile.id);
      img.alt = c.title;
      img.loading = "lazy";
      img.onerror = () => { cover.textContent = "▦"; };
      cover.appendChild(img);
    } else if (coverFile?.kind === "image") {
      const img = document.createElement("img");
      img.src = getStreamUrl(coverFile.id);
      img.alt = c.title;
      img.loading = "lazy";
      img.onerror = () => { cover.textContent = "▦"; };
      cover.appendChild(img);
    } else {
      cover.textContent = c.template === "bounty" ? "🏆" : "▦";
    }

    const body = document.createElement("div");
    body.className = "collection-card-body";

    const title = document.createElement("div");
    title.className = "collection-card-title";
    title.title = c.title;
    title.textContent = c.title;

    const pills = document.createElement("div");
    pills.className = "pill-row";
    const statusPill = document.createElement("span");
    statusPill.className = "status-pill" + (c.published ? "" : " neutral");
    statusPill.textContent = visibilityLabel(c);
    pills.appendChild(statusPill);
    if (c.template === "bounty") {
      const bountyPill = document.createElement("span");
      bountyPill.className = "status-pill";
      bountyPill.textContent = "Bounty";
      pills.appendChild(bountyPill);
    }

    const meta = document.createElement("div");
    meta.className = "collection-card-meta";
    meta.textContent = `${c.fileCount ?? (c.fileIds || []).length} files • /c/${c.slug} • Updated ${formatDate(c.updatedAt)}`;

    const actions = document.createElement("div");
    actions.className = "collection-card-actions";

    const btnEdit = document.createElement("button");
    btnEdit.className = "btn btn-sm btn-secondary";
    btnEdit.textContent = "Edit";
    btnEdit.onclick = () => openCollectionEditor(c);

    const btnCopy = document.createElement("button");
    btnCopy.className = "btn btn-sm btn-primary";
    btnCopy.textContent = "Copy Link";
    btnCopy.onclick = () => copyLink(buildCollectionShareUrl(c.slug));

    const btnToggle = document.createElement("button");
    btnToggle.className = "btn btn-sm btn-secondary";
    btnToggle.textContent = c.published ? "Unpublish" : "Publish";
    btnToggle.onclick = async () => {
      btnToggle.disabled = true;
      try {
        await updateCollection(c.slug, collectionPayload(c, { published: !c.published }));
        showToast(c.published ? "Collection unpublished" : "Collection published — share link is live", "success");
        await loadAdminData();
      } catch (err) {
        showToast(err.message, "error");
        btnToggle.disabled = false;
      }
    };

    const btnDelete = document.createElement("button");
    btnDelete.className = "btn btn-sm btn-danger";
    btnDelete.textContent = "Delete";
    btnDelete.onclick = () => deleteCollectionFlow(c);

    actions.append(btnEdit, btnCopy, btnToggle, btnDelete);
    body.append(title, pills, meta, actions);
    card.append(cover, body);
    container.appendChild(card);
  }
}

async function deleteCollectionFlow(c) {
  const ok = await confirmDialog({
    title: "Delete this collection?",
    body: `"${c.title}" and its share link (/c/${c.slug}) will be removed.\n\nAll ${(c.fileIds || []).length} file(s) stay safely in your vault — only the collection is deleted.`,
    confirmLabel: "Delete Collection"
  });
  if (!ok) return;

  try {
    await deleteCollection(c.slug);
    showToast("Collection deleted. Your files are still in the vault.", "success");
    if (state.currentView === "collection-editor") switchView("collections");
    await loadAdminData();
  } catch (err) {
    showToast(err.message, "error");
  }
}

function slugifyClient(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

// datetime-local inputs use local time, so format from local components
// instead of slicing a UTC ISO string.
function toLocalDateTimeInputValue(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function creditsToText(credits) {
  return (credits || [])
    .map((c) => (c.url ? `${c.label} | ${c.url}` : c.label))
    .join("\n");
}

function parseCreditsText(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const sep = line.lastIndexOf("|");
      if (sep === -1) return { label: line, url: "" };
      return { label: line.slice(0, sep).trim(), url: line.slice(sep + 1).trim() };
    })
    .filter((c) => c.label || c.url);
}

function openCollectionEditor(collection, presetFileIds = []) {
  state.editor = {
    slug: collection?.slug || null,
    fileIds: collection ? [...(collection.fileIds || [])] : [...presetFileIds],
    coverFileId: collection?.coverFileId || ""
  };

  $("editor-heading").textContent = collection ? "Edit Collection" : "New Collection";
  $("editor-subtitle").textContent = collection
    ? `Share link: /c/${collection.slug}`
    : "Group files into one shareable link";
  $("editor-title").value = collection?.title || "";
  $("editor-slug").value = collection?.slug || "";
  $("editor-slug").disabled = Boolean(collection);
  $("editor-description").value = collection?.description || "";
  $("editor-template").value = collection?.template || "general";
  $("editor-visibility").value = collection?.visibility || "unlisted";
  $("editor-password").value = "";
  $("editor-password").placeholder = collection?.hasPassword
    ? "Leave empty to keep the current password"
    : "Set a password";
  $("editor-expires").value = collection?.expiresAt
    ? toLocalDateTimeInputValue(new Date(collection.expiresAt))
    : "";
  $("editor-credits").value = creditsToText(collection?.credits);
  $("editor-published").checked = Boolean(collection?.published);
  $("editor-error").classList.add("hidden");
  $("editor-add-search").value = "";

  const isExisting = Boolean(collection);
  $("editor-copy-link-btn").classList.toggle("hidden", !isExisting);
  $("editor-preview-btn").classList.toggle("hidden", !isExisting);
  $("editor-delete-btn").classList.toggle("hidden", !isExisting);

  updateEditorVisibilityFields();
  updateEditorLinkPreview();
  renderEditorFiles();
  switchView("collection-editor");
}

function updateEditorVisibilityFields() {
  const visibility = $("editor-visibility").value;
  $("editor-password-wrap").classList.toggle("hidden", visibility !== "password");
  $("editor-expiry-wrap").classList.toggle("hidden", visibility !== "expiring");
}

function updateEditorLinkPreview() {
  const slug = slugifyClient($("editor-slug").value || $("editor-title").value) || "your-collection";
  $("editor-link-preview").textContent = `${getApiBaseUrl()}/c/${slug}`;
}

function renderEditorFiles() {
  const wrap = $("editor-files");
  wrap.innerHTML = "";
  const ids = state.editor.fileIds;
  $("editor-files-count").textContent = `${ids.length} file${ids.length === 1 ? "" : "s"}`;

  if (ids.length === 0) {
    wrap.innerHTML = `<p class="muted small">No files yet. Add files from your vault below, or upload new ones first.</p>`;
  }

  ids.forEach((id, index) => {
    const file = fileById(id);
    const row = document.createElement("div");
    row.className = "editor-file-row";

    const main = document.createElement("div");
    main.className = "file-main";
    const name = document.createElement("div");
    name.className = "file-name";
    name.textContent = file ? `${getKindIcon(file.kind)} ${file.filename}` : `Missing file (${id})`;
    const meta = document.createElement("div");
    meta.className = "file-meta";
    meta.textContent = file ? `${getKindLabel(file.kind)} • ${formatBytes(file.size)}` : "This file was deleted from the vault";
    main.append(name, meta);

    const up = document.createElement("button");
    up.className = "icon-btn";
    up.textContent = "↑";
    up.title = "Move up";
    up.disabled = index === 0;
    up.onclick = () => {
      [ids[index - 1], ids[index]] = [ids[index], ids[index - 1]];
      renderEditorFiles();
    };

    const down = document.createElement("button");
    down.className = "icon-btn";
    down.textContent = "↓";
    down.title = "Move down";
    down.disabled = index === ids.length - 1;
    down.onclick = () => {
      [ids[index + 1], ids[index]] = [ids[index], ids[index + 1]];
      renderEditorFiles();
    };

    const remove = document.createElement("button");
    remove.className = "btn btn-sm btn-secondary";
    remove.textContent = "Remove from Collection";
    remove.title = "The file stays in your vault";
    remove.onclick = () => {
      state.editor.fileIds = ids.filter((x) => x !== id);
      renderEditorFiles();
      showToast("Removed from collection. The file is still in your vault.");
    };

    row.append(main, up, down, remove);
    wrap.appendChild(row);
  });

  // Cover picker follows the files currently in the collection.
  const coverSelect = $("editor-cover");
  coverSelect.innerHTML = `<option value="">No cover</option>`;
  for (const id of ids) {
    const file = fileById(id);
    if (!file) continue;
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = file.filename;
    coverSelect.appendChild(opt);
  }
  coverSelect.value = ids.includes(state.editor.coverFileId) ? state.editor.coverFileId : "";
  coverSelect.onchange = () => { state.editor.coverFileId = coverSelect.value; };

  renderEditorAddFiles();
}

function renderEditorAddFiles() {
  const wrap = $("editor-add-files");
  wrap.innerHTML = "";
  const q = $("editor-add-search").value.trim().toLowerCase();
  const available = state.videos.filter(
    (v) => !state.editor.fileIds.includes(v.id) && v.filename.toLowerCase().includes(q)
  );

  if (available.length === 0) {
    wrap.innerHTML = `<p class="muted small">${state.videos.length === 0 ? "Your vault is empty. Upload files first." : "No more vault files match."}</p>`;
    return;
  }

  for (const file of available.slice(0, 60)) {
    const row = document.createElement("div");
    row.className = "editor-file-row";
    const main = document.createElement("div");
    main.className = "file-main";
    const name = document.createElement("div");
    name.className = "file-name";
    name.textContent = `${getKindIcon(file.kind)} ${file.filename}`;
    const meta = document.createElement("div");
    meta.className = "file-meta";
    meta.textContent = `${getKindLabel(file.kind)} • ${formatBytes(file.size)}`;
    main.append(name, meta);

    const add = document.createElement("button");
    add.className = "btn btn-sm btn-primary";
    add.textContent = "Add";
    add.onclick = () => {
      state.editor.fileIds.push(file.id);
      renderEditorFiles();
    };

    row.append(main, add);
    wrap.appendChild(row);
  }
  if (available.length > 60) {
    const note = document.createElement("p");
    note.className = "muted small";
    note.textContent = `Showing 60 of ${available.length} files. Search to narrow the list.`;
    wrap.appendChild(note);
  }
}

async function saveCollection() {
  const errorEl = $("editor-error");
  errorEl.classList.add("hidden");

  const title = $("editor-title").value.trim();
  if (!title) {
    errorEl.textContent = "Give the collection a title first.";
    errorEl.classList.remove("hidden");
    $("editor-title").focus();
    return;
  }

  const visibility = $("editor-visibility").value;
  const payload = {
    title,
    description: $("editor-description").value.trim(),
    template: $("editor-template").value,
    visibility,
    credits: parseCreditsText($("editor-credits").value),
    coverFileId: $("editor-cover").value || null,
    fileIds: [...state.editor.fileIds],
    published: $("editor-published").checked,
    expiresAt: visibility === "expiring" && $("editor-expires").value
      ? new Date($("editor-expires").value).toISOString()
      : null
  };
  if (visibility === "password" && $("editor-password").value) {
    payload.password = $("editor-password").value;
  }
  if (!state.editor.slug && $("editor-slug").value.trim()) {
    payload.slug = slugifyClient($("editor-slug").value);
  }

  const saveBtn = $("editor-save-btn");
  saveBtn.disabled = true;
  saveBtn.textContent = "Saving...";
  try {
    const result = state.editor.slug
      ? await updateCollection(state.editor.slug, payload)
      : await createCollection(payload);
    const saved = result.collection;
    showToast(
      saved.published ? "Collection saved and published. Copy the share link to send it." : "Collection saved as draft.",
      "success"
    );
    await loadAdminData();
    openCollectionEditor(state.collections.find((c) => c.slug === saved.slug) || saved);
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove("hidden");
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = "Save Collection";
  }
}

function openAddToCollectionModal() {
  const ids = [...state.selectedIds];
  if (ids.length === 0) return;
  $("add-to-collection-subtitle").textContent =
    `Choose a collection for ${ids.length} selected file${ids.length === 1 ? "" : "s"}, or start a new one.`;

  const list = $("add-to-collection-list");
  list.innerHTML = "";
  if (state.collections.length === 0) {
    list.innerHTML = `<p class="muted small">You have no collections yet.</p>`;
  }
  for (const c of state.collections) {
    const item = document.createElement("button");
    item.className = "pick-item";
    const left = document.createElement("span");
    left.textContent = c.title;
    const right = document.createElement("span");
    right.className = "muted small";
    right.textContent = `${(c.fileIds || []).length} files • ${visibilityLabel(c)}`;
    item.append(left, right);
    item.onclick = async () => {
      item.disabled = true;
      try {
        const merged = [...new Set([...(c.fileIds || []), ...ids])];
        await updateCollection(c.slug, collectionPayload(c, { fileIds: merged }));
        $("add-to-collection-modal").classList.add("hidden");
        state.selectedIds.clear();
        updateSelectionBar();
        showToast(`Added to "${c.title}"`, "success");
        await loadAdminData();
      } catch (err) {
        showToast(err.message, "error");
        item.disabled = false;
      }
    };
    list.appendChild(item);
  }
  $("add-to-collection-modal").classList.remove("hidden");
}

// ---------- Bulk upload queue ----------

function addFilesToQueue(fileList) {
  const files = [...fileList];
  if (files.length === 0) return;
  let added = 0;
  for (const file of files) {
    const err = validateFile(file);
    if (err) {
      showToast(`${file.name}: ${err}`, "error");
      continue;
    }
    state.uploadQueue.push({
      key: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      file,
      status: "queued",
      percent: 0,
      speedBps: 0,
      uploader: null,
      error: "",
      created: null
    });
    added++;
  }
  if (added > 0) {
    showToast(`${added} file${added === 1 ? "" : "s"} added to the upload queue`);
    renderUploadQueue();
  }
}

function queueSummaryText() {
  const total = state.uploadQueue.length;
  const done = state.uploadQueue.filter((i) => i.status === "done").length;
  const failed = state.uploadQueue.filter((i) => i.status === "failed").length;
  const active = state.uploadQueue.filter((i) => i.status === "uploading").length;
  let text = `${done}/${total} uploaded`;
  if (active) text += ` • ${active} in progress`;
  if (failed) text += ` • ${failed} failed`;
  return text;
}

function renderUploadQueue() {
  const wrap = $("upload-queue-wrap");
  const list = $("upload-queue");
  wrap.classList.toggle("hidden", state.uploadQueue.length === 0);
  $("upload-queue-summary").textContent = queueSummaryText();
  list.innerHTML = "";

  const uploadedIds = state.uploadQueue.filter((i) => i.status === "done" && i.created?.id);
  $("queue-to-collection-btn").classList.toggle("hidden", uploadedIds.length === 0);
  $("start-upload-btn").disabled =
    state.uploadsRunning || !state.uploadQueue.some((i) => i.status === "queued");

  for (const item of state.uploadQueue) {
    const row = document.createElement("div");
    row.className = "queue-item";
    row.dataset.key = item.key;

    const top = document.createElement("div");
    top.className = "queue-item-row";
    const main = document.createElement("div");
    main.className = "file-main";
    const name = document.createElement("div");
    name.className = "queue-item-name";
    name.title = item.file.name;
    name.textContent = item.file.name;
    const meta = document.createElement("div");
    meta.className = "queue-item-meta";
    const statusText = {
      queued: "Waiting",
      uploading: `Uploading • ${formatBytes(item.speedBps)}/s`,
      done: "Uploaded ✓",
      failed: `Failed: ${item.error}`,
      cancelled: "Cancelled"
    }[item.status];
    meta.textContent = `${formatBytes(item.file.size)} • ${statusText}`;
    main.append(name, meta);

    const actions = document.createElement("div");
    actions.className = "queue-item-actions";
    if (item.status === "uploading") {
      const cancel = document.createElement("button");
      cancel.className = "btn btn-sm btn-danger";
      cancel.textContent = "Cancel";
      cancel.onclick = async () => { if (item.uploader) await item.uploader.abort(); };
      actions.appendChild(cancel);
    } else if (item.status === "queued") {
      const remove = document.createElement("button");
      remove.className = "btn btn-sm btn-secondary";
      remove.textContent = "Remove";
      remove.onclick = () => {
        state.uploadQueue = state.uploadQueue.filter((i) => i.key !== item.key);
        renderUploadQueue();
      };
      actions.appendChild(remove);
    } else if (item.status === "failed" || item.status === "cancelled") {
      const retry = document.createElement("button");
      retry.className = "btn btn-sm btn-primary";
      retry.textContent = "Retry";
      retry.onclick = () => {
        item.status = "queued";
        item.percent = 0;
        item.error = "";
        renderUploadQueue();
        runUploadQueue();
      };
      actions.appendChild(retry);
    }
    top.append(main, actions);

    const bar = document.createElement("div");
    bar.className = "progress-bar";
    const fill = document.createElement("div");
    fill.className = "progress-fill" + (item.status === "done" ? " done" : item.status === "failed" ? " failed" : "");
    fill.style.width = `${item.status === "done" ? 100 : item.percent}%`;
    bar.appendChild(fill);

    const stats = document.createElement("div");
    stats.className = "progress-stats";
    const pct = document.createElement("span");
    pct.textContent = `${item.status === "done" ? 100 : item.percent}%`;
    stats.appendChild(pct);

    row.append(top, bar, stats);
    list.appendChild(row);
  }
}

async function uploadQueueItem(item) {
  item.status = "uploading";
  item.percent = 0;
  const uploader = new VideoUploader();
  item.uploader = uploader;
  renderUploadQueue();
  try {
    item.created = await uploader.upload(item.file, ({ percent, speedBps }) => {
      item.percent = percent;
      item.speedBps = speedBps;
      // Update only this row on progress ticks so buttons stay clickable.
      const row = document.querySelector(`.queue-item[data-key="${item.key}"]`);
      if (row) {
        row.querySelector(".progress-fill").style.width = `${percent}%`;
        row.querySelector(".progress-stats span").textContent = `${percent}%`;
        row.querySelector(".queue-item-meta").textContent =
          `${formatBytes(item.file.size)} • Uploading • ${formatBytes(speedBps)}/s`;
      }
    });
    item.status = "done";
    item.percent = 100;
  } catch (err) {
    if (err.name === "AbortError") {
      item.status = "cancelled";
    } else {
      item.status = "failed";
      item.error = err.message || "Upload failed";
    }
  } finally {
    item.uploader = null;
    renderUploadQueue();
  }
}

async function runUploadQueue() {
  if (state.uploadsRunning) return;
  state.uploadsRunning = true;
  renderUploadQueue();

  const workers = Array.from({ length: MAX_PARALLEL_UPLOADS }, async () => {
    for (;;) {
      const next = state.uploadQueue.find((i) => i.status === "queued");
      if (!next) return;
      await uploadQueueItem(next);
    }
  });
  await Promise.all(workers);

  state.uploadsRunning = false;
  renderUploadQueue();

  const done = state.uploadQueue.filter((i) => i.status === "done").length;
  const failed = state.uploadQueue.filter((i) => i.status === "failed").length;
  if (done > 0) showToast(`${done} file${done === 1 ? "" : "s"} uploaded to your vault`, "success");
  if (failed > 0) showToast(`${failed} upload${failed === 1 ? "" : "s"} failed — use Retry in the queue`, "error");
  if (done > 0) await loadAdminData();
  renderUploadQueue();
}

// ---------- Public collection page (?c=<slug>) ----------

function downloadAllSequentially(files) {
  files.forEach((file, index) => {
    setTimeout(() => {
      const a = document.createElement("a");
      a.href = getDownloadUrl(file.id);
      a.setAttribute("download", file.filename);
      document.body.appendChild(a);
      a.click();
      a.remove();
    }, index * 700);
  });
  showToast(`Downloading ${files.length} file${files.length === 1 ? "" : "s"} one by one. Allow multiple downloads if your browser asks.`);
}

function renderPublicCollection(collection) {
  state.publicCollection = collection;
  $("collection-password-card").classList.add("hidden");
  $("collection-error").classList.add("hidden");
  $("collection-content").classList.remove("hidden");

  $("collection-badge").textContent = collection.template === "bounty" ? "Bounty Entry" : "Collection";
  document.title = `${collection.title} — DropVault`;
  $("collection-title").textContent = collection.title;
  $("collection-description").textContent = collection.description || "";
  $("collection-description").classList.toggle("hidden", !collection.description);

  const files = collection.files || [];
  const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
  $("collection-meta").textContent =
    `${files.length} file${files.length === 1 ? "" : "s"} • ${formatBytes(totalBytes)} total • Free to download`;

  const coverWrap = $("collection-cover");
  coverWrap.innerHTML = "";
  const cover = files.find((f) => f.id === collection.coverFileId);
  if (cover?.kind === "video") {
    const video = document.createElement("video");
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    if (cover.hasThumb) video.poster = getThumbUrl(cover.id);
    video.src = getStreamUrl(cover.id);
    coverWrap.appendChild(video);
    coverWrap.classList.remove("hidden");
  } else if (cover?.hasThumb || cover?.kind === "image") {
    const img = document.createElement("img");
    img.src = cover.hasThumb ? getThumbUrl(cover.id) : getStreamUrl(cover.id);
    img.alt = cover.filename;
    img.onerror = () => coverWrap.classList.add("hidden");
    coverWrap.appendChild(img);
    coverWrap.classList.remove("hidden");
  } else {
    coverWrap.classList.add("hidden");
  }

  const list = $("collection-files");
  list.innerHTML = "";
  if (files.length === 0) {
    list.innerHTML = `<div class="card empty-state"><p class="muted">This collection has no files yet.</p></div>`;
  }
  for (const file of files) {
    const wrap = document.createElement("div");

    const row = document.createElement("article");
    row.className = "collection-file";

    const thumb = document.createElement("div");
    thumb.className = "thumb";
    if (file.hasThumb) {
      const img = document.createElement("img");
      img.src = getThumbUrl(file.id);
      img.alt = "";
      img.loading = "lazy";
      img.onerror = () => { thumb.textContent = getKindIcon(file.kind); };
      thumb.appendChild(img);
    } else {
      thumb.textContent = getKindIcon(file.kind);
    }

    const main = document.createElement("div");
    main.className = "file-main";
    const name = document.createElement("div");
    name.className = "file-name";
    name.title = file.filename;
    name.textContent = file.filename;
    const meta = document.createElement("div");
    meta.className = "file-meta";
    meta.textContent = `${getKindLabel(file.kind)} • ${formatBytes(file.size)}`;
    main.append(name, meta);

    const dl = document.createElement("a");
    dl.className = "btn btn-secondary";
    dl.textContent = "Download";
    dl.href = getDownloadUrl(file.id);
    dl.setAttribute("download", file.filename);

    row.append(thumb, main, dl);
    wrap.appendChild(row);

    // Inline previews so visitors can look before downloading.
    const mime = (file.mimeType || "").toLowerCase();
    const preview = document.createElement("div");
    preview.className = "file-preview";
    if (file.kind === "video" && file.id !== cover?.id) {
      const video = document.createElement("video");
      video.controls = true;
      video.playsInline = true;
      video.preload = "metadata";
      if (file.hasThumb) video.poster = getThumbUrl(file.id);
      video.src = getStreamUrl(file.id);
      preview.appendChild(video);
    } else if (file.kind === "audio") {
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "metadata";
      audio.src = getStreamUrl(file.id);
      preview.appendChild(audio);
    } else if (mime === "application/pdf" || file.filename.toLowerCase().endsWith(".pdf")) {
      const frame = document.createElement("iframe");
      frame.title = `Preview of ${file.filename}`;
      frame.src = getStreamUrl(file.id);
      preview.appendChild(frame);
    } else if (file.kind === "image" && file.id !== cover?.id && !file.hasThumb) {
      const img = document.createElement("img");
      img.src = getStreamUrl(file.id);
      img.alt = file.filename;
      img.loading = "lazy";
      preview.appendChild(img);
    }
    if (preview.childNodes.length > 0) wrap.appendChild(preview);

    list.appendChild(wrap);
  }

  const credits = (collection.credits || []).filter((c) => c.label || c.url);
  $("collection-credits-wrap").classList.toggle("hidden", credits.length === 0);
  const creditsList = $("collection-credits");
  creditsList.innerHTML = "";
  for (const credit of credits) {
    const li = document.createElement("li");
    if (credit.url) {
      const a = document.createElement("a");
      a.href = credit.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = credit.label || credit.url;
      li.appendChild(a);
    } else {
      li.textContent = credit.label;
    }
    creditsList.appendChild(li);
  }

  $("collection-download-all-btn").disabled = files.length === 0;
  $("collection-download-all-btn").textContent = `⬇ Download All (${files.length})`;
  $("collection-download-all-btn").onclick = () => downloadAllSequentially(files);
  $("collection-copy-btn").onclick = () => copyLink(buildCollectionShareUrl(collection.slug));
}

async function openPublicCollection(slug, password = "") {
  state.publicSlug = slug;
  switchView("collection");
  $("collection-content").classList.add("hidden");
  $("collection-error").classList.add("hidden");
  $("collection-password-card").classList.add("hidden");

  try {
    const collection = await fetchPublicCollection(slug, password);
    renderPublicCollection(collection);
  } catch (err) {
    if (err.passwordRequired) {
      $("collection-password-card").classList.remove("hidden");
      const errorEl = $("collection-password-error");
      if (password) {
        errorEl.textContent = "Incorrect password. Please try again.";
        errorEl.classList.remove("hidden");
      } else {
        errorEl.classList.add("hidden");
      }
      $("collection-password-input").focus();
    } else {
      $("collection-error").classList.remove("hidden");
      document.title = "Collection Not Found — DropVault";
    }
  }
}

async function openWatchMode(fileId, pushHistory = false) {
  if (pushHistory) {
    const u = new URL(window.location.href);
    u.search = `?v=${encodeURIComponent(fileId)}`;
    history.pushState({ v: fileId }, "", u);
  }
  switchView("watch");
  await loadWatchView(fileId, { onCopy: copyLink, onToast: showToast });
}

// ---------- Data loading ----------

async function loadAdminData() {
  if (!state.isAdmin) return;
  try {
    const [videosData, collectionsData] = await Promise.all([
      fetchVideos(),
      fetchCollections().catch(() => ({ collections: state.collections }))
    ]);
    state.videos = videosData.videos || [];
    state.totalBytes = videosData.totalBytes || 0;
    state.collections = collectionsData.collections || [];
    // Drop selections for files that no longer exist.
    const existing = new Set(state.videos.map((v) => v.id));
    state.selectedIds = new Set([...state.selectedIds].filter((id) => existing.has(id)));
    renderStats();
    renderLibrary();
    renderCollections();
    updateSelectionBar();
  } catch (err) {
    if (err.status === 401) {
      state.isAdmin = false;
      setAuthToken("");
      updateAuthUI();
      switchView(state.currentView);
    } else {
      showToast(err.message, "error");
    }
  }
}

// ---------- Events ----------

function setupEvents() {
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      clearShareParams();
      document.title = "DropVault — Personal Cloud & File Hosting";
      switchView(btn.dataset.view);
    });
  });

  document.querySelectorAll("[data-goto]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.goto));
  });

  $("back-to-app-btn").onclick = () => {
    clearShareParams();
    document.title = "DropVault — Personal Cloud & File Hosting";
    switchView("vault");
  };
  $("collection-back-btn").onclick = () => {
    clearShareParams();
    document.title = "DropVault — Personal Cloud & File Hosting";
    switchView("collections");
  };

  // Vault toolbar + selection
  $("search-input").oninput = renderLibrary;
  $("type-filter-select").onchange = renderLibrary;
  $("sort-select").onchange = renderLibrary;
  $("refresh-videos-btn").onclick = loadAdminData;
  $("mode-grid-btn").onclick = () => {
    state.viewMode = "grid";
    $("mode-grid-btn").classList.add("active");
    $("mode-list-btn").classList.remove("active");
    renderLibrary();
  };
  $("mode-list-btn").onclick = () => {
    state.viewMode = "list";
    $("mode-list-btn").classList.add("active");
    $("mode-grid-btn").classList.remove("active");
    renderLibrary();
  };
  $("selection-clear-btn").onclick = () => {
    state.selectedIds.clear();
    renderLibrary();
    updateSelectionBar();
  };
  $("selection-delete-btn").onclick = deleteSelectedFiles;
  $("selection-collection-btn").onclick = openAddToCollectionModal;
  $("add-to-collection-cancel-btn").onclick = () =>
    $("add-to-collection-modal").classList.add("hidden");
  $("add-to-collection-new-btn").onclick = () => {
    $("add-to-collection-modal").classList.add("hidden");
    openCollectionEditor(null, [...state.selectedIds]);
    state.selectedIds.clear();
    renderLibrary();
    updateSelectionBar();
  };

  // Collections + editor
  $("new-collection-btn").onclick = () => openCollectionEditor(null);
  $("editor-back-btn").onclick = () => switchView("collections");
  $("editor-title").oninput = updateEditorLinkPreview;
  $("editor-slug").oninput = updateEditorLinkPreview;
  $("editor-visibility").onchange = updateEditorVisibilityFields;
  $("editor-add-search").oninput = renderEditorAddFiles;
  $("editor-save-btn").onclick = saveCollection;
  $("editor-copy-link-btn").onclick = () => {
    if (state.editor?.slug) copyLink(buildCollectionShareUrl(state.editor.slug));
  };
  $("editor-preview-btn").onclick = () => {
    if (!state.editor?.slug) return;
    if (!$("editor-published").checked) {
      showToast("This collection is still a draft. Publish and save it before previewing the public page.", "error");
      return;
    }
    window.open(buildCollectionPageUrl(state.editor.slug), "_blank", "noopener");
  };
  $("editor-delete-btn").onclick = () => {
    const collection = state.collections.find((c) => c.slug === state.editor?.slug);
    if (collection) deleteCollectionFlow(collection);
  };

  // Bulk upload
  const dz = $("drop-zone");
  $("video-file-input").onchange = (e) => {
    addFilesToQueue(e.target.files);
    e.target.value = "";
  };
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("dragover"); };
  dz.ondragleave = () => dz.classList.remove("dragover");
  dz.ondrop = (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    addFilesToQueue(e.dataTransfer.files);
  };
  $("start-upload-btn").onclick = runUploadQueue;
  $("clear-queue-btn").onclick = () => {
    state.uploadQueue = state.uploadQueue.filter(
      (i) => i.status === "queued" || i.status === "uploading"
    );
    renderUploadQueue();
  };
  $("queue-to-collection-btn").onclick = () => {
    const ids = state.uploadQueue
      .filter((i) => i.status === "done" && i.created?.id)
      .map((i) => i.created.id);
    if (ids.length > 0) openCollectionEditor(null, ids);
  };
  window.addEventListener("beforeunload", (e) => {
    if (state.uploadQueue.some((i) => i.status === "uploading")) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // Public collection password unlock
  $("collection-password-form").onsubmit = (e) => {
    e.preventDefault();
    if (state.publicSlug) {
      openPublicCollection(state.publicSlug, $("collection-password-input").value);
    }
  };

  // Settings
  $("api-url-input").value = getApiBaseUrl();
  $("save-settings-btn").onclick = () => {
    setApiBaseUrl($("api-url-input").value);
    $("settings-feedback").textContent = "Saved Worker URL.";
    showToast("Settings saved", "success");
  };
  $("test-api-btn").onclick = async () => {
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/health`);
      const data = await res.json();
      $("settings-feedback").textContent = data.ok ? "Connected to DropVault Worker!" : "Unexpected response";
    } catch (err) {
      $("settings-feedback").textContent = `Connection failed: ${err.message}`;
    }
  };

  // Confirm dialog
  $("confirm-ok-btn").onclick = () => closeConfirm(true);
  $("confirm-cancel-btn").onclick = () => closeConfirm(false);

  // Auth
  const openLogin = () => {
    $("login-error").classList.add("hidden");
    $("admin-password-input").value = "";
    $("login-modal").classList.remove("hidden");
    $("admin-password-input").focus();
  };
  const closeLogin = () => $("login-modal").classList.add("hidden");

  const handleAuthBtn = () => {
    if (state.isAdmin) {
      setAuthToken("");
      state.isAdmin = false;
      state.videos = [];
      state.collections = [];
      state.selectedIds.clear();
      updateAuthUI();
      updateSelectionBar();
      switchView(isPublicRoute() ? state.currentView : "vault");
      showToast("Signed out");
    } else {
      openLogin();
    }
  };

  $("auth-action-btn").onclick = handleAuthBtn;
  $("mobile-auth-btn").onclick = handleAuthBtn;
  $("locked-signin-btn").onclick = openLogin;
  $("close-login-btn").onclick = closeLogin;

  $("login-form").onsubmit = async (e) => {
    e.preventDefault();
    $("login-error").classList.add("hidden");
    $("submit-login-btn").disabled = true;
    try {
      await loginAdmin($("admin-password-input").value);
      state.isAdmin = true;
      closeLogin();
      updateAuthUI();
      showToast("Signed in as owner", "success");
      if (!isPublicRoute()) switchView("vault");
      await loadAdminData();
    } catch (err) {
      $("login-error").textContent = err.message;
      $("login-error").classList.remove("hidden");
    } finally {
      $("submit-login-btn").disabled = false;
    }
  };
}

async function init() {
  setupEvents();
  if (getAuthToken()) {
    state.isAdmin = await verifySession();
  }
  updateAuthUI();

  const params = new URLSearchParams(window.location.search);
  const collectionSlug = params.get("c");
  const fileId = params.get("v");

  if (collectionSlug) {
    await openPublicCollection(collectionSlug);
    if (state.isAdmin) await loadAdminData();
    return;
  }
  if (fileId) {
    await openWatchMode(fileId, false);
    if (state.isAdmin) await loadAdminData();
    return;
  }

  switchView("vault");
  if (state.isAdmin) await loadAdminData();
}

window.addEventListener("popstate", () => {
  const params = new URLSearchParams(window.location.search);
  if (params.get("c")) openPublicCollection(params.get("c"));
  else if (params.get("v")) openWatchMode(params.get("v"), false);
  else {
    document.body.classList.remove("public-mode");
    document.title = "DropVault — Personal Cloud & File Hosting";
    switchView(state.isAdmin ? "vault" : "locked");
  }
});

init();
