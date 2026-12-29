// ==UserScript==
// @name         Telegram Web K — Clean Video Downloader
// @namespace    tgkdl.local
// @version      1.2.0
// @description  Download videos and photos from Telegram Web K with progress, speed, ETA, queue, cancel and retry. No quota gate, no telemetry, no external requests.
// @author       local
// @match        https://web.telegram.org/*
// @match        https://web.telegram.org/k/*
// @match        https://web.telegram.org/k
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  "use strict";

  // Only top frame and only the K version of Telegram Web.
  if (window.top !== window.self) return;
  if (!/^\/k(\/|$)/.test(location.pathname)) return;

  // Early boot marker. test/diagnose.js reads it to tell "Tampermonkey never
  // executed this script" apart from "executed but failed before the UI existed".
  try {
    window.__tgkdlBoot = {
      version: "1.2.0",
      at: Date.now(),
      href: location.href,
      readyState: document.readyState,
      booted: false,
    };
  } catch (_) {}

  // ---------------------------------------------------------------------------
  // Config & constants
  // ---------------------------------------------------------------------------
  const CFG = {
    maxConcurrent: 1,      // number of files downloaded at the same time
    uiIntervalMs: 120,     // throttle DOM updates (progress is aggregated)
    scanIntervalMs: 900,   // safety-net rescan for buttons
    bulkPageSize: 100,     // media messages requested per getHistory() page
    bulkMaxPages: 500,     // safety cap (500 x 100 = 50.000 media per run)
  };

  const T = {
    QUEUED: "queued",
    RESOLVING: "resolving",
    DOWNLOADING: "downloading",
    DONE: "done",
    FAILED: "failed",
    CANCELED: "canceled",
  };

  const MIME_EXT = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "video/x-matroska": "mkv",
    "video/ogg": "ogv",
    "video/3gpp": "3gp",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "audio/mpeg": "mp3",
    "audio/ogg": "ogg",
    "application/pdf": "pdf",
  };

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  let seq = 0;
  const tasks = [];
  const rowEls = new Map(); // task.id -> { root, ...refs }
  let running = 0;
  let renderTimer = null;
  let scanTimer = null;
  let panelOpen = false;

  let host = null;
  let shadow = null;
  let fabEl = null;
  let fabBadgeEl = null;
  let panelEl = null;
  let listEl = null;
  let summaryEl = null;
  let emptyEl = null;
  let toastEl = null;
  let viewerBtnEl = null;
  let batchBtnEl = null;
  let pageStyleInjected = false;

  let lastCtx = null; // last clicked message context { pid, mid }

  // State of the "Semua media" full-history scan.
  // runId invalidates an older async scan when the user stops it or switches chat.
  const bulkScan = {
    active: false,
    runId: 0,
    pid: "",
    pages: 0,
    found: 0,
    enqueued: 0,
    skipped: 0,
    total: 0,
    note: "",
    error: "",
  };

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function abortError() {
    try { return new DOMException("Aborted", "AbortError"); }
    catch (_) { const e = new Error("Aborted"); e.name = "AbortError"; return e; }
  }

  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return `${n} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let v = n / 1024, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
  }

  function formatEta(sec) {
    if (sec == null || !isFinite(sec) || sec < 0) return "—";
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function safeName(name) {
    return String(name || "")
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 180);
  }

  function fixExtension(name, mime) {
    const ext = MIME_EXT[String(mime || "").split(";")[0].trim().toLowerCase()];
    let out = safeName(name);
    if (!out) out = `telegram-${Date.now()}`;
    if (!ext) return out;
    if (/\.[a-z0-9]{2,5}$/i.test(out)) return out;
    return `${out}.${ext}`;
  }

  function normalizeUrl(url) {
    if (!url || typeof url !== "string") return "";
    if (url.startsWith("data:")) return "";
    try { return new URL(url, location.href).href; } catch (_) { return ""; }
  }

  function isUsableMediaUrl(url) {
    if (!url || url.startsWith("data:")) return false;
    return (
      url.includes("/k/stream/") ||
      url.startsWith("stream/") ||
      url.includes("stream/") && url.startsWith(location.origin) ||
      url.includes("/a/progressive/") ||
      url.includes("progressive/") ||
      url.startsWith("blob:")
    );
  }

  function decodeStreamPayload(url) {
    if (!url || !url.includes("stream/")) return null;
    try {
      const raw = url.substring(url.indexOf("stream/") + 7).split("?")[0];
      return JSON.parse(decodeURIComponent(raw));
    } catch (_) {
      return null;
    }
  }

  function fileNameFromUrl(url) {
    const meta = decodeStreamPayload(url);
    if (meta && meta.fileName) return meta.fileName;
    if (meta && meta.location && meta.location.id) return `telegram-${meta.location.id}`;
    if (url && url.startsWith("blob:")) return "";
    return "";
  }

  function isViewerElement(el) {
    return Boolean(el && el.closest && el.closest(".media-viewer-movers, .media-viewer-whole, #MediaViewer, #StoryViewer, #stories-viewer"));
  }

  function getVideoSrc(video) {
    if (!video) return "";
    let src = "";
    try {
      src = video.currentSrc || video.src || "";
      if (!src && video.querySelector) {
        const s = video.querySelector("source");
        if (s) src = s.src || "";
      }
      if (!src && video.getAttribute) src = video.getAttribute("src") || "";
    } catch (_) { src = ""; }
    return normalizeUrl(src);
  }

  function getImageSrc(img) {
    if (!img) return "";
    let src = "";
    try {
      src = img.currentSrc || img.src || "";
      if (!src && img.getAttribute) src = img.getAttribute("src") || "";
    } catch (_) { src = ""; }
    src = normalizeUrl(src);
    if (!src || src.startsWith("data:")) return "";
    return src;
  }

  function isUsableImageUrl(url) {
    if (!url || url.startsWith("data:")) return false;
    if (url.startsWith("blob:")) return true;
    try {
      const u = new URL(url, location.href);
      return u.origin === location.origin;
    } catch (_) { return false; }
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      if (el.getClientRects().length === 0) return false;
      const cs = getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden";
    } catch (_) { return false; }
  }

  function defaultPhotoName(mid) {
    return `telegram-photo-${mid || Date.now()}`;
  }

  // ---------------------------------------------------------------------------
  // Telegram Web K helpers
  // ---------------------------------------------------------------------------
  function getPeerId() {
    const selectors = [
      "#column-center .topbar .person-avatar[data-peer-id]",
      "#column-center .topbar .peer-title[data-peer-id]",
      "div.chat.active .topbar .person-avatar[data-peer-id]",
      "div.chat.active div.chat-info div.avatar[data-peer-id]",
      "#column-center .chat-info .avatar[data-peer-id]",
      "#column-center .chat-info [data-peer-id]",
      "#column-center .topbar [data-peer-id]",
      "#column-center .bubble[data-peer-id]",
      "#column-right .profile-name .peer-title[data-peer-id]",
      "div[id=MiddleColumn] div[data-peer-id]",
      "#MiddleColumn [data-peer-id]",
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const v = el && el.getAttribute && el.getAttribute("data-peer-id");
      if (v) return v;
    }
    return "";
  }

  function getRootManagers() {
    const rs = window.rootScope;
    return (rs && rs.managers) || null;
  }

  function pickBestPhotoSize(photo) {
    if (!photo || !Array.isArray(photo.sizes)) return null;
    let best = null;
    let bestArea = -1;
    for (const size of photo.sizes) {
      if (!size || (size._ !== "photoSize" && size._ !== "photoSizeProgressive")) continue;
      const area = (Number(size.w) || 0) * (Number(size.h) || 0);
      if (area > bestArea) { best = size; bestArea = area; }
    }
    if (!best) {
      for (const size of photo.sizes) {
        if (size && (size._ === "photoSize" || size._ === "photoSizeProgressive") && size.type) { best = size; break; }
      }
    }
    return best;
  }

  function photoSizeBytes(size) {
    if (!size) return 0;
    if (size._ === "photoSizeProgressive" && Array.isArray(size.sizes) && size.sizes.length) {
      return Number(size.sizes[size.sizes.length - 1]) || 0;
    }
    return Number(size.size) || 0;
  }

  function buildDocStream(doc) {
    const payload = {
      dcId: doc.dc_id,
      location: {
        _: "inputDocumentFileLocation",
        id: doc.id,
        access_hash: doc.access_hash,
        file_reference: doc.file_reference,
        thumb_size: "",
      },
      size: doc.size,
      mimeType: doc.mime_type,
      fileName: doc.file_name,
    };
    return {
      url: `${location.origin}/k/stream/${encodeURIComponent(JSON.stringify(payload))}`,
      fileName: doc.file_name || "",
      mimeType: doc.mime_type || "",
      size: Number(doc.size) || 0,
    };
  }

  async function resolveMediaFromMessage(pid, mid) {
    if (!pid || !mid) return null;
    const managers = getRootManagers();
    const amm = managers && managers.appMessagesManager;
    if (!amm || typeof amm.getMessageByPeer !== "function") return null;

    const msg = await amm.getMessageByPeer(pid, mid);
    const media = msg && msg.media;
    const date = Number(msg && msg.date) || 0;

    const doc = media && (media.document || (media.webpage && media.webpage.document));
    if (doc && doc.id && doc.access_hash) {
      return { kind: "video", date, ...buildDocStream(doc) };
    }

    const photo = media && (media.photo || (media.webpage && media.webpage.photo));
    if (photo && photo._ === "photo") {
      const photoSize = pickBestPhotoSize(photo);
      if (photoSize) {
        return {
          kind: "photo",
          date,
          photo,
          photoSize,
          fileName: defaultPhotoName(mid),
          mimeType: "image/jpeg",
          size: photoSizeBytes(photoSize),
        };
      }
    }
    return null;
  }

  async function resolveDocFromMessage(pid, mid) {
    const result = await resolveMediaFromMessage(pid, mid);
    return result && result.kind === "video" ? result : null;
  }

  function readViewerTarget() {
    try {
      const viewer = window.appMediaViewer;
      const target = viewer && viewer.target;
      if (!target || !target.media) return null;
      const media = target.media;
      const kind = media._ === "document" ? "video" : (media._ === "photo" ? "photo" : "");
      if (!kind) return null;
      return {
        kind,
        media,
        pid: target.peerId != null ? String(target.peerId) : "",
        mid: target.mid != null ? String(target.mid) : "",
        timestamp: Number(target.timestamp) || 0,
      };
    } catch (_) {
      return null;
    }
  }

  function findViewerRoot() {
    const target = readViewerTarget();
    const roots = [
      ".media-viewer-whole.active",
      ".media-viewer-whole",
      ".media-viewer-movers",
      "#MediaViewer",
      "#StoryViewer",
      "#stories-viewer",
    ];
    for (const sel of roots) {
      for (const root of document.querySelectorAll(sel)) {
        if (!isVisible(root)) continue;
        if (target) return root;
        const mediaEl = Array.from(root.querySelectorAll("video, img.media-photo, img")).some(isVisible);
        if (mediaEl) return root;
      }
    }
    return null;
  }

  function findViewerVideo() {
    const root = findViewerRoot();
    if (!root) return null;
    return Array.from(root.querySelectorAll("video")).find(isVisible) || null;
  }

  function findViewerImage() {
    const root = findViewerRoot();
    if (!root) return null;
    const imgs = Array.from(root.querySelectorAll("img.media-photo, img")).filter(isVisible);
    if (!imgs.length) return null;
    const area = (img) => (Number(img.naturalWidth) * Number(img.naturalHeight)) || (img.clientWidth * img.clientHeight);
    imgs.sort((a, b) => area(b) - area(a));
    return imgs[0];
  }

  // ---------------------------------------------------------------------------
  // Task resolution & download
  // ---------------------------------------------------------------------------
  async function resolveTask(task) {
    // type "media" = bulk task whose kind (photo/video) is not known until Telegram answers.
    const isAuto = task.type === "media";
    let isPhoto = task.type === "photo";
    let lastErr = null;
    let apiResult = null;

    // 0) The media viewer already knows exactly which media object is open.
    const viewerTarget = task.viewerTarget || (task.source === "viewer" ? readViewerTarget() : null);
    if (viewerTarget) {
      if (viewerTarget.kind === "photo") {
        const photoSize = pickBestPhotoSize(viewerTarget.media);
        if (photoSize) {
          return {
            kind: "photo",
            media: viewerTarget.media,
            photoSize,
            fileName: task.fileName || defaultPhotoName(viewerTarget.mid || task.mid),
            mimeType: "image/jpeg",
            size: photoSizeBytes(photoSize),
          };
        }
      } else if (viewerTarget.kind === "video") {
        const doc = viewerTarget.media;
        if (doc && doc.id && doc.access_hash) {
          const built = buildDocStream(doc);
          return {
            kind: "video",
            url: built.url,
            fileName: task.fileName || built.fileName,
            mimeType: built.mimeType || task.mimeType || "",
            size: built.size,
          };
        }
      }
    }

    // 1) Ask Telegram's own manager for this message's media. For an album item
    //    that has no message id of its own we must not use the bubble's main id:
    //    it belongs to the first item and would download the wrong photo. In that
    //    case (task.preferDirect) the already-loaded image is the exact item.
    if (task.pid && task.mid && !(isPhoto && task.preferDirect)) {
      try {
        apiResult = await resolveMediaFromMessage(task.pid, task.mid);
      } catch (e) {
        lastErr = e;
      }
    }

    if (isAuto && apiResult) {
      if (apiResult.kind === "photo") {
        isPhoto = true;
      } else if (apiResult.kind === "video" && /^image\//i.test(apiResult.mimeType || "")) {
        // A photo sent "as a file" is a document with an image MIME type.
        isPhoto = true;
      }
    }

    if (isPhoto) {
      // 2a) Original photo through Telegram's own photo download manager.
      if (apiResult && apiResult.kind === "photo") {
        return {
          kind: "photo",
          media: apiResult.photo,
          photoSize: apiResult.photoSize,
          fileName: task.fileName || apiResult.fileName || defaultPhotoName(task.mid),
          mimeType: apiResult.mimeType || "image/jpeg",
          size: apiResult.size || 0,
        };
      }
      // 2a') Photo sent "as a file": it is a document with an image MIME type, so
      //      stream the original bytes through the service-worker endpoint.
      if (apiResult && apiResult.kind === "video" && apiResult.url &&
          /^image\//i.test(apiResult.mimeType || "")) {
        return {
          kind: "photo",
          url: apiResult.url,
          fileName: task.fileName || apiResult.fileName || defaultPhotoName(task.mid),
          mimeType: apiResult.mimeType,
          size: apiResult.size || 0,
        };
      }
      // 2b) Fallback: the image already visible in the page (usually a blob: URL).
      const img = task.imgEl && task.imgEl.isConnected ? task.imgEl : null;
      const direct = isUsableImageUrl(task.directUrl)
        ? task.directUrl
        : (img ? getImageSrc(img) : "");
      if (direct) {
        return {
          kind: "photo",
          url: direct,
          fileName: task.fileName || defaultPhotoName(task.mid),
          mimeType: task.mimeType || "",
          size: 0,
        };
      }
      throw new Error(
        (lastErr && lastErr.message ? lastErr.message + " — " : "") +
        "Foto tidak ditemukan. Coba buka fotonya dulu lalu klik Download di viewer."
      );
    }

    // 3) A direct media URL already in hand (video element's src, blob or viewer URL)
    //    points at the exact video the user sees — even inside an album where one message
    //    may contain several media. Prefer it; use the API only for a nicer file name.
    const direct = isUsableMediaUrl(task.directUrl) ? task.directUrl : "";
    if (direct) {
      const meta = decodeStreamPayload(direct);
      return {
        kind: "video",
        url: direct,
        fileName:
          task.fileName ||
          (meta && meta.fileName) ||
          fileNameFromUrl(direct) ||
          (apiResult && apiResult.fileName) ||
          "",
        mimeType: task.mimeType || (meta && meta.mimeType) || (apiResult && apiResult.mimeType) || "",
        size: 0,
      };
    }

    // 4) Otherwise build the authenticated stream URL from the message document.
    if (apiResult && apiResult.kind === "video" && apiResult.url) {
      return {
        kind: "video",
        url: apiResult.url,
        fileName: apiResult.fileName || task.fileName || "",
        mimeType: apiResult.mimeType || task.mimeType || "",
        size: apiResult.size || 0,
      };
    }

    // 5) Try the video element captured at click time (if still there).
    const candidates = [];
    if (task.videoEl && task.videoEl.isConnected) candidates.push(task.videoEl);
    if (task.source === "viewer") {
      const v = findViewerVideo();
      if (v) candidates.push(v);
    }
    for (const v of candidates) {
      const src = getVideoSrc(v);
      if (isUsableMediaUrl(src)) {
        return {
          kind: "video",
          url: src,
          fileName: task.fileName || fileNameFromUrl(src),
          mimeType: task.mimeType || "",
          size: 0,
        };
      }
    }

    throw new Error(
      (lastErr && lastErr.message ? lastErr.message + " — " : "") +
      (isAuto
        ? "Media tidak ditemukan di pesan ini."
        : "URL video tidak ditemukan. Coba buka videonya dulu lalu klik Download di viewer.")
    );
  }

  async function fetchMediaBlob(task, url, ctrl) {
    const isBlob = url.startsWith("blob:");
    const headers = isBlob ? {} : { Range: "bytes=0-" };
    const kind = task.type === "photo" ? "photo" : "video";
    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: ctrl.signal,
      credentials: "include",
      cache: "no-store",
    });

    if (![200, 206].includes(res.status)) {
      throw new Error(`HTTP ${res.status} ${res.statusText || ""}`.trim());
    }

    const ctype = (res.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (kind === "video" && ctype.startsWith("image/")) {
      throw new Error("Yang didapat hanya gambar preview, bukan video. Coba buka videonya dulu.");
    }
    if (kind === "photo" && ctype.startsWith("video/")) {
      throw new Error("Yang didapat video, bukan foto.");
    }
    task.mimeType = ctype || task.mimeType || (kind === "photo" ? "image/jpeg" : "video/mp4");
    task.fileName = fixExtension(task.fileName, task.mimeType);

    let total = 0;
    const cr = res.headers.get("Content-Range") || "";
    const m = /\/(\d+)\s*$/.exec(cr);
    if (m) total = Number(m[1]);
    if (!total) total = Number(res.headers.get("Content-Length")) || 0;
    if (total > 0) task.total = total;

    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let loaded = 0;
      let winT = performance.now();
      let winB = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.length) continue;
        chunks.push(value);
        loaded += value.length;
        winB += value.length;

        const now = performance.now();
        const dt = now - winT;
        if (dt >= 500) {
          const inst = winB / (dt / 1000);
          task.speed = task.speed > 0 ? task.speed * 0.65 + inst * 0.35 : inst;
          winT = now;
          winB = 0;
        }
        task.loaded = loaded;
        if (task.total > 0) {
          task.eta = task.speed > 0 ? Math.max(0, (task.total - loaded) / task.speed) : null;
        }
        scheduleRender();
      }

      if (ctrl.signal.aborted || task.cancelRequested) throw abortError();
      return new Blob(chunks, { type: task.mimeType || (kind === "photo" ? "image/jpeg" : "video/mp4") });
    }

    const blob = await res.blob();
    if (ctrl.signal.aborted || task.cancelRequested) throw abortError();
    return blob;
  }

  async function downloadPhotoObject(task, media, photoSize) {
    const dm = window.appDownloadManager || (getRootManagers() && getRootManagers().appDownloadManager);
    let promise = null;
    if (dm && typeof dm.downloadMedia === "function") {
      promise = dm.downloadMedia({ media, thumb: photoSize });
    } else {
      const managers = getRootManagers();
      const afm = managers && managers.apiFileManager;
      if (afm && typeof afm.downloadMedia === "function") {
        promise = afm.downloadMedia({ media, thumb: photoSize });
      }
    }
    if (!promise) {
      throw new Error("Manajer download foto Telegram tidak ditemukan.");
    }

    task._internalDownload = promise;
    if (typeof promise.addNotifyListener === "function") {
      let lastT = performance.now();
      let lastB = 0;
      promise.addNotifyListener((details) => {
        if (!details || task.cancelRequested) return;
        const done = Number(details.done != null ? details.done : details.loaded) || 0;
        const total = Number(details.total) || task.total || 0;
        if (total > 0) task.total = total;
        if (done > 0) task.loaded = done;
        const now = performance.now();
        const dt = (now - lastT) / 1000;
        if (dt >= 0.2) {
          const inst = Math.max(0, task.loaded - lastB) / dt;
          task.speed = task.speed > 0 ? task.speed * 0.65 + inst * 0.35 : inst;
          lastT = now;
          lastB = task.loaded;
        }
        if (task.total > 0 && task.speed > 0) {
          task.eta = Math.max(0, (task.total - task.loaded) / task.speed);
        }
        scheduleRender();
      });
    }
    return promise;
  }

  async function runTask(task) {
    const ctrl = new AbortController();
    task.controller = ctrl;
    task._internalDownload = null;
    task.cancelRequested = false;
    task.error = "";
    task.loaded = 0;
    task.total = 0;
    task.speed = 0;
    task.eta = null;

    try {
      task.status = T.RESOLVING;
      scheduleRender();

      const resolved = await resolveTask(task);
      if (ctrl.signal.aborted || task.cancelRequested) throw abortError();

      // Bulk tasks start as type "media"; now that Telegram told us what it is,
      // switch to the real kind so the right download path and label are used.
      if (task.type === "media" && (resolved.kind === "photo" || resolved.kind === "video")) {
        task.type = resolved.kind;
        scheduleRender();
      }

      task.url = resolved.url || "";
      task.mimeType = resolved.mimeType || task.mimeType || "";
      task.total = resolved.size || task.total || 0;
      task.fileName = resolved.fileName || task.fileName || (task.type === "photo" ? defaultPhotoName(task.mid) : "");
      task.fileName = fixExtension(task.fileName, task.mimeType);

      task.status = T.DOWNLOADING;
      scheduleRender();

      let blob = null;
      if (task.type === "photo") {
        if (resolved.media && resolved.photoSize) {
          try {
            blob = await downloadPhotoObject(task, resolved.media, resolved.photoSize);
          } catch (err) {
            if (ctrl.signal.aborted || task.cancelRequested || (err && err.name === "AbortError")) throw err;
            const fallback =
              (isUsableImageUrl(task.directUrl) && task.directUrl) ||
              (task.imgEl && task.imgEl.isConnected ? getImageSrc(task.imgEl) : "") ||
              (resolved.url || "");
            if (!fallback) throw err;
            console.warn("[tgkdl] photo manager failed, falling back to page image:", err);
            blob = await fetchMediaBlob(task, fallback, ctrl);
          }
        } else {
          blob = await fetchMediaBlob(task, resolved.url, ctrl);
        }
      } else {
        blob = await fetchMediaBlob(task, resolved.url, ctrl);
      }

      if (ctrl.signal.aborted || task.cancelRequested) throw abortError();
      if (!blob || blob.size === 0) throw new Error("File kosong / tidak ada data.");

      const finalMime = (blob.type || task.mimeType || (task.type === "photo" ? "image/jpeg" : "video/mp4"))
        .split(";")[0].trim().toLowerCase();
      task.mimeType = finalMime;
      task.fileName = fixExtension(task.fileName, task.mimeType);
      task.blob = blob;
      task.loaded = blob.size;
      task.total = task.total || blob.size;
      task.speed = 0;
      task.eta = 0;

      saveBlob(task.blob, task.fileName);
      task.blob = null; // release memory
      task.status = T.DONE;
      task.finishedAt = Date.now();
    } catch (err) {
      if (ctrl.signal.aborted || task.cancelRequested || (err && err.name === "AbortError")) {
        task.status = T.CANCELED;
        task.error = "";
      } else {
        task.status = T.FAILED;
        task.error = (err && err.message) || String(err);
      }
      task.speed = 0;
      task.eta = null;
      task.blob = null;
      if (task.status === T.FAILED) console.warn("[tgkdl] download failed:", task.error, err);
    } finally {
      task.controller = null;
      task._internalDownload = null;
      task.cancelRequested = false;
      running = Math.max(0, running - 1);
      scheduleRender();
      pumpQueue();
    }
  }

  function saveBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName || "telegram-media";
    a.rel = "noopener";
    a.style.display = "none";
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  function pumpQueue() {
    while (running < CFG.maxConcurrent) {
      const next = tasks.find((t) => t.status === T.QUEUED);
      if (!next) break;
      running++;
      runTask(next); // runTask handles its own finally()
    }
    scheduleRender();
  }

  // ---------------------------------------------------------------------------
  // Task API
  // ---------------------------------------------------------------------------
  function taskKey(opts) {
    if (opts.preferDirect && opts.directUrl) return `url:${opts.directUrl}`;
    if (opts.pid && opts.mid) return `msg:${opts.pid}:${opts.mid}`;
    if (opts.directUrl) return `url:${opts.directUrl}`;
    return `task:${++seq}`;
  }

  function hasActiveOrDoneTask(key) {
    return tasks.some(
      (t) => t.key === key && t.status !== T.FAILED && t.status !== T.CANCELED
    );
  }

  function createTask(opts) {
    const task = {
      id: ++seq,
      key: taskKey(opts),
      type: "video",
      source: "bubble",
      pid: "",
      mid: "",
      directUrl: "",
      fileName: "",
      status: T.QUEUED,
      loaded: 0,
      total: 0,
      speed: 0,
      eta: null,
      error: "",
      url: "",
      mimeType: "",
      controller: null,
      cancelRequested: false,
      videoEl: null,
      imgEl: null,
      viewerTarget: null,
      preferDirect: false, // photo album item without its own data-mid: use the loaded image
      _internalDownload: null,
      createdAt: Date.now(),
      ...opts,
    };
    task.type = task.type || "video";
    task.source = task.source || "bubble";
    return task;
  }

  function enqueueTask(task, opts = {}) {
    const duplicate = tasks.find(
      (t) => t.key === task.key && [T.QUEUED, T.RESOLVING, T.DOWNLOADING].includes(t.status)
    );
    if (duplicate) {
      if (opts.openPanel !== false) setPanelOpen(true);
      flashTask(duplicate.id);
      return duplicate;
    }
    tasks.push(task);
    syncRows();
    setPanelOpen(true);
    pumpQueue();
    return task;
  }

  function enqueueFromContext({ pid, mid, directUrl, videoEl, imgEl, fileName, type, preferDirect }) {
    const kind = type === "photo" ? "photo" : "video";
    const cleanDirect = kind === "photo"
      ? (isUsableImageUrl(directUrl) ? directUrl : "")
      : (isUsableMediaUrl(directUrl) ? directUrl : "");
    const useDirect = kind === "photo" && Boolean(preferDirect) && Boolean(cleanDirect);
    if (!(pid && mid) && !cleanDirect) {
      toast(kind === "photo"
        ? "Tidak bisa menemukan foto ini. Coba buka fotonya dulu."
        : "Tidak bisa menemukan video ini. Coba buka videonya dulu.");
      return null;
    }
    const task = createTask({
      source: "bubble",
      pid: pid || "",
      mid: mid || "",
      directUrl: cleanDirect,
      videoEl: videoEl || null,
      imgEl: imgEl || null,
      fileName: fileName || "",
      type: kind,
      preferDirect: useDirect,
    });
    return enqueueTask(task);
  }

  function enqueueViewer() {
    const target = readViewerTarget();
    const ctx = lastCtx || {};
    const video = findViewerVideo();
    const img = findViewerImage();
    const kind = target
      ? target.kind
      : (video ? "video" : (img ? "photo" : ""));
    const domUrl = kind === "photo"
      ? (img ? getImageSrc(img) : "")
      : (video ? getVideoSrc(video) : "");
    const usable = kind === "photo"
      ? (isUsableImageUrl(domUrl) ? domUrl : "")
      : (isUsableMediaUrl(domUrl) ? domUrl : "");
    const pid = (target && target.pid) || ctx.pid || "";
    const mid = (target && target.mid) || ctx.mid || "";
    if (!target && !usable && !(pid && mid)) {
      toast("Media belum siap / URL belum ketemu. Coba buka medianya lalu klik lagi.");
      return null;
    }
    const task = createTask({
      source: "viewer",
      pid,
      mid,
      directUrl: usable,
      videoEl: video || null,
      imgEl: img || null,
      fileName: kind === "video" ? fileNameFromUrl(usable) : "",
      type: kind || "video",
      viewerTarget: target || null,
    });
    return enqueueTask(task);
  }

  // Enqueue only the media currently mounted in the DOM (fallback when the
  // history API is unavailable, and used by older automation hooks).
  function enqueueVisibleMediaFromDom(opts = {}) {
    // Buttons already carry the exact bubble/album item context (pid, mid, kind).
    // Clicking them reuses the same single-item code path, including album items
    // that each have their own data-mid.
    try { addBubbleButtons(); } catch (_) {}
    const buttons = Array.from(
      document.querySelectorAll("#column-center .tgkdl-btn, #MiddleColumn .tgkdl-btn")
    );
    if (!buttons.length) {
      if (!opts.silent) toast("Tidak ada foto/video yang terlihat di chat ini.");
      return 0;
    }
    const before = tasks.length;
    const seen = new Set();
    let skipped = 0;

    for (const btn of buttons) {
      if (!btn.isConnected) continue;
      const pid = btn.getAttribute("data-tgkdl-pid") || getPeerId();
      const mid = btn.getAttribute("data-tgkdl-mid") || "";
      const preferDirect = btn.getAttribute("data-tgkdl-prefer-direct") === "1";
      // Must mirror taskKey() so duplicates are detected the same way the queue does.
      let key = "";
      if (preferDirect) {
        const target = btn.parentElement;
        const img = target && target.querySelector && target.querySelector("img.media-photo");
        const src = getImageSrc(img);
        if (src) key = `url:${src}`;
      } else if (pid && mid) {
        key = `msg:${pid}:${mid}`;
      }
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
        if (hasActiveOrDoneTask(key)) { skipped++; continue; }
      }
      btn.click();
    }

    const added = tasks.length - before;
    if (added === 0 && !opts.silent) {
      toast(skipped > 0
        ? "Semua foto/video yang terlihat sudah ada di daftar."
        : "Tidak ada foto/video yang bisa diunduh di chat ini.");
    }
    return added;
  }

  function getActivePeerId() {
    const direct = getPeerId();
    if (direct) return direct;
    if (lastCtx && lastCtx.pid) return lastCtx.pid;
    const b = document.querySelector("#column-center .bubble[data-peer-id], #MiddleColumn .bubble[data-peer-id]");
    return (b && b.getAttribute("data-peer-id")) || "";
  }

  function updateBulkButtonUi() {
    if (!batchBtnEl) return;
    if (bulkScan.active) {
      batchBtnEl.textContent = "Hentikan";
      batchBtnEl.classList.add("danger");
      batchBtnEl.title = "Hentikan pemindaian riwayat (media yang sudah masuk antrean tetap diunduh)";
    } else {
      batchBtnEl.textContent = "Semua media";
      batchBtnEl.classList.remove("danger");
      batchBtnEl.title = "Pindai seluruh riwayat chat ini dan antrekan semua foto/video (yang sudah ada dilewati)";
    }
  }

  function stopBulkScan(note) {
    if (!bulkScan.active) return false;
    bulkScan.active = false;
    bulkScan.runId++; // invalidate the running async scan
    bulkScan.note = note ||
      `Pemindaian dihentikan: ${bulkScan.found} media ditemukan, ${bulkScan.enqueued} ditambahkan` +
      (bulkScan.skipped ? `, ${bulkScan.skipped} sudah ada/dilewati` : "") + ".";
    updateBulkButtonUi();
    scheduleRender();
    return true;
  }

  // Add one message found by the history scan. The media kind is resolved later
  // by resolveTask() (type "media"), because getHistory() only returns message ids.
  function enqueueBulkMid(pid, mid) {
    const key = `msg:${pid}:${mid}`;
    if (tasks.some((t) => t.key === key)) {
      bulkScan.skipped++;
      return false;
    }
    tasks.push(createTask({ source: "bulk", pid, mid, type: "media" }));
    bulkScan.enqueued++;
    return true;
  }

  async function scanHistoryAndEnqueue(pid, runId) {
    const managers = getRootManagers();
    const amm = managers && managers.appMessagesManager;
    const peerNum = Number(pid);
    const peerArg = Number.isFinite(peerNum) ? peerNum : pid;
    const seen = new Set();
    let offsetId = 0;

    try {
      while (bulkScan.runId === runId) {
        const page = await amm.getHistory({
          peerId: peerArg,
          inputFilter: { _: "inputMessagesFilterPhotoVideo" },
          limit: CFG.bulkPageSize,
          offsetId,
        });
        if (bulkScan.runId !== runId) return;

        const mids = page && Array.isArray(page.history) ? page.history : [];
        if (page && typeof page.count === "number" && page.count >= 0) bulkScan.total = page.count;
        bulkScan.pages++;
        if (!mids.length) break;

        let fresh = 0;
        let lastMid = offsetId;
        const enqBefore = bulkScan.enqueued;
        for (const rawMid of mids) {
          const n = Number(rawMid);
          if (Number.isFinite(n) && n > 0) lastMid = n;
          const mid = String(rawMid);
          if (seen.has(mid)) continue;
          seen.add(mid);
          fresh++;
          bulkScan.found++;
          enqueueBulkMid(pid, mid);
        }

        // Start downloading what we found so far while older pages are still loading.
        if (bulkScan.enqueued > enqBefore) {
          syncRows();
          setPanelOpen(true);
          pumpQueue();
        }
        updateBulkButtonUi();
        scheduleRender();

        // The chat changed under us: stop adding old-chat media to the new chat's queue.
        const currentPid = getActivePeerId();
        if (currentPid && String(currentPid) !== String(pid)) {
          stopBulkScan(`Pemindaian dihentikan karena berpindah chat: ${bulkScan.found} media ditemukan, ${bulkScan.enqueued} ditambahkan dari chat sebelumnya.`);
          return;
        }

        const isEnd = page && page.isEnd;
        if (isEnd && (isEnd.bottom === true || isEnd.both === true)) break;
        if (!fresh) break; // server returned only ids we already saw
        if (!lastMid || lastMid === offsetId) break; // no usable cursor
        offsetId = lastMid;
        if (bulkScan.pages >= CFG.bulkMaxPages) {
          bulkScan.limitHit = true;
          break;
        }
        // Yield a macrotask so the panel can repaint and "Hentikan" stays clickable
        // even when getHistory() resolves immediately.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      if (bulkScan.runId !== runId) return;
      bulkScan.active = false;
      bulkScan.note =
        `Pemindaian selesai: ${bulkScan.found} media ditemukan, ${bulkScan.enqueued} ditambahkan` +
        (bulkScan.skipped ? `, ${bulkScan.skipped} sudah ada/dilewati` : "") +
        (bulkScan.limitHit ? ` (batas ${CFG.bulkMaxPages} halaman tercapai)` : "") + ".";
      updateBulkButtonUi();
      scheduleRender();
      if (bulkScan.enqueued === 0) {
        toast(bulkScan.found === 0
          ? "Tidak ada foto/video di riwayat chat ini."
          : "Semua foto/video di chat ini sudah ada di daftar.");
      }
    } catch (e) {
      if (bulkScan.runId !== runId) return;
      bulkScan.active = false;
      bulkScan.error = String((e && e.message) || e);
      console.warn("[tgkdl] history scan failed, falling back to visible media:", e);
      const added = enqueueVisibleMediaFromDom({ silent: true });
      bulkScan.note =
        `Gagal memindai riwayat: ${bulkScan.error}. ` +
        `${added} media yang terlihat ditambahkan.`;
      updateBulkButtonUi();
      scheduleRender();
      toast("Gagal memindai riwayat chat; hanya media yang terlihat yang diantrekan.");
    }
  }

  function startBulkDownload() {
    setPanelOpen(true);
    const pid = getActivePeerId();
    if (!pid) {
      toast("Buka chat dulu, lalu tekan Semua media lagi.");
      return false;
    }
    const managers = getRootManagers();
    const amm = managers && managers.appMessagesManager;
    if (!amm || typeof amm.getHistory !== "function") {
      const added = enqueueVisibleMediaFromDom({ silent: true });
      bulkScan.note = added > 0
        ? `API riwayat Telegram tidak tersedia; ${added} media yang terlihat ditambahkan.`
        : "API riwayat Telegram tidak tersedia; hanya media yang terlihat yang bisa diantrekan.";
      scheduleRender();
      toast(added > 0
        ? `API riwayat tidak tersedia. ${added} media yang terlihat diantrekan.`
        : "API riwayat Telegram tidak tersedia di halaman ini.");
      return added > 0;
    }

    const runId = ++bulkScan.runId;
    bulkScan.active = true;
    bulkScan.pid = pid;
    bulkScan.pages = 0;
    bulkScan.found = 0;
    bulkScan.enqueued = 0;
    bulkScan.skipped = 0;
    bulkScan.total = 0;
    bulkScan.note = "";
    bulkScan.error = "";
    bulkScan.limitHit = false;
    updateBulkButtonUi();
    scheduleRender();
    scanHistoryAndEnqueue(pid, runId);
    return true;
  }

  function toggleBulkDownload() {
    if (bulkScan.active) {
      stopBulkScan();
      toast(`Pemindaian dihentikan. ${bulkScan.enqueued} media sudah masuk antrean dan tetap diunduh.`);
      return false;
    }
    return startBulkDownload();
  }

  // Backwards-compatible names for the automation/debug hook.
  const enqueueAllVisibleMedia = startBulkDownload;
  const enqueueAllVisibleVideos = startBulkDownload;

  function cancelTask(task) {
    if (!task) return;
    if (task.status === T.QUEUED) {
      task.status = T.CANCELED;
      scheduleRender();
      return;
    }
    if (task.status === T.RESOLVING || task.status === T.DOWNLOADING) {
      task.cancelRequested = true;
      try { task.controller && task.controller.abort(); } catch (_) {}
      try {
        if (task._internalDownload && typeof task._internalDownload.cancel === "function") {
          task._internalDownload.cancel();
        }
      } catch (_) {}
    }
  }

  function retryTask(task) {
    if (!task) return;
    if (task.status !== T.FAILED && task.status !== T.CANCELED) return;
    task.status = T.QUEUED;
    task.loaded = 0;
    task.total = 0;
    task.speed = 0;
    task.eta = null;
    task.error = "";
    task.blob = null;
    task.cancelRequested = false;
    task._internalDownload = null;
    task.url = "";
    scheduleRender();
    pumpQueue();
  }

  function removeTask(task) {
    if (!task) return;
    if ([T.QUEUED, T.RESOLVING, T.DOWNLOADING].includes(task.status)) return;
    const i = tasks.indexOf(task);
    if (i >= 0) tasks.splice(i, 1);
    syncRows();
    scheduleRender();
  }

  function clearFinished() {
    for (let i = tasks.length - 1; i >= 0; i--) {
      if ([T.DONE, T.FAILED, T.CANCELED].includes(tasks[i].status)) tasks.splice(i, 1);
    }
    syncRows();
    scheduleRender();
  }

  // ---------------------------------------------------------------------------
  // UI (Shadow DOM)
  // ---------------------------------------------------------------------------
  function injectPageStyle() {
    if (pageStyleInjected) return;
    pageStyleInjected = true;
    const style = document.createElement("style");
    style.id = "tgkdl-page-style";
    style.textContent = `
      .tgkdl-btn {
        position: absolute; top: 8px; right: 8px; z-index: 30;
        width: 34px; height: 34px; padding: 0; margin: 0;
        border: 0; border-radius: 50%;
        background: #3390ec; color: #fff;
        font: 700 19px/34px system-ui, -apple-system, "Segoe UI", sans-serif;
        text-align: center; cursor: pointer; display: flex;
        align-items: center; justify-content: center;
        box-shadow: 0 2px 8px rgba(0,0,0,.35);
        opacity: .92; transition: transform .12s ease, background .12s ease, opacity .12s ease;
      }
      .tgkdl-btn[data-kind="photo"] { background: #3fa66b; }
      .tgkdl-btn:hover { background: #2b7fd4; opacity: 1; transform: scale(1.07); }
      .tgkdl-btn[data-kind="photo"]:hover { background: #348c59; }
      .tgkdl-btn:active { transform: scale(.95); }
      .album-item .tgkdl-btn {
        width: 28px; height: 28px; top: 4px; right: 4px;
        font-size: 15px; line-height: 28px;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function injectUi() {
    if (host || !document.body) return;
    injectPageStyle();

    host = document.createElement("div");
    host.id = "tgkdl-host";
    host.style.cssText = "all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483000;";
    shadow = host.attachShadow({ mode: "open" });

    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; }
        .tgkdl-root {
          position: fixed; right: 16px; bottom: 16px; z-index: 2147483000;
          font-family: system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
          font-size: 13px; line-height: 1.35; color: #e9eef4; pointer-events: none;
        }
        .tgkdl-root button { font-family: inherit; }

        .fab {
          pointer-events: auto; position: relative; margin-left: auto;
          width: 48px; height: 48px; border-radius: 50%;
          background: #3390ec; color: #fff; border: 0; cursor: pointer;
          display: flex; align-items: center; justify-content: center;
          font-size: 22px; box-shadow: 0 6px 20px rgba(0,0,0,.4);
          transition: background .15s ease, transform .15s ease;
        }
        .fab:hover { background: #2b7fd4; transform: scale(1.05); }
        .fab .ico { transform: translateY(-1px); }
        .fab .badge {
          position: absolute; top: -3px; right: -3px; min-width: 20px; height: 20px;
          padding: 0 5px; border-radius: 10px; background: #e5484d; color: #fff;
          font: 700 11px/20px system-ui, sans-serif; text-align: center;
          border: 2px solid #0f1620;
        }

        .panel {
          pointer-events: auto; position: absolute; right: 0; bottom: 60px;
          width: min(390px, calc(100vw - 24px)); max-height: min(72vh, 620px);
          display: flex; flex-direction: column;
          background: #17212b; color: #e9eef4;
          border: 1px solid rgba(255,255,255,.08); border-radius: 14px;
          box-shadow: 0 18px 50px rgba(0,0,0,.55); overflow: hidden;
        }
        .panel[hidden] { display: none; }
        .head {
          display: flex; align-items: center; gap: 8px;
          padding: 10px 10px 10px 14px; background: #1f2b38;
          border-bottom: 1px solid rgba(255,255,255,.07);
        }
        .head .title { font-weight: 700; font-size: 13.5px; white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
        .statusbar {
          padding: 5px 14px; background: #1a2530; color: #98a8b8; font-size: 11px;
          border-bottom: 1px solid rgba(255,255,255,.05);
        }
        .statusbar[hidden] { display: none; }
        .spacer { flex: 1; }
        .btn {
          border: 0; border-radius: 8px; cursor: pointer; color: #dbe6f0;
          background: rgba(255,255,255,.08); padding: 5px 9px; font-size: 11.5px;
          font-weight: 600; transition: background .12s ease, color .12s ease;
          white-space: nowrap;
        }
        .btn:hover { background: rgba(255,255,255,.16); color: #fff; }
        .btn:disabled { opacity: .4; cursor: default; }
        .btn.icon { padding: 5px 8px; font-size: 13px; }
        .btn.danger { color: #ff8f93; }
        .btn.primary { background: #3390ec; color: #fff; }
        .btn.primary:hover { background: #2b7fd4; }

        .list { overflow-y: auto; padding: 6px; scrollbar-width: thin; scrollbar-color: #3b4b5c transparent; }
        .list::-webkit-scrollbar { width: 8px; }
        .list::-webkit-scrollbar-thumb { background: #3b4b5c; border-radius: 4px; }

        .task { background: #1e2a36; border-radius: 10px; padding: 9px 10px; margin: 6px 0; }
        .task:first-child { margin-top: 0; }
        .task.row1 { display: flex; gap: 8px; align-items: baseline; }
        .fname {
          flex: 1; min-width: 0; white-space: nowrap; overflow: hidden;
          text-overflow: ellipsis; font-weight: 600; font-size: 12.5px;
        }
        .pct { flex: 0 0 auto; font-weight: 700; font-size: 12px; color: #7cc0ff; font-variant-numeric: tabular-nums; }
        .bar {
          height: 6px; margin: 7px 0 6px; background: rgba(255,255,255,.09);
          border-radius: 3px; overflow: hidden;
        }
        .fill {
          height: 100%; width: 0%; border-radius: 3px; background: #3390ec;
          transition: width .18s linear, background .2s ease;
        }
        .task[data-status="done"] .fill { background: #4fae4e; }
        .task[data-status="failed"] .fill { background: #e5484d; }
        .task[data-status="canceled"] .fill { background: #8a97a5; }
        .task[data-status="downloading"] .fill.indeterminate {
          width: 35% !important; animation: tgkdl-slide 1.1s ease-in-out infinite;
        }
        @keyframes tgkdl-slide {
          0% { margin-left: -35%; } 100% { margin-left: 100%; }
        }
        .row2 { display: flex; align-items: center; gap: 8px; }
        .meta {
          flex: 1; min-width: 0; color: #98a8b8; font-size: 11.5px;
          font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .task[data-status="failed"] .meta { color: #ff9a9e; white-space: normal; overflow: visible; text-overflow: clip; word-break: break-word; }
        .task[data-status="done"] .meta { color: #8fd08e; }
        .acts { display: flex; gap: 5px; flex: 0 0 auto; }
        .acts .btn { padding: 3px 8px; font-size: 11px; }
        .acts .btn.retry { background: rgba(51,144,236,.22); color: #8ec5ff; }
        .acts .btn.retry:hover { background: rgba(51,144,236,.36); color: #fff; }
        .acts .btn.cancel { background: rgba(229,72,77,.18); color: #ff9a9e; }
        .acts .btn.cancel:hover { background: rgba(229,72,77,.32); color: #fff; }
        .acts .btn.remove { background: transparent; color: #8a97a5; padding: 3px 6px; font-size: 12px; }
        .acts .btn.remove:hover { color: #fff; background: rgba(255,255,255,.1); }

        .empty { padding: 22px 18px; color: #8a97a5; text-align: center; font-size: 12.5px; line-height: 1.5; }
        .empty[hidden] { display: none; }
        .foot {
          padding: 7px 12px; background: #131c25; border-top: 1px solid rgba(255,255,255,.06);
          color: #6f8194; font-size: 10.5px; text-align: center;
        }
        .viewer-btn {
          pointer-events: auto; position: fixed; top: 14px; left: 50%; transform: translateX(-50%);
          z-index: 2147483001;
          height: 36px; padding: 0 16px; border: 0; border-radius: 18px;
          background: rgba(51,144,236,.96); color: #fff;
          font: 600 13px/36px system-ui, -apple-system, "Segoe UI", sans-serif;
          cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
          box-shadow: 0 4px 14px rgba(0,0,0,.4);
          transition: background .12s ease, transform .12s ease;
        }
        .viewer-btn[hidden] { display: none; }
        .viewer-btn:hover { background: #2b7fd4; transform: translateX(-50%) scale(1.04); }
        .toast {
          position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%) translateY(8px);
          background: rgba(15,22,32,.96); color: #e9eef4; padding: 9px 14px;
          border: 1px solid rgba(255,255,255,.12); border-radius: 10px;
          font-size: 12.5px; pointer-events: none; opacity: 0;
          transition: opacity .18s ease, transform .18s ease; z-index: 2147483002;
          max-width: min(440px, 86vw); text-align: center;
          box-shadow: 0 8px 26px rgba(0,0,0,.5);
        }
        .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
      </style>
      <div class="tgkdl-root">
        <div class="panel" hidden>
          <div class="head">
            <div class="title">Telegram Downloader</div>
            <div class="spacer"></div>
            <button class="btn" data-act="batch" title="Pindai seluruh riwayat chat ini dan antrekan semua foto/video (yang sudah ada dilewati)">Semua media</button>
            <button class="btn" data-act="clear" title="Hapus yang selesai/gagal/dibatalkan">Bersihkan</button>
            <button class="btn icon" data-act="close" title="Tutup panel">✕</button>
          </div>
          <div class="statusbar" hidden></div>
          <div class="list"></div>
          <div class="empty">Belum ada unduhan.<br>Klik tombol <b>↓</b> di pojok foto/video, atau buka medianya lalu klik <b>⬇ Download</b>.</div>
          <div class="foot">Tanpa kuota • Tanpa telemetry • File disimpan ke folder Download browser</div>
        </div>
        <button class="viewer-btn" type="button" hidden title="Download media ini">
          <span style="font-size:15px;line-height:1">⬇</span><span>Download</span>
        </button>
        <button class="fab" type="button" title="Buka panel downloader">
          <span class="ico">⬇</span><span class="badge" hidden>0</span>
        </button>
        <div class="toast" role="status"></div>
      </div>
    `;

    document.documentElement.appendChild(host);

    fabEl = shadow.querySelector(".fab");
    fabBadgeEl = shadow.querySelector(".badge");
    panelEl = shadow.querySelector(".panel");
    listEl = shadow.querySelector(".list");
    summaryEl = shadow.querySelector(".statusbar");
    emptyEl = shadow.querySelector(".empty");
    toastEl = shadow.querySelector(".toast");
    viewerBtnEl = shadow.querySelector(".viewer-btn");
    batchBtnEl = shadow.querySelector('[data-act="batch"]');

    fabEl.addEventListener("click", () => setPanelOpen(!panelOpen));
    viewerBtnEl.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      enqueueViewer();
    });

    shadow.querySelector(".panel").addEventListener("click", (ev) => {
      const btn = ev.target.closest && ev.target.closest("[data-act]");
      if (!btn) return;
      const act = btn.getAttribute("data-act");
      if (act === "close") { setPanelOpen(false); return; }
      if (act === "batch") { toggleBulkDownload(); return; }
      if (act === "clear") { clearFinished(); return; }
      const row = btn.closest(".task");
      if (!row) return;
      const id = Number(row.getAttribute("data-id"));
      const task = tasks.find((t) => t.id === id);
      if (act === "cancel") cancelTask(task);
      else if (act === "retry") retryTask(task);
      else if (act === "remove") removeTask(task);
    });

    syncRows();
    scheduleRender();
  }

  function setPanelOpen(open) {
    panelOpen = Boolean(open);
    if (panelEl) panelEl.hidden = !panelOpen;
  }

  let toastTimer = null;
  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2600);
  }

  function flashTask(id) {
    const refs = rowEls.get(id);
    if (!refs) return;
    refs.root.scrollIntoView({ block: "nearest" });
    refs.root.style.outline = "2px solid #3390ec";
    setTimeout(() => { refs.root.style.outline = ""; }, 700);
  }

  function statusLabel(task) {
    switch (task.status) {
      case T.QUEUED: return "Menunggu";
      case T.RESOLVING: return "Mencari URL";
      case T.DOWNLOADING: return "Mengunduh";
      case T.DONE: return "Selesai";
      case T.FAILED: return "Gagal";
      case T.CANCELED: return "Dibatalkan";
      default: return task.status;
    }
  }

  function createRow(task) {
    const root = document.createElement("div");
    root.className = "task";
    root.setAttribute("data-id", String(task.id));
    root.setAttribute("data-status", task.status);
    root.innerHTML = `
      <div class="row1">
        <div class="fname"></div>
        <div class="pct"></div>
      </div>
      <div class="bar"><div class="fill"></div></div>
      <div class="row2">
        <div class="meta"></div>
        <div class="acts">
          <button class="btn cancel" data-act="cancel" title="Batalkan unduhan">Batal</button>
          <button class="btn retry" data-act="retry" title="Ulangi unduhan">Ulangi</button>
          <button class="btn remove" data-act="remove" title="Hapus dari daftar">✕</button>
        </div>
      </div>
    `;
    return {
      root,
      fname: root.querySelector(".fname"),
      pct: root.querySelector(".pct"),
      fill: root.querySelector(".fill"),
      meta: root.querySelector(".meta"),
      cancel: root.querySelector(".btn.cancel"),
      retry: root.querySelector(".btn.retry"),
      remove: root.querySelector(".btn.remove"),
    };
  }

  function syncRows() {
    if (!listEl) return;
    const alive = new Set(tasks.map((t) => t.id));
    for (const [id, refs] of rowEls) {
      if (!alive.has(id)) { refs.root.remove(); rowEls.delete(id); }
    }
    for (const task of tasks) {
      if (rowEls.has(task.id)) continue;
      const refs = createRow(task);
      rowEls.set(task.id, refs);
      listEl.appendChild(refs.root);
    }
    if (emptyEl) emptyEl.hidden = tasks.length > 0;
    updateAllRows();
  }

  function updateRow(task) {
    const refs = rowEls.get(task.id);
    if (!refs) return;

    const pct = task.total > 0 ? Math.min(100, (task.loaded / task.total) * 100) : 0;
    const active = task.status === T.QUEUED || task.status === T.RESOLVING || task.status === T.DOWNLOADING;
    const done = task.status === T.DONE;
    const isDownloading = task.status === T.DOWNLOADING;

    const mediaLabel = task.type === "photo" ? "Foto" : (task.type === "media" ? "Media" : "Video");
    refs.root.setAttribute("data-status", task.status);
    refs.fname.textContent = task.fileName || (task.mid ? `${mediaLabel} ${task.mid}` : mediaLabel);
    refs.fname.title = refs.fname.textContent;

    // Percent label
    if (done) refs.pct.textContent = "100%";
    else if (isDownloading) refs.pct.textContent = task.total > 0 ? `${Math.floor(pct)}%` : formatBytes(task.loaded);
    else if (task.status === T.FAILED) refs.pct.textContent = "Gagal";
    else if (task.status === T.CANCELED) refs.pct.textContent = "Batal";
    else if (task.status === T.RESOLVING) refs.pct.textContent = "…";
    else refs.pct.textContent = "Antre";

    // Progress bar
    if (isDownloading && task.total <= 0) {
      refs.fill.classList.add("indeterminate");
      refs.fill.style.width = "";
    } else {
      refs.fill.classList.remove("indeterminate");
      refs.fill.style.width = task.status === T.FAILED && task.loaded === 0
        ? (task.total > 0 ? "100%" : "0%")
        : `${done ? 100 : pct}%`;
      if (task.status === T.FAILED && task.loaded === 0 && task.total <= 0) refs.fill.style.width = "100%";
    }

    // Meta line
    if (task.status === T.QUEUED) {
      refs.meta.textContent = "Dalam antrean…";
    } else if (task.status === T.RESOLVING) {
      refs.meta.textContent = "Mengambil info media dari Telegram…";
    } else if (isDownloading) {
      const parts = [];
      parts.push(task.total > 0 ? `${formatBytes(task.loaded)} / ${formatBytes(task.total)}` : formatBytes(task.loaded));
      if (task.speed > 0) parts.push(`${formatBytes(task.speed)}/s`);
      if (task.total > 0 && task.speed > 0) parts.push(`ETA ${formatEta(task.eta)}`);
      refs.meta.textContent = parts.join(" • ");
    } else if (done) {
      refs.meta.textContent = `${formatBytes(task.loaded)} • tersimpan`;
    } else if (task.status === T.FAILED) {
      refs.meta.textContent = task.error || "Terjadi kesalahan";
    } else if (task.status === T.CANCELED) {
      refs.meta.textContent = task.loaded > 0 ? `Dibatalkan di ${task.total > 0 ? Math.floor((task.loaded / task.total) * 100) + "%" : formatBytes(task.loaded)}` : "Dibatalkan";
    }

    // Buttons visibility
    refs.cancel.hidden = !active;
    refs.retry.hidden = !(task.status === T.FAILED || task.status === T.CANCELED);
    refs.remove.hidden = active;
    refs.remove.title = active ? "" : "Hapus dari daftar";
  }

  function updateAllRows() {
    for (const task of tasks) updateRow(task);
    if (!fabEl) return;
    const activeCount = tasks.filter((t) =>
      t.status === T.QUEUED || t.status === T.RESOLVING || t.status === T.DOWNLOADING
    ).length;
    const scanning = bulkScan.active;
    fabBadgeEl.hidden = activeCount === 0 && !scanning;
    fabBadgeEl.textContent = scanning && activeCount === 0 ? "…" : String(activeCount);
    updateBulkButtonUi();
    if (summaryEl) {
      const doneCount = tasks.filter((t) => t.status === T.DONE).length;
      const taskPart = tasks.length
        ? `${activeCount} aktif • ${doneCount} selesai • ${tasks.length} total`
        : "";
      if (scanning) {
        summaryEl.hidden = false;
        summaryEl.textContent =
          `Memindai riwayat… ${bulkScan.found} media ditemukan` +
          (bulkScan.total > 0 ? ` / ${bulkScan.total}` : "") +
          ` • ${bulkScan.enqueued} baru, ${bulkScan.skipped} dilewati` +
          (taskPart ? ` • ${taskPart}` : "");
      } else if (bulkScan.note) {
        summaryEl.hidden = false;
        summaryEl.textContent = bulkScan.note + (taskPart ? ` • ${taskPart}` : "");
      } else {
        summaryEl.hidden = tasks.length === 0;
        summaryEl.textContent = taskPart;
      }
    }
  }

  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (!listEl) return;
      updateAllRows();
    }, CFG.uiIntervalMs);
  }

  // ---------------------------------------------------------------------------
  // DOM injection: bubble buttons + viewer button
  // ---------------------------------------------------------------------------
  // Find the element that owns the message id for a media container.
  //  - Album item with its own data-mid: that item's id (each album item is its own message).
  //  - Otherwise the bubble's data-mid, then any [data-mid].
  //  - An album item without its own data-mid must NOT use the bubble id for photos:
  //    that id belongs to the first item and would fetch the wrong picture.
  function findMediaContext(target) {
    const ownItem = target.closest(".album-item[data-mid]");
    const bubble = target.closest(".bubble[data-mid]");
    const anyMid = target.closest("[data-mid]");
    const el = ownItem || bubble || anyMid || target.closest(".bubble");
    return {
      el,
      inAlbum: !!target.closest(".album-item"),
      hasOwnItemMid: !!ownItem,
    };
  }

  function readPeerIdFor(el, fallback) {
    let pid = "";
    if (el && el.getAttribute) pid = el.getAttribute("data-peer-id") || "";
    if (!pid && el && el.closest) {
      const holder = el.closest("[data-peer-id]");
      if (holder) pid = holder.getAttribute("data-peer-id") || "";
    }
    return pid || fallback || getPeerId();
  }

  function addBubbleButton(target, kind) {
    if (!target || !target.querySelector) return;
    if (target.querySelector(":scope > .tgkdl-btn")) return;

    const ctx0 = findMediaContext(target);
    const pid = readPeerIdFor(ctx0.el, "");
    const mid = (ctx0.el && ctx0.el.getAttribute && ctx0.el.getAttribute("data-mid")) || "";
    const preferDirect0 = kind === "photo" && ctx0.inAlbum && !ctx0.hasOwnItemMid;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tgkdl-btn";
    btn.textContent = "↓";
    btn.setAttribute("data-kind", kind);
    btn.setAttribute("data-tgkdl-btn", "1");
    btn.setAttribute("data-tgkdl-pid", pid || "");
    btn.setAttribute("data-tgkdl-mid", mid || "");
    btn.setAttribute("data-tgkdl-type", kind);
    if (preferDirect0) btn.setAttribute("data-tgkdl-prefer-direct", "1");
    btn.title = kind === "photo" ? "Download foto (kualitas asli)" : "Download video (tanpa kuota)";
    btn.setAttribute("aria-label", btn.title);

    try {
      if (getComputedStyle(target).position === "static") target.style.position = "relative";
    } catch (_) {}

    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();

      // Re-read the context at click time: the virtualized list may recycle DOM nodes.
      const ctx = findMediaContext(target);
      const pidNow = readPeerIdFor(ctx.el, btn.getAttribute("data-tgkdl-pid"));
      const midNow = (ctx.el && ctx.el.getAttribute && ctx.el.getAttribute("data-mid")) ||
        btn.getAttribute("data-tgkdl-mid") || "";
      const hasVideoNow = !!target.querySelector("video, .media-video") ||
        Array.from(target.querySelectorAll(".video-time, .video-duration")).some(isVisible);
      const hasPhotoNow = !!target.querySelector("img.media-photo");
      const kindNow = hasVideoNow ? "video" : (hasPhotoNow ? "photo" : kind);

      const videoEl = target.querySelector("video") || (target.tagName === "VIDEO" ? target : null);
      const imgEl = target.querySelector("img.media-photo") || (target.tagName === "IMG" ? target : null);
      let directUrl = "";
      let meta = null;
      if (kindNow === "photo") {
        directUrl = getImageSrc(imgEl);
        if (!isUsableImageUrl(directUrl)) directUrl = "";
      } else {
        directUrl = getVideoSrc(videoEl);
        if (!isUsableMediaUrl(directUrl)) directUrl = "";
        meta = decodeStreamPayload(directUrl);
      }
      const preferDirect = kindNow === "photo" && ctx.inAlbum && !ctx.hasOwnItemMid;

      btn.setAttribute("data-tgkdl-type", kindNow);
      btn.setAttribute("data-tgkdl-prefer-direct", preferDirect ? "1" : "");
      lastCtx = { pid: pidNow, mid: midNow };
      enqueueFromContext({
        pid: pidNow,
        mid: midNow,
        directUrl,
        videoEl: kindNow === "video" ? videoEl : null,
        imgEl: kindNow === "photo" ? imgEl : null,
        fileName: (meta && meta.fileName) || "",
        type: kindNow,
        preferDirect,
      });
    }, true);

    target.appendChild(btn);
  }

  function addBubbleButtons() {
    if (!document.body) return;
    injectPageStyle();
    const markerSel = "video, .video-time, .video-duration, .media-video, img.media-photo";
    const scopes = ["#column-center", "#MiddleColumn"];
    for (const scopeSel of scopes) {
      const scope = document.querySelector(scopeSel);
      if (!scope) continue;

      // Collect media containers first. A video poster can itself be an <img>,
      // so deciding per container (not per marker) avoids labelling a video as a photo.
      const targets = new Set();
      for (const marker of scope.querySelectorAll(markerSel)) {
        if (marker.closest(".tgkdl-btn")) continue;
        if (isViewerElement(marker)) continue;
        if (marker.closest("#column-right, #column-left, .sidebar-left, .sidebar-right")) continue;
        const target =
          marker.closest(".media-container, .album-item, .media-inner") ||
          marker.closest(".bubble") ||
          (marker.closest("a, .attachment") || marker.parentElement);
        if (target) targets.add(target);
      }

      for (const target of targets) {
        if (target.querySelector(":scope > .tgkdl-btn")) continue;
        const hasVideo = !!target.querySelector("video, .media-video") ||
          Array.from(target.querySelectorAll(".video-time, .video-duration")).some(isVisible);
        const hasPhoto = !!target.querySelector("img.media-photo");
        if (!hasVideo && !hasPhoto) continue;
        const kind = hasVideo ? "video" : "photo";
        addBubbleButton(target, kind);
      }
    }
  }

  function syncViewerButton() {
    if (!viewerBtnEl) return;
    const root = findViewerRoot();
    if (!root) {
      viewerBtnEl.hidden = true;
      return;
    }
    const target = readViewerTarget();
    let kind = target ? target.kind : "";
    if (!kind) kind = findViewerVideo() ? "video" : (findViewerImage() ? "photo" : "");
    if (!kind) {
      viewerBtnEl.hidden = true;
      return;
    }
    viewerBtnEl.hidden = false;
    if (viewerBtnEl.getAttribute("data-kind") !== kind) {
      viewerBtnEl.setAttribute("data-kind", kind);
      const label = kind === "photo" ? "Foto" : "Video";
      viewerBtnEl.innerHTML = `<span style="font-size:15px;line-height:1">⬇</span><span>Download ${label}</span>`;
      viewerBtnEl.title = kind === "photo"
        ? "Download foto ini (kualitas asli)"
        : "Download video ini (tanpa kuota)";
    }
  }

  function scanDom() {
    try {
      if (!host) injectUi();
      addBubbleButtons();
      syncViewerButton();
    } catch (e) {
      console.warn("[tgkdl] scan error:", e);
    }
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanDom();
    }, 250);
  }

  let lastHref = location.href;
  function watchNavigation() {
    if (location.href !== lastHref) {
      lastHref = location.href;
      lastCtx = null;
      // Never let a scan started in the previous chat keep enqueueing here.
      if (bulkScan.active) {
        bulkScan.active = false;
        bulkScan.runId++;
      }
      bulkScan.note = "";
      bulkScan.error = "";
      scheduleRender();
      scheduleScan();
    }
  }

  function boot() {
    try {
      injectUi();
    } catch (e) {
      console.error("[tgkdl] UI injection failed:", e);
      try { window.__tgkdlBoot.uiError = String((e && e.message) || e); } catch (_) {}
    }
    scanDom();

    // Track the last message the user interacted with (used by the viewer button).
    document.addEventListener("click", (ev) => {
      const el = ev.target;
      if (!el || !el.closest) return;
      if (el.closest(".tgkdl-btn, .viewer-btn, #tgkdl-host")) return;
      // An album item's own data-mid wins over the bubble's main mid.
      const ctxEl = el.closest(
        "#column-center .album-item[data-mid], #MiddleColumn .album-item[data-mid], " +
        "#column-center .bubble[data-mid], #column-center .media-container[data-mid], #column-center [data-mid], " +
        "#MiddleColumn .bubble[data-mid], #MiddleColumn [data-mid]"
      );
      if (!ctxEl) return;
      const mid = ctxEl.getAttribute("data-mid");
      if (!mid) return;
      const pid = readPeerIdFor(ctxEl, "");
      if (pid) lastCtx = { pid, mid };
    }, true);

    // DOM observer (throttled).
    try {
      new MutationObserver(scheduleScan).observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    } catch (e) {
      console.warn("[tgkdl] MutationObserver unavailable:", e);
    }

    setInterval(() => {
      watchNavigation();
      scanDom();
    }, CFG.scanIntervalMs);

    window.addEventListener("popstate", scheduleScan);
    window.addEventListener("hashchange", scheduleScan);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) scheduleScan(); });

    // Debug / automation hook.
    window.__tgkdl = {
      version: "1.2.0",
      boot: window.__tgkdlBoot || null,
      tasks,
      bulkScan,
      enqueueFromContext,
      enqueueViewer,
      startBulkDownload,
      stopBulkScan,
      toggleBulkDownload,
      enqueueVisibleMediaFromDom,
      enqueueAllVisibleMedia, // backwards-compatible alias -> startBulkDownload
      enqueueAllVisibleVideos, // backwards-compatible alias
      cancelTask,
      retryTask,
      removeTask,
      clearFinished,
      scan: scanDom,
      resolveMediaFromMessage,
      resolveDocFromMessage,
      readViewerTarget,
      pickBestPhotoSize,
      _state: () => ({ running, panelOpen, lastCtx }),
    };
    try { window.__tgkdlBoot.booted = true; } catch (_) {}
  }

  function start() {
    try {
      boot();
    } catch (e) {
      console.error("[tgkdl] boot failed:", e);
      try { window.__tgkdlBoot.error = String((e && e.message) || e); } catch (_) {}
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
