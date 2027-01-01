import { DEFAULT_CONFIG, getApiBaseUrl, setApiBaseUrl } from "./config.js";
import { getAuthToken, setAuthToken, loginAdmin, verifySession, fetchVideos, deleteVideoById } from "./api.js";
import { VideoUploader, validateFile } from "./uploader.js";
import { formatBytes, formatDate, getKindIcon, buildShareUrl, getDownloadUrl, getThumbUrl, loadWatchView } from "./player.js";

const state = {
  isAdmin: false,
  currentView: "dashboard",
  videos: [],
  totalBytes: 0,
  viewMode: "grid",
  selectedFile: null,
  uploader: null
};

const $ = (id) => document.getElementById(id);

function showToast(msg, type = "info") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  $("toast-container").appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

async function copyLink(url) {
  try {
    await navigator.clipboard.writeText(url);
    showToast("Link copied!", "success");
  } catch {
    window.prompt("Copy this link:", url);
  }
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
}

function switchView(view) {
  state.currentView = view;
  document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
  document.querySelectorAll(".nav-item, .mnav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
  });

  if (view === "watch") {
    $("view-watch").classList.remove("hidden");
    return;
  }

  if (!state.isAdmin && view !== "settings") {
    $("view-locked").classList.remove("hidden");
    return;
  }

  $(`view-${view}`).classList.remove("hidden");
}

