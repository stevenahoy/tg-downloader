// Tombol "Bulk download" di bawah setiap album Telegram Web K.
(function () {
  "use strict";
  if (window.top !== window.self) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const VIEW = ".media-viewer-whole, .media-viewer-movers";
  let active = null; // tombol album yang sedang bekerja
  let chain = Promise.resolve(); // viewer hanya bisa dibuka satu per satu

  // Elemen terbesar yang tampil di luar chat dan sidebar, apa pun nama kelas viewer-nya.
  function biggest(tag) {
    const area = (el) => { const r = el.getBoundingClientRect(); return r.width * r.height; };
    return Array.from(document.querySelectorAll(tag))
      .filter((el) => !el.closest("#column-left, #column-center, #column-right") &&
        area(el) > 40000 && getComputedStyle(el).visibility !== "hidden")
      .sort((a, b) => area(b) - area(a))[0];
  }

  const viewerOpen = () => !!document.querySelector(".media-viewer-whole.active") || !!biggest("video");

  function current() {
    const video = biggest("video");
    if (video) {
      const url = video.currentSrc || video.src || (video.querySelector("source") || {}).src;
      return url ? { type: "video", url } : null;
    }
    const img = biggest("img");
    const url = img && (img.currentSrc || img.src);
    return url && !url.startsWith("data:") ? { type: "photo", url } : null;
  }

  // Tunggu URL stabil, supaya bukan thumbnail yang terambil.
  async function waitMedia(isVideo) {
    let last = "", since = 0;
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      const m = current();
      if (m && (!isVideo || m.type === "video")) {
        if (m.url !== last) { last = m.url; since = Date.now(); }
        else if (Date.now() - since >= (isVideo ? 300 : 1800)) return m;
      }
      await sleep(200);
    }
    return null;
  }

  async function closeViewer() {
    const x = Array.from(document.querySelectorAll(".media-viewer-whole button, .media-viewer-whole .btn-icon"))
      .find((el) => /close/i.test(el.className + " " + (el.title || "")));
    if (x) x.click(); else
    document.dispatchEvent(new KeyboardEvent("keydown",
      { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true }));
    for (let i = 0; i < 25 && viewerOpen(); i++) await sleep(200);
    await sleep(400);
  }

  const isVideoItem = (item) => !!item.querySelector("video, .video-time");

  // Buka viewer, ambil alamat media, tutup lagi. Unduhan jalan di antrean.
  // Tombol "Download" milik script utama muncul saat viewer sudah siap.
  const viewerButton = () => {
    const host = document.getElementById("tgkdl-host");
    const b = host && host.shadowRoot && host.shadowRoot.querySelector(".viewer-btn");
    return b && !b.hidden ? b : null;
  };

  function grab(item) {
    const job = chain.then(async () => {
      const api = window.__tgkdl;
      if (!api || !item.isConnected) return false;
      (item.querySelector("video, img.media-photo, .media-container") || item).click();
      for (let i = 0; i < 75 && !viewerButton(); i++) await sleep(200);
      if (!viewerButton()) {
        console.log("[tg-bulk] viewer tidak terbuka", item);
        return false;
      }
      await sleep(1500); // beri waktu video dimuat
      const task = api.enqueueViewer(); // sama dengan klik tombol Download di viewer
      // Kalau alamat belum tercatat, biarkan viewer terbuka sampai ditemukan.
      while (task && !task.directUrl && !task.viewerTarget &&
             ["queued", "resolving"].includes(task.status)) await sleep(250);
      console.log("[tg-bulk] hasil:", task ? task.status + " " + task.error : "ditolak");
      await closeViewer();
      return !!task && task.status !== "failed";
    });
    chain = job.catch((e) => { console.warn("[tg-bulk]", e); return false; });
    return chain;
  }

  // Tombol ↓ pada video: tidak perlu buka videonya sendiri.
  window.addEventListener("click", (ev) => {
    const btn = ev.target.closest && ev.target.closest(".tgkdl-btn");
    if (!btn) return;
    const item = btn.closest(".album-item") || btn.parentElement;
    if (!isVideoItem(item)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    grab(item).then((ok) => { if (!ok) alert("Video tidak berhasil diambil. Coba klik lagi."); });
  }, true);

  const quiet = (el) => ["click", "mousedown", "mouseup"].forEach((e) =>
    el.addEventListener(e, (ev) => ev.stopPropagation()));

  const checked = (bubble) => Array.from(bubble.querySelectorAll(".album-item"))
    .filter((item) => item.querySelector('.tg-pick[data-on="1"]'));

  function label(bubble, btn) {
    const total = bubble.querySelectorAll(".album-item").length;
    btn.textContent = `⬇ Download terpilih (${checked(bubble).length}/${total})`;
  }

  async function downloadAlbum(bubble, btn) {
    if (active === btn) { active = null; return; } // klik lagi = stop
    if (active) return alert("Masih ada album yang diproses.");
    const items = checked(bubble);
    if (!items.length) return alert("Centang dulu media yang mau diunduh.");
    active = btn;
    let ok = 0;
    for (let i = 0; i < items.length && active === btn; i++) {
      btn.textContent = `Mengambil ${i + 1}/${items.length} (klik untuk stop)`;
      if (await grab(items[i])) ok++;
    }
    btn.textContent = `${ok}/${items.length} masuk antrean (klik untuk ulang)`;
    if (active === btn) active = null;
  }

  function addButtons() {
    document.querySelectorAll("#column-center .bubble").forEach((bubble) => {
      const items = bubble.querySelectorAll(".album-item");
      const album = bubble.querySelector(".attachment");
      if (!items.length || !album) return;
      let btn = bubble.querySelector(".tg-album-bulk");
      items.forEach((item) => {
        if (item.querySelector(".tg-pick")) return;
        const box = document.createElement("button");
        box.type = "button";
        box.className = "tg-pick";
        box.dataset.on = "1";
        box.textContent = "✓";
        box.style.cssText = "position:absolute;left:8px;bottom:8px;width:30px;height:30px;padding:0;z-index:31;cursor:pointer;border:2px solid #fff;border-radius:6px;background:#3390ec;color:#fff;font:700 18px system-ui";
        if (getComputedStyle(item).position === "static") item.style.position = "relative";
        quiet(box);
        box.addEventListener("click", (ev) => {
          ev.preventDefault();
          const on = box.dataset.on !== "1";
          box.dataset.on = on ? "1" : "0";
          box.textContent = on ? "✓" : "";
          box.style.background = on ? "#3390ec" : "#0008";
          label(bubble, bubble.querySelector(".tg-album-bulk"));
        });
        item.appendChild(box);
      });
      if (btn) return;
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tg-album-bulk";
      btn.style.cssText = "display:block;width:100%;border:0;border-top:2px solid #fff3;padding:9px;background:#3390ec;color:#fff;cursor:pointer;font:600 14px system-ui";
      quiet(btn);
      btn.addEventListener("click", () => downloadAlbum(bubble, btn));
      album.after(btn);
      label(bubble, btn);
    });
  }

  console.log("[tg-bulk] versi 5 aktif");
  setInterval(addButtons, 1000);
})();

