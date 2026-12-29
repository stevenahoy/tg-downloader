// ==UserScript==
// @name         Universal Blob & Media Downloader
// @namespace    blobdl.local
// @version      1.0.0
// @description  Daftar dan unduh blob, video, audio, dan gambar di halaman. Tanpa request ke server lain.
// @match        *://*/*
// @exclude      https://web.telegram.org/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// ==/UserScript==

(function () {
  "use strict";
  const items = new Map(); // url -> {url, blob, type, mse}
  const MIN_IMG = 200;     // abaikan ikon / gambar kecil

  // Tangkap blob saat dibuat, supaya tetap bisa diunduh walau sudah di-revoke.
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = function (obj) {
    const url = origCreate.apply(this, arguments);
    try {
      if (obj instanceof Blob) {
        if (/^(video|audio|image)\/|pdf|zip/.test(obj.type) && obj.size > 20000)
          add(url, { blob: obj, type: obj.type });
      } else {
        add(url, { type: "stream", mse: true }); // MediaSource: bukan file utuh
      }
    } catch (_) {}
    return url;
  };

  function add(url, info) {
    if (!url || url.startsWith("data:")) return;
    const old = items.get(url);
    if (old) { old.type = old.type || info.type; return; }
    items.set(url, { url, ...info });
    schedule();
  }

  function scan() {
    document.querySelectorAll("video, audio, video source, audio source").forEach((el) => {
      const url = el.currentSrc || el.src;
      const kind = (el.closest("video, audio") || el).tagName.toLowerCase();
      if (url && !/\.m3u8|\.mpd/i.test(url)) add(url, { type: kind });
    });
    document.querySelectorAll("img").forEach((img) => {
      const url = img.currentSrc || img.src;
      if (img.naturalWidth >= MIN_IMG && img.naturalHeight >= MIN_IMG) add(url, { type: "image" });
    });
  }

  const EXT = { "video/mp4": "mp4", "video/webm": "webm", "audio/mpeg": "mp3", "audio/mp4": "m4a",
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
    "application/pdf": "pdf", "application/zip": "zip" };

  function save(href, name) {
    const a = document.createElement("a");
    a.href = href;
    a.download = name;
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
  }

  async function download(item, n) {
    if (item.mse) return false;
    let blob = item.blob;
    if (!blob) {
      const res = await fetch(item.url, { credentials: "include" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      blob = await res.blob();
    }
    const mime = blob.type.split(";")[0];
    const href = origCreate.call(URL, blob);
    save(href, `media-${Date.now()}-${n}.${EXT[mime] || "bin"}`);
    setTimeout(() => URL.revokeObjectURL(href), 60000);
    return true;
  }

  // ---------- UI ----------
  let root, list, fab, open = false, timer = null, busy = false;

  function button(text, onClick) {
    const b = document.createElement("button");
    b.textContent = text;
    b.style.cssText = "border:0;border-radius:8px;padding:6px 10px;margin:2px;background:#3390ec;color:#fff;cursor:pointer;font:600 12px system-ui";
    b.onclick = onClick;
    return b;
  }

  function mount() {
    if (root || !document.body) return;
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;right:16px;bottom:80px;z-index:2147483647";
    root = host.attachShadow({ mode: "open" });
    list = document.createElement("div");
    list.style.cssText = "display:none;width:300px;max-height:55vh;overflow:auto;background:#17212b;color:#eee;padding:8px;border-radius:12px;font:12px system-ui;margin-bottom:6px";
    fab = button("⬇ 0", () => { open = !open; render(); });
    root.append(list, fab);
    document.documentElement.appendChild(host);
  }

  async function run(entries) {
    if (busy) return;
    busy = true;
    let ok = 0, fail = 0, n = 0;
    for (const item of entries) {
      try { (await download(item, ++n)) ? ok++ : fail++; }
      catch (_) { fail++; }
      await new Promise((r) => setTimeout(r, 800)); // jeda agar tidak diblokir browser
    }
    busy = false;
    fab.textContent = `✔ ${ok} diunduh, ${fail} gagal`;
    setTimeout(render, 3000);
  }

  function render() {
    mount();
    if (!root) return;
    const all = [...items.values()];
    fab.textContent = `⬇ ${all.length}`;
    fab.style.display = all.length ? "" : "none";
    list.style.display = open && all.length ? "block" : "none";
    if (!open) return;
    list.replaceChildren(button("Unduh semua", () => run(all.filter((i) => !i.mse))));
    all.forEach((item, i) => {
      const row = document.createElement("div");
      const size = item.blob ? ` • ${(item.blob.size / 1048576).toFixed(2)} MB` : "";
      row.textContent = `${i + 1}. ${item.type}${size} `;
      row.append(item.mse ? "(streaming, tidak didukung)" : button("Unduh", () => run([item])));
      list.append(row);
    });
  }

  function schedule() {
    if (!timer) timer = setTimeout(() => { timer = null; render(); }, 400);
  }

  setInterval(() => { if (document.body) scan(); }, 1500);
})();