function renderVideoCard(v) {
  const card = document.createElement("article");
  card.className = "video-card";

  const thumb = document.createElement("div");
  thumb.className = "thumb-box";
  thumb.onclick = () => openWatchMode(v.id, true);

  const icon = getKindIcon(v.kind);

  if (v.hasThumb) {
    const img = document.createElement("img");
    img.src = getThumbUrl(v.id);
    img.alt = v.filename;
    img.loading = "lazy";
    img.onerror = () => { img.remove(); thumb.innerHTML = `<span class="thumb-placeholder">${icon}</span>`; };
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

  const body = document.createElement("div");
  body.className = "video-body";

  const title = document.createElement("div");
  title.className = "video-title";
  title.title = v.filename;
  title.textContent = v.filename;

  const meta = document.createElement("div");
  meta.className = "video-meta";
  meta.textContent = `${formatBytes(v.size)} • ${formatDate(v.uploadedAt)}`;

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
  btnDel.onclick = async () => {
    if (!confirm(`Delete "${v.filename}" permanently from R2?`)) return;
    try {
      await deleteVideoById(v.id);
      showToast("File deleted", "success");
      await loadLibrary();
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  actions.append(btnWatch, btnShare, btnDl, btnDel);
  body.append(title, meta, actions);
  card.append(thumb, body);
  return card;
}

function renderDashboard() {
  $("stat-total-videos").textContent = String(state.videos.length);
  $("stat-storage-used").textContent = formatBytes(state.totalBytes);

  const freeLeft = Math.max(0, DEFAULT_CONFIG.FREE_TIER_BYTES - state.totalBytes);
  $("stat-storage-free").textContent = formatBytes(freeLeft);
  const pct = Math.min(100, (state.totalBytes / DEFAULT_CONFIG.FREE_TIER_BYTES) * 100);
  $("storage-meter-fill").style.width = `${pct.toFixed(1)}%`;

  const recentEl = $("recent-uploads-list");
  recentEl.innerHTML = "";
  const recent = state.videos.slice(0, 4);
  if (recent.length === 0) {
    recentEl.innerHTML = `<div class="card empty-state"><p class="muted">No files uploaded yet.</p></div>`;
    return;
  }
  recent.forEach((v) => recentEl.appendChild(renderVideoCard(v)));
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
    container.innerHTML = `<div class="card empty-state"><p class="muted">No matching files found.</p></div>`;
    return;
  }
  filtered.forEach((v) => container.appendChild(renderVideoCard(v)));
}

async function loadLibrary() {
  if (!state.isAdmin) return;
  try {
    const data = await fetchVideos();
    state.videos = data.videos || [];
    state.totalBytes = data.totalBytes || 0;
    renderDashboard();
    renderLibrary();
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

async function openWatchMode(videoId, pushHistory = false) {
  if (pushHistory) {
    const u = new URL(window.location.href);
    u.searchParams.set("v", videoId);
    history.pushState({ v: videoId }, "", u);
  }
  $("back-to-app-btn").classList.toggle("hidden", !state.isAdmin);
  switchView("watch");
  await loadWatchView(videoId, { onCopy: copyLink, onToast: showToast });
}

function handleFileSelect(file) {
  const err = validateFile(file);
  if (err) {
    showToast(err, "error");
    return;
  }
  state.selectedFile = file;
  $("upload-file-info").classList.remove("hidden");
  $("upload-filename").textContent = file.name;
  $("upload-filesize").textContent = formatBytes(file.size);
  $("upload-status-pill").textContent = "Ready";
  $("upload-progress-fill").style.width = "0%";
  $("upload-percent").textContent = "0%";
  $("upload-speed").textContent = "—";
  $("start-upload-btn").disabled = false;
}

function setupEvents() {
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const u = new URL(window.location.href);
      if (u.searchParams.has("v")) {
        u.searchParams.delete("v");
        history.pushState({}, "", u);
      }
      $("main-player").pause();
      $("audio-preview").pause();
      switchView(btn.dataset.view);
    });
  });

  document.querySelectorAll("[data-goto]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.goto));
  });

  $("back-to-app-btn").onclick = () => {
    const u = new URL(window.location.href);
    u.searchParams.delete("v");
    history.pushState({}, "", u);
    $("main-player").pause();
    $("audio-preview").pause();
    switchView("videos");
  };

  $("search-input").oninput = renderLibrary;
  $("type-filter-select").onchange = renderLibrary;
  $("sort-select").onchange = renderLibrary;
  $("refresh-videos-btn").onclick = loadLibrary;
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

  const dz = $("drop-zone");
  $("video-file-input").onchange = (e) => handleFileSelect(e.target.files[0]);
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("dragover"); };
  dz.ondragleave = () => dz.classList.remove("dragover");
  dz.ondrop = (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    handleFileSelect(e.dataTransfer.files[0]);
  };

  $("start-upload-btn").onclick = async () => {
    if (!state.selectedFile) return;
    const uploader = new VideoUploader();
    state.uploader = uploader;
    $("start-upload-btn").disabled = true;
    $("cancel-upload-btn").classList.remove("hidden");
    $("upload-status-pill").textContent = "Uploading...";

    const preventLeave = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", preventLeave);

    try {
      await uploader.upload(state.selectedFile, ({ percent, speedBps }) => {
        $("upload-progress-fill").style.width = `${percent}%`;
        $("upload-percent").textContent = `${percent}%`;
        $("upload-speed").textContent = `${formatBytes(speedBps)}/s`;
      });
      $("upload-status-pill").textContent = "Completed";
      showToast("File uploaded to R2!", "success");
      await loadLibrary();
    } catch (err) {
      $("upload-status-pill").textContent = err.name === "AbortError" ? "Cancelled" : "Failed";
      showToast(err.message || "Upload failed", "error");
      $("start-upload-btn").disabled = false;
    } finally {
      window.removeEventListener("beforeunload", preventLeave);
      $("cancel-upload-btn").classList.add("hidden");
      state.uploader = null;
    }
  };

  $("cancel-upload-btn").onclick = async () => {
    if (state.uploader) await state.uploader.abort();
  };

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
      updateAuthUI();
      switchView(state.currentView);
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
      const params = new URLSearchParams(window.location.search);
      if (params.get("v")) {
        $("back-to-app-btn").classList.remove("hidden");
      } else {
        switchView("dashboard");
      }
      await loadLibrary();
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

  const videoId = new URLSearchParams(window.location.search).get("v");
  if (videoId) {
    await openWatchMode(videoId, false);
    if (state.isAdmin) await loadLibrary();
    return;
  }

  switchView("dashboard");
  if (state.isAdmin) await loadLibrary();
}

window.addEventListener("popstate", () => {
  const videoId = new URLSearchParams(window.location.search).get("v");
  if (videoId) openWatchMode(videoId, false);
  else switchView(state.isAdmin ? "dashboard" : "locked");
});

init();
