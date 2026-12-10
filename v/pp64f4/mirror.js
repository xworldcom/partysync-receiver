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
  var VERSION = "pp64-2026-12-09";
  var HLS_SRC = "vendor/hls.light.min.js?v=1.7.4";
  var START_TIMEOUT_MS = 12000;
  var STALL_MS = 15000;
  var cur = null, state = "off", path = "none", send = null;
  var layer, video, img, hls = null, hlsPromise = null, startTimer = 0, stallTimer = 0;
  var lastSeq = 0, lastTime = -1, lastProgressAt = 0, recovered = false, frames = 0, playErr = "";
  var stallCount = 0, waitingCount = 0;
  var fragLoads = 0, fragMsSum = 0, fragMsMax = 0, fragBytes = 0;

  function css() {
    var s = document.createElement("style");
    s.textContent = [
      "#ps-mirror{position:fixed;inset:0;z-index:2147483002;display:none;background:#000;pointer-events:none;overflow:hidden}",
      "#ps-mirror.on{display:block}",
      "body.ps-mirror{background:#000}",
      "#ps-mirror video,#ps-mirror img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;display:none;background:#000}",
      "body.ps-mirror touch-controls{display:none !important}",
      "body.ps-mirror cast-media-player{display:none !important}"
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
    video.addEventListener("waiting", function () { if (cur && path !== "jpeg") waitingCount++; });
    video.addEventListener("stalled", function () { if (cur && path !== "jpeg") stallCount++; });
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
  /* pp64: only while a mirror is on this screen. pp15 ran this 60 Hz loop for
   * the whole receiver session even with no mirror (every combined/HLS
   * screen), a main-thread wake-up every v-sync on weak TV chips. */
  var rafCount = 0, rafLast = 0, rafGen = 0, rafOn = false;
  function rafLoop(gen) {
    return function tick() { if (!rafOn || gen !== rafGen) return; rafCount++; requestAnimationFrame(tick); };
  }
  function rafStart() { if (rafOn) return; rafOn = true; rafGen++; requestAnimationFrame(rafLoop(rafGen)); }
  function rafStop() { rafOn = false; rafGen++; }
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
      s += " stalls=" + stallCount + " waiting=" + waitingCount;
      if (fragLoads) s += " frag=" + fragLoads + " fetchMs=" + Math.round(fragMsSum / fragLoads) + "/" + Math.round(fragMsMax) + " KB=" + Math.round(fragBytes / 1024);
    } catch (e) { s = "err " + e; }
    return s;
  }

  function ack(reason) {
    if (!send || !cur) return;
    try {
      var payload = { type: "mirrorAck", version: VERSION, id: cur.id, state: state, path: path, reason: reason || "", frames: frames, stats: stats() };
      if (hls && hls.latency != null && isFinite(hls.latency)) payload.latency = hls.latency;
      payload.audioDelayMs = cur.audioDelayMs || 0;
      payload.houseLeadMs = cur.houseLeadMs || 0;
      if (lastPictureError != null && isFinite(lastPictureError)) payload.pictureErrorMs = Math.round(lastPictureError * 1000);
      payload.stalls = stallCount;
      payload.waiting = waitingCount;
      send(payload);
    } catch (e) {}
  }

  // Sit ~2 s behind live (1 s IDR-aligned segments). A stable 2–3 s lag
  // is better than a 0.4 s GOP that underruns on a slow Wi-Fi fetch.
  // Then add this device's saved audio delay so the picture waits as long
  // as its speakers do.
  var BASE_LIVE_SEC = 2.00;
  var SEEK_BAND_SEC = 0.25;
  var lastSeekAt = 0;
  var SEEK_COOLDOWN_MS = 4000;
  var lastPictureError = null;
  function audioDelaySec() { return (cur && cur.audioDelayMs ? cur.audioDelayMs : 0) / 1000; }
  function houseLeadSec() { return (cur && cur.houseLeadMs ? cur.houseLeadMs : 0) / 1000; }
  function houseUnix() {
    var c = window.PartySyncHouseClock;
    if (!c || !c.ready || !c.ready()) return null;
    var t = c.unixNow();
    return (typeof t === "number" && isFinite(t)) ? t : null;
  }
  function frameUnix() {
    if (hls && hls.playingDate instanceof Date && !isNaN(hls.playingDate.getTime())) {
      return hls.playingDate.getTime() / 1000;
    }
    try {
      if (video && typeof video.getStartDate === "function") {
        var d = video.getStartDate();
        if (d && !isNaN(d.getTime()) && d.getTime() > 0) return d.getTime() / 1000 + video.currentTime;
      }
    } catch (e) {}
    return null;
  }
  // Must match HouseMusicDelay.hlsLiveSyncSec / the PDT catch-up target.
  // Using only BASE_LIVE_SEC + delay (2.13s on Theator) sat below a 3.63s
  // house-clock target, so hls.js pulled toward live while catchUpLive sought
  // back — about one video "waiting" a second and ~33 present fps on 1080p60.
  function liveTargetSec() {
    var delay = audioDelaySec();
    var lead = houseLeadSec();
    if (lead > 0) return lead + delay;
    return BASE_LIVE_SEC + delay;
  }
  function applyLiveTarget() {
    // Keep a generous live buffer so hls.js does not evict; lip-sync is
    // scheduled from PROGRAM-DATE-TIME vs the house clock, not hls.latency.
    if (!hls || !hls.config) return;
    var target = liveTargetSec();
    hls.config.liveSyncDuration = target;
    hls.config.liveMaxLatencyDuration = target + 1.50;
  }
  function catchUpLive() {
    if (!hls || path !== "hls.js" || state !== "playing") return;
    if (video.currentTime < 1) return;
    applyLiveTarget();
    var fu = frameUnix();
    var hu = houseUnix();
    var lead = houseLeadSec();
    var delay = audioDelaySec();
    // No PDT or house clock yet: do not seek from hls.latency.
    // Always play at 1×. A 3% rate nudge on the Google TV Streamer (Theator)
    // dropped ~17 frames/s and left the picture ~0.4 s behind JMGO/Basement
    // on the same 960 stream (waiting climbed, stalls every few seconds).
    video.playbackRate = 1;
    if (fu == null || hu == null || lead <= 0) return;
    var err = fu - (hu - lead - delay); // positive = picture ahead of scheduled audio
    lastPictureError = err;
    if (Math.abs(err) < SEEK_BAND_SEC) return;
    var now = Date.now();
    if (now - lastSeekAt < SEEK_COOLDOWN_MS) return;
    var t = Math.max(0, video.currentTime - err);
    var buffered = false;
    try {
      for (var i = 0; i < video.buffered.length; i++) {
        if (t >= video.buffered.start(i) && t < video.buffered.end(i)) { buffered = true; break; }
      }
    } catch (e) { buffered = false; }
    // Seek only once the target is already in the buffer. Seeking ahead of
    // the buffer (or before play has started) left the element paused at t=0.
    if (!buffered) return;
    try { video.currentTime = t; lastSeekAt = now; } catch (e) {}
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
    rafStop();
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
    stallCount = 0; waitingCount = 0; lastSeekAt = 0;
    setState("loading", "hls.js");
    startTimer = setTimeout(function () {
      if (cur === want && state !== "playing") startJpeg("no picture in " + START_TIMEOUT_MS / 1000 + " s");
    }, START_TIMEOUT_MS);
    loadHls().then(function (Hls) {
      if (cur !== want || path === "jpeg") return;
      try {
        if (Hls.isSupported()) {
          path = "hls.js";
          hls = new Hls({
            enableWorker: true, lowLatencyMode: false,
            liveSyncDuration: liveTargetSec(),
            liveMaxLatencyDuration: liveTargetSec() + 1.50,
            maxBufferLength: 8, backBufferLength: 4, capLevelToPlayerSize: false
          });
          hls.on(Hls.Events.ERROR, function (_e, d) {
            if (!d || cur !== want) return;
            var details = String(d.details || "");
            if (!d.fatal) {
              if (details.indexOf("buffer") >= 0 || details.indexOf("Stall") >= 0 || details.indexOf("stall") >= 0) stallCount++;
              return;
            }
            if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) { recovered = true; hls.recoverMediaError(); return; }
            startJpeg("hls.js " + d.type + " " + d.details);
          });
          hls.on(Hls.Events.MEDIA_ATTACHED, tryPlay);
          hls.on(Hls.Events.MANIFEST_PARSED, tryPlay);
          hls.on(Hls.Events.FRAG_LOADED, function (_e, d) {
            if (!d || !d.stats || !d.stats.loading) return;
            var ms = (d.stats.loading.end || 0) - (d.stats.loading.start || 0);
            if (!(ms > 0)) return;
            fragLoads++;
            fragMsSum += ms;
            if (ms > fragMsMax) fragMsMax = ms;
            fragBytes += d.stats.total || 0;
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
      } catch (e) {
        startJpeg("hls.js start " + ((e && e.message) || e));
      }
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
      ? { id: m.id, url: m.url, mode: m.mode === "jpeg" ? "jpeg" : "hls", ready: m.ready !== false,
          audioDelayMs: Math.max(0, Number(m.audioDelayMs) || 0),
          houseLeadMs: Math.max(0, Number(m.houseLeadMs) || 0) } : null;
    if (!next) { if (cur) teardown(); return status(); }
    if (cur && cur.id === next.id && cur.url === next.url && cur.mode === next.mode && cur.ready === next.ready) {
      cur.audioDelayMs = next.audioDelayMs;
      cur.houseLeadMs = next.houseLeadMs;
      applyLiveTarget();
      ack();
      return status();
    }
    if (cur) { stopVideo(); img.style.display = "none"; }
    cur = next; frames = 0; state = "off"; path = "none"; playErr = "";
    rafStart();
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
