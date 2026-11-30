/* PartySync PP-18 seamless mirror. The Mac's `screen` message may carry
 *   mirror: { id, url, mode: "hls" | "jpeg" }
 * and this layer draws that picture over the page WITHOUT touching the CAF media session,
 * so the screen's house audio (the WAV session the sync loop measures) never stops.
 *  - primary: a muted second <video> (#ps-mirror-video) playing the Mac's http MPEG-TS HLS via
 *    hls.js/MSE (vendored, loaded only when a mirror first appears), or native HLS when MSE
 *    is missing. This page already fetched the Mac's http mirror HLS by XHR (CAF, 1C4B31D1),
 *    and the Mac sends CORS headers.
 *  - fallback: `mirrorFrame` JPEGs over the PartySync Cast channel, when hls.js/MSE is
 *    missing, fails fatally, or shows no picture within START_TIMEOUT_MS.
 * Every state change is reported to the Mac as `mirrorAck` {id, state, path, reason}.
 * No `mirror` field (older Macs, mirror off) = this file does nothing. */
(function () {
  "use strict";
  var VERSION = "pp15-2026-11-29c";
  var HLS_SRC = "vendor/hls.light.min.js?v=1.7.4";
  var START_TIMEOUT_MS = 12000;
  var STALL_MS = 15000;
  var cur = null, state = "off", path = "none", send = null;
  var layer, video, img, hls = null, hlsPromise = null, startTimer = 0, stallTimer = 0;
  var lastSeq = 0, lastTime = -1, lastProgressAt = 0, recovered = false, frames = 0, playErr = "";

  function css() {
    var s = document.createElement("style");
    s.textContent = [
      "#ps-mirror{position:fixed;inset:0;z-index:2147483002;display:none;background:#000;pointer-events:none}",
      "#ps-mirror.on{display:block}",
      "#ps-mirror video,#ps-mirror img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;display:none;background:#000}",
      "body.ps-mirror touch-controls{display:none !important}",
      "body.ps-mirror.ps-touch cast-media-player{display:none !important}"
    ].join("\n");
    document.head.appendChild(s);
  }

  function build() {
    css();
    layer = document.createElement("div"); layer.id = "ps-mirror";
    video = document.createElement("video"); video.id = "ps-mirror-video";
    video.muted = true; video.defaultMuted = true; video.autoplay = true;
    video.setAttribute("muted", ""); video.setAttribute("playsinline", "");
    img = document.createElement("img"); img.id = "ps-mirror-img"; img.alt = "";
    layer.appendChild(video); layer.appendChild(img);
    document.body.appendChild(layer);
    video.addEventListener("playing", function () {
      if (cur && path !== "jpeg") { clearTimeout(startTimer); setState("playing", path); }
    });
    // Chrome will not start a <video> while the page is hidden; retry when data or visibility arrives.
    video.addEventListener("canplay", tryPlay);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) { tryPlay(); return; }
      // Chrome will not play a <video> in a hidden page, so a hidden screen gets JPEG frames instead
      // (they resume painting the moment it is shown). PP-18 live tests: Nest Hubs hide the page on
      // their own (screen styles too, no mirror needed); the mirror is not what hides it.
      if (cur && cur.ready && path !== "jpeg" && path !== "none") startJpeg("page hidden after video start");
    });
  }

  /* What the mirror layer is really drawing, for the Mac log (strings/numbers only). */
  /* Paint probe: requestAnimationFrame only runs while the page is really being rendered, so
   * frames painted in the last 10 s tell whether "vis=hidden" means nothing is drawn. */
  var rafCount = 0, rafLast = 0;
  (function rafTick() { rafCount++; requestAnimationFrame(rafTick); })();
  function paints() { var n = rafCount - rafLast; rafLast = rafCount; return n; }

  function stats() {
    var s = "";
    try {
      if (path === "jpeg") return "jpeg frames=" + frames + " img=" + img.naturalWidth + "x" + img.naturalHeight +
        " vis=" + document.visibilityState + " raf=" + paints();
      var q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
      s = "t=" + video.currentTime.toFixed(1) + " " + video.videoWidth + "x" + video.videoHeight +
        (q ? " decoded=" + q.totalVideoFrames + " dropped=" + q.droppedVideoFrames : "") +
        " paused=" + video.paused + " muted=" + video.muted + " vis=" + document.visibilityState +
        (playErr ? " playErr=" + playErr : "") + " raf=" + paints();
      if (hls && hls.latency != null && isFinite(hls.latency)) s += " latency=" + hls.latency.toFixed(1);
    } catch (e) { s = "err " + e; }
    return s;
  }

  function ack(reason) {
    if (!send || !cur) return;
    try {
      var payload = { type: "mirrorAck", version: VERSION, id: cur.id, state: state, path: path, reason: reason || "", frames: frames, stats: stats() };
      if (hls && hls.latency != null && isFinite(hls.latency)) payload.latency = hls.latency;
      send(payload);
    } catch (e) {}
  }

  // Jump toward the live edge when hls.js has drifted (TVs were 1.1–1.8 s
  // apart). Target is one 0.4 s segment plus a little margin.
  var CATCHUP_SEC = 0.70;
  function catchUpLive() {
    if (!hls || path !== "hls.js" || state !== "playing") return;
    var lat = hls.latency;
    if (lat == null || !isFinite(lat) || lat <= CATCHUP_SEC) return;
    if (video.currentTime < 1) return;
    var pos = hls.liveSyncPosition;
    if (pos == null || !isFinite(pos)) return;
    if (Math.abs(video.currentTime - pos) < 0.05) return;
    try { video.currentTime = pos; } catch (e) {}
  }

  /* Heartbeat while a mirror is up: proof it keeps playing (or not), every 10 s. */
  setInterval(function () { if (cur && state !== "off") ack(); }, 10000);
  setInterval(function () { if (cur && state === "playing") catchUpLive(); }, 1000);

  function setState(s, p, reason) {
    if (s === state && p === path && !reason) return;
    state = s; path = p; ack(reason);
  }

  function show(on) {
    layer.classList.toggle("on", on);
    document.body.classList.toggle("ps-mirror", on);
    if (window.PartySyncScreens) { try { window.PartySyncScreens.render(); } catch (e) {} }
  }

  function tryPlay() {
    if (!cur || path === "jpeg" || path === "none" || !video.paused) return;
    try {
      var p = video.play();
      if (p && p.catch) p.catch(function (e) { playErr = (e && e.name) || "rejected"; });
    } catch (e) { playErr = e.name || "threw"; }
  }

  function stopVideo() {
    clearTimeout(startTimer); clearInterval(stallTimer);
    if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
    try { video.pause(); } catch (e) {}
    video.removeAttribute("src");
    try { video.load(); } catch (e) {}
    video.style.display = "none";
  }

  function teardown() {
    stopVideo();
    img.style.display = "none"; img.removeAttribute("src");
    if (cur) { state = "off"; path = "none"; ack(); }
    cur = null; lastSeq = 0; frames = 0;
    show(false);
  }

  function loadHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsPromise) return hlsPromise;
    hlsPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = HLS_SRC;
      s.onload = function () { window.Hls ? resolve(window.Hls) : reject(new Error("no Hls")); };
      s.onerror = function () { hlsPromise = null; reject(new Error("load failed")); };
      document.head.appendChild(s);
    });
    return hlsPromise;
  }

  function watchStall() {
    clearInterval(stallTimer);
    lastTime = -1; lastProgressAt = Date.now();
    stallTimer = setInterval(function () {
      if (!cur || path === "jpeg") return;
      if (video.currentTime !== lastTime) { lastTime = video.currentTime; lastProgressAt = Date.now(); return; }
      if (state === "playing" && Date.now() - lastProgressAt > STALL_MS) startJpeg("picture stalled " + STALL_MS / 1000 + " s");
    }, 1000);
  }

  function startVideo() {
    var want = cur;
    video.style.display = "block";
    recovered = false;
    setState("loading", "hls.js");
    startTimer = setTimeout(function () {
      if (cur === want && state !== "playing") startJpeg("no picture in " + START_TIMEOUT_MS / 1000 + " s");
    }, START_TIMEOUT_MS);
    loadHls().then(function (Hls) {
      if (cur !== want || path === "jpeg") return;
      if (Hls.isSupported()) {
        path = "hls.js";
        hls = new Hls({
          enableWorker: true, lowLatencyMode: false,
          liveSyncDurationCount: 1, liveMaxLatencyDurationCount: 2,
          maxBufferLength: 6, backBufferLength: 4, capLevelToPlayerSize: true
        });
        hls.on(Hls.Events.ERROR, function (_e, d) {
          if (!d || !d.fatal || cur !== want) return;
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) { recovered = true; hls.recoverMediaError(); return; }
          startJpeg("hls.js " + d.type + " " + d.details);
        });
        hls.loadSource(want.url);
        hls.attachMedia(video);
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        path = "native";
        video.src = want.url;
      } else {
        startJpeg("no MSE or native HLS");
        return;
      }
      ack();
      tryPlay();
      watchStall();
    }, function (err) {
      if (cur === want) startJpeg("hls.js " + (err && err.message || "failed"));
    });
  }

  function startJpeg(reason) {
    stopVideo();
    img.style.display = "block";
    lastSeq = 0;
    setState("loading", "jpeg", reason);
  }

  /** `mirror` field of a `screen` message (undefined = no mirror). */
  function update(m, sender) {
    send = sender || send;
    var next = m && typeof m.url === "string" && typeof m.id === "string"
      ? { id: m.id, url: m.url, mode: m.mode === "jpeg" ? "jpeg" : "hls", ready: m.ready !== false } : null;
    if (!next) { if (cur) teardown(); return status(); }
    if (cur && cur.id === next.id && cur.url === next.url && cur.mode === next.mode && cur.ready === next.ready) { ack(); return status(); }
    if (cur) { stopVideo(); img.style.display = "none"; }
    cur = next; frames = 0; state = "off"; path = "none"; playErr = "";
    // Cover the screen at once (black) even before the picture is loadable, so a Nest Hub never
    // drops to the stock player (which hides this page) between "mirror on" and the first frame.
    show(true);
    if (!cur.ready) { setState("loading", "none", "starting"); return status(); }
    if (cur.mode === "jpeg") startJpeg("mac asked for jpeg"); else startVideo();
    return status();
  }

  /** `mirrorFrame` {id, seq, jpeg}: JPEG fallback picture. */
  function frame(msg) {
    if (!cur || path !== "jpeg" || !msg || msg.id !== cur.id) return;
    var seq = Number(msg.seq) || 0;
    if (seq <= lastSeq && seq > 1) return;
    if (typeof msg.jpeg !== "string" || msg.jpeg.indexOf("data:image/jpeg;base64,") !== 0) return;
    lastSeq = seq;
    img.src = msg.jpeg;
    frames++;
    if (state !== "playing") setState("playing", "jpeg");
  }

  function status() { return { mirror: cur ? cur.id : null, mirrorState: state, mirrorPath: path }; }
  function active() { return !!cur; }

  build();
  window.PartySyncMirror = { update: update, frame: frame, active: active, status: status, version: VERSION };
})();