// Perbaikan file terpotong: endpoint stream Telegram hanya memberi satu potongan
// per request, jadi ambil semua potongan lalu gabungkan menjadi satu respons.
(function () {
  "use strict";
  const original = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const range = init && init.headers && init.headers.Range;
    if (!url.includes("stream/") || range !== "bytes=0-") return original.apply(this, arguments);

    const get = (start) => original.call(window, input, { ...init, headers: { ...init.headers, Range: `bytes=${start}-` } });
    const parse = (res) => /bytes (\d+)-(\d+)\/(\d+)/.exec(res.headers.get("Content-Range") || "");
    const first = await get(0);
    let info = parse(first);
    if (first.status !== 206 || !info) return first;

    const total = Number(info[3]);
    let res = first, next = 0;
    const body = new ReadableStream({
      async pull(controller) {
        if (!res) {
          res = await get(next);
          info = parse(res);
          if (res.status !== 206 || !info || Number(info[1]) !== next) throw new Error(`Potongan gagal di byte ${next}`);
        }
        const data = new Uint8Array(await res.arrayBuffer());
        res = null;
        if (!data.length) throw new Error("Potongan kosong");
        controller.enqueue(data);
        next += data.length;
        if (next >= total) controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": first.headers.get("Content-Type") || "", "Content-Length": String(total) },
    });
  };
})();
