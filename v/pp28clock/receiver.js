/* PartySync UTC / world-clock catch-up decision.
 * Keep in lockstep with mac-side/CombinedCatchUp.swift.
 *
 * Target unix = UTC now − house lead − this room's constant delay.
 * Hold when |error| < 0.25s. Ordinary drift is closed by playbackRate
 * (Shaka liveSync style), not by seeking. A hard seek is only used for
 * a large error, when the player is actually playing, the target sits
 * inside the live seekable window, and (when known) inside the buffer.
 */
(function (root) {
  var HOLD_SEC = 0.25;
  var RATE_BAND_SEC = 2.0;
  var MAX_RATE = 1.08;
  var MIN_RATE = 0.95;
  var MIN_NUDGE = 0.02;
  var RATE_GAIN = 0.06;
  var MIN_SEEK_MOVE_SEC = 0.10;

  function targetUnix(utcNow, houseLeadSec, deviceDelaySec) {
    return utcNow - Math.max(0, houseLeadSec) - Math.max(0, deviceDelaySec);
  }

  function errorSec(frameUnix, utcNow, houseLeadSec, deviceDelaySec) {
    return frameUnix - targetUnix(utcNow, houseLeadSec, deviceDelaySec);
  }

  function seekMediaTime(playheadSec, errorSec_) {
    return Math.max(0, playheadSec - errorSec_);
  }

  function catchUpRate(err) {
    var delta = -err * RATE_GAIN;
    if (delta > MAX_RATE - 1) delta = MAX_RATE - 1;
    if (delta < MIN_RATE - 1) delta = MIN_RATE - 1;
    if (err <= -HOLD_SEC && delta < MIN_NUDGE) delta = MIN_NUDGE;
    if (err >= HOLD_SEC && delta > -MIN_NUDGE) delta = -MIN_NUDGE;
    return 1 + delta;
  }

  function where(t, range) {
    if (!range || !isFinite(range.start) || !isFinite(range.end) || !(range.end > range.start)) {
      return "unknown";
    }
    if (t >= range.start && t <= range.end) return "inside";
    if (t > range.end) return "past-live";
    return "before-start";
  }

  function inBuffered(t, ranges) {
    if (!ranges || !ranges.length) return "unknown";
    for (var i = 0; i < ranges.length; i++) {
      if (t >= ranges[i].start && t < ranges[i].end) return "inside";
    }
    return "outside";
  }

  function decide(opts) {
    var head = opts.playheadSec;
    var fu = opts.frameUnix;
    var hu = opts.utcNow;
    var lead = opts.houseLeadSec;
    var delay = opts.deviceDelaySec;
    var ranges = opts.buffered;
    var seekable = opts.seekable;
    var cooldownActive = !!opts.cooldownActive;
    var playerState = String(opts.playerState || "playing").toLowerCase();
    var lastSeekMoved = opts.lastSeekMoved;

    if (!(head >= 1)) return { action: "starting", error: 0, rate: 1 };
    if (fu == null || !isFinite(fu)) return { action: "no-pdt", error: 0, rate: 1 };
    if (hu == null || !isFinite(hu)) return { action: "no-clock", error: 0, rate: 1 };
    if (!(lead > 0)) return { action: "no-lead", error: 0, rate: 1 };
    var err = errorSec(fu, hu, lead, delay);
    if (!isFinite(err)) return { action: "no-clock", error: 0, rate: 1 };

    if (Math.abs(err) < HOLD_SEC) return { action: "hold", error: err, rate: 1 };

    if (playerState === "buffering") {
      return { action: "buffering", error: err, rate: 1 };
    }

    if (cooldownActive) {
      return { action: "cooldown", error: err, rate: catchUpRate(err) };
    }

    if (lastSeekMoved === false) {
      return { action: "rate", error: err, rate: catchUpRate(err), why: "seek-noop" };
    }

    if (Math.abs(err) <= RATE_BAND_SEC) {
      return { action: "rate", error: err, rate: catchUpRate(err) };
    }

    var t = seekMediaTime(head, err);
    var sk = where(t, seekable);
    var bf = inBuffered(t, ranges);

    if (sk === "past-live") {
      var edge = seekable.end - 0.05;
      if (err < 0 && edge - head >= MIN_SEEK_MOVE_SEC) {
        return { action: "clamped-live", error: err, seek: Math.max(seekable.start, edge), rate: 1 };
      }
      return { action: "rate", error: err, rate: catchUpRate(err), why: "past-live" };
    }
    if (sk === "before-start") {
      var st = seekable.start + 0.05;
      if (Math.abs(st - head) >= MIN_SEEK_MOVE_SEC) {
        return { action: "clamped-buffer", error: err, seek: st, rate: 1 };
      }
      return { action: "rate", error: err, rate: catchUpRate(err), why: "before-start" };
    }
    if (bf === "outside") {
      return { action: "rate", error: err, rate: catchUpRate(err), why: "unbuffered" };
    }
    if (sk === "inside" && (bf === "inside" || bf === "unknown")) {
      return { action: "seek", error: err, seek: t, rate: 1 };
    }
    return { action: "rate", error: err, rate: catchUpRate(err), why: "unknown-window" };
  }

  root.CombinedCatchUp = {
    HOLD_SEC: HOLD_SEC,
    RATE_BAND_SEC: RATE_BAND_SEC,
    MAX_RATE: MAX_RATE,
    MIN_RATE: MIN_RATE,
    targetUnix: targetUnix,
    errorSec: errorSec,
    seekMediaTime: seekMediaTime,
    catchUpRate: catchUpRate,
    decide: decide
  };
})(typeof window !== "undefined" ? window : globalThis);

/* PartySync CAF Web Receiver. Clock math matches CastReceiverClock.swift and StreamSampleSync.swift.
 * Version pp9-2026-11-27b: each report names a specific WAV sample and the world-clock
 * instant it leaves the speaker (currentTime − outputLatency, stamped with the synced clock).
 * The Mac hold loop corrects; clock messages with adjust=false do not also seek the player.
 * pp10: the screenAck names this file's version (it used to carry screens.js's) and carries
 * screens.js's diag; a second ack follows 2.5 s later, after the framework's overlay has settled.
 * pp11 (PP-18): the `screen` message may carry `mirror`, drawn by mirror.js in its own muted
 * <video> (#ps-mirror-video) over the live WAV session; `mirrorFrame` feeds its JPEG fallback.
 * The sync loop must only ever touch the CAF media element, never the mirror's video.
 * pp12 (PP-20): touch.js — Spotify "Up next" BrowseContent on touch screens, carousel taps go to the Mac
 * (LOAD with entity partysync:queue:… is dropped), a tap wakes the framework controls over the visuals.
 * pp13: the framework's touch controls and carousel are gone (they paused/replaced the party stream on the
 * Basement Hub, Nov 29). touch.js draws "Up next" itself. While the party WAV plays, PAUSE / SEEK / media STOP /
 * queue skips are refused here (the Mac never sends them for WAV; only LOAD, PLAY, GET_STATUS), and a
 * PAUSED player is resumed at once and reported to the Mac as a `guard` message.
 * pp28caf / pp28caf2: when config.combinedHlsMedia is set, the CAF player is
 * the heard combined music+video stream. Per-device trims (acousticOffsetMs)
 * plus house lead schedule that player from PROGRAM-DATE-TIME; the WAV clock
 * loop must not seek it. A fatal media error reports combinedFallback once so
 * the Mac can return this screen to WAV + muted overlay. With the flag off,
 * behavior matches pp15i.
 * pp28caf2: Shaka's default HLS seek range is 0-width, so a house-clock seek
 * was rejected and the Theator snapped back to the live edge every ~4 s
 * (currentTime 6.069 → 2.282 → 7.933). Open a 15 s availability window, seek
 * through playerManager, and report errorMs / pictureErrorMs / fps / drops.
 * pp28caf5: combined LOAD fully replaces leftover media and the overlay
 * player. Teardown the overlay even before the CAF element exists, and
 * ignore later screen/mirror messages while combined HLS is on.
 * pp28caf7: Shaka liveSync is forced off so only house-clock PDT catch-up
 * moves the playhead; combinedSync reports the observed playbackRate.
 * pp28caf8: sit-behind is house lead + this room's delay (not a fixed 2 s,
 * which sat ahead of the 3.5 s house clock and left only ~1 s of buffer).
 * A clock message can provisionally arm PartySyncHouseClock from t0/t1 so
 * catch-up is not stuck at no-clock until the Mac echoes ntpOffset.
 * pp28caf6: CAF/Shaka does not expose getStartDate() on the official
 * media element, so catch-up was stuck at errorMs=+0.0 / no-pdt. Use
 * Shaka getPlayheadTimeAsDate / getPresentationStartTimeAsDate, and the
 * Mac clock field pdtOriginUnix (PROGRAM-DATE-TIME − mediaStart) as a
 * fallback, then seek the combined stream to the house clock.
 * pp28caf9: catch-up is locked to the Online / UTC clock (device time minus
 * a min-RTT NTP offset). The target frame is UTC now minus house lead minus
 * this room's constant delay. CAF's media element often has empty TimeRanges
 * while Shaka is playing, so catch-up used to report unbuffered and never
 * seek. Seek anyway in that case, and clamp to the buffered window when the
 * target is past the live edge or before the first range.
 * pp28clock: world-clock lock. Ordinary drift is closed by playbackRate
 * (0.95–1.08), not by seeking — the same idea as Shaka liveSync, aimed at
 * UTC now − lead − delay instead of the live edge. A hard seek is only
 * used when |error| > 2 s, the player is PLAYING, and the target is inside
 * the live seekable window. Seeks go through Shaka and the media element,
 * not only playerManager.seek (which often did not move the playhead).
 * Seeking while BUFFERING is refused. A seek that does not move the
 * playhead is not repeated. safeSeekOffset is 0 (Chromecast default is 5 s).
 * availabilityWindowOverride is 30 s. Clock UI on the Mac should treat
 * combinedSync action=hold (|error| < 250 ms) as locked. */

(function () {
  const NAMESPACE = "urn:x-cast:com.partysync.sync";
  const VERSION = "pp28clock-2026-12-02";
  const DEADBAND = 0.025;
  const SEEK_THRESHOLD = 0.150;
  const MIN_RATE = 0.97;
  const MAX_RATE = 1.03;
  const RATE_PER_SEC = 0.03 / 0.150;
  const PLAYOUT_MS = 400;

  const context = cast.framework.CastReceiverContext.getInstance();
  const playerManager = context.getPlayerManager();

  const playbackConfig = Object.assign(new cast.framework.PlaybackConfig(), {
    autoPauseDuration: 0.3,
    autoResumeDuration: 0.5,
    autoResumeNumberOfSegments: 1,
  });

  let acousticOffsetSec = 0;
  let combinedHlsMedia = false;
  let houseLeadSecCfg = 0;
  let pdtOriginUnix = null;
  let lastCombinedSeekAt = 0;
  let lastObservedPlaybackRate = 1;
  let combinedFallbackSent = false;
  const COMBINED_SEEK_BAND = 0.25;
  const COMBINED_SEEK_COOLDOWN_MS = 4000;
  let deviceName = "";
  let ntpOffset = null;
  let ntpBestRtt = null;
  let ntpRtt = null;
  let lastSeq = 0;
  let lastMediaAtT0 = 0;
  let lastT0 = 0;
  let lastSenderId;
  let streamId = null;
  let audioCtx;

  function nowUnix() {
    return Date.now() / 1000;
  }

  // Shared house clock for overlay picture (mirror.js / urlvideo.js).
  // unixNow is Mac/house NTP time: device unix minus the measured offset.
  window.PartySyncHouseClock = {
    ready: function () { return ntpOffset != null; },
    unixNow: function () { return nowUnix() - (ntpOffset || 0); }
  };

  function videoEl() {
    // Official CAF media element. querySelector does not pierce the
    // framework's shadow tree, so catch-up never saw the player and
    // never reported lock numbers.
    try {
      if (playerManager && typeof playerManager.getMediaElement === "function") {
        var el = playerManager.getMediaElement();
        if (el) return el;
      }
    } catch (e) {}
    return document.querySelector("video:not(#ps-mirror-video):not(#ps-url-video)");
  }

  function playheadSec() {
    const v = videoEl();
    if (v && isFinite(v.currentTime)) return v.currentTime;
    try {
      const t = playerManager.getCurrentTimeSec();
      if (typeof t === "number" && isFinite(t)) return t;
    } catch (e) {}
    return 0;
  }

  function setRate(rate) {
    const r = Math.max(MIN_RATE, Math.min(MAX_RATE, rate));
    const v = videoEl();
    if (v) v.playbackRate = r;
    return r;
  }

  function seekTo(t) {
    const v = videoEl();
    if (v) v.currentTime = Math.max(0, t);
  }

  function clamp(x, a, b) {
    return Math.min(b, Math.max(a, x));
  }

  function ntpOffsetSec(t0, t1, t2, t3) {
    return ((t1 - t0) + (t2 - t3)) / 2;
  }

  function targetMediaSec(mediaTimeAtT0, t0Mac, nowMac, acoustic) {
    const elapsed = Math.max(0, nowMac - t0Mac);
    return mediaTimeAtT0 + elapsed - Math.max(0, acoustic);
  }

  function correction(playhead, target) {
    const err = playhead - target;
    if (!isFinite(err)) return { action: "hold", rate: 1, error: 0 };
    if (Math.abs(err) < DEADBAND) return { action: "hold", rate: 1, error: err };
    if (Math.abs(err) >= SEEK_THRESHOLD) {
      return { action: "seek", rate: 1, seek: Math.max(0, target), error: err };
    }
    const delta = clamp(err * RATE_PER_SEC, -0.03, 0.03);
    return { action: "rate", rate: clamp(1 - delta, MIN_RATE, MAX_RATE), error: err };
  }

  function recordStream(msg) {
    if (msg.streamId != null && isFinite(Number(msg.streamId))) {
      streamId = Number(msg.streamId);
    }
  }

  function sendPong(senderId, t0, t1, t2, extra) {
    const body = Object.assign({
      type: "pong",
      seq: lastSeq,
      t0: t0,
      t1: t1,
      t2: t2,
      playhead: playheadSec(),
      deviceName: deviceName,
    }, extra || {});
    context.sendCustomMessage(NAMESPACE, senderId, body);
  }

  function noteClock(msg, senderId) {
    const t1 = nowUnix();
    const t0 = Number(msg.t0);
    if (!isFinite(t0)) return;
    lastSeq = Number(msg.seq) || 0;
    recordStream(msg);
    // Prefer a min-RTT filtered echo from the Mac (OnlineClock / ReceiverNtpFilter).
    // A fat sample must not overwrite a tighter one. Provisional t1-t0 only
    // arms the clock until the first good echo.
    if (typeof msg.ntpOffset === "number" && isFinite(msg.ntpOffset)) {
      var echoRtt = (typeof msg.ntpRtt === "number" && isFinite(msg.ntpRtt)) ? msg.ntpRtt : null;
      if (ntpBestRtt == null || (echoRtt != null && echoRtt < ntpBestRtt)) {
        ntpOffset = msg.ntpOffset;
        if (echoRtt != null) ntpBestRtt = echoRtt;
      } else if (ntpOffset == null) {
        ntpOffset = msg.ntpOffset;
      }
    } else if (ntpOffset == null && isFinite(t0)) {
      ntpOffset = t1 - t0;
    }
    const t2 = nowUnix();
    // Leave a true zero / wall-clock default out of it — only a measured
    // or provisional t0/t1 offset marks the house clock ready.
    sendPong(senderId, t0, t1, t2, { ntpReady: ntpOffset != null, combinedHls: combinedHlsMedia });
    const mediaTime = Number(msg.mediaTime);
    // Store before the combined early return — adjust=false skips WAV seek
    // but the origin is what catchUpCombined uses for real errorMs.
    if (typeof msg.pdtOriginUnix === "number" && isFinite(msg.pdtOriginUnix) && msg.pdtOriginUnix > 1e9) {
      pdtOriginUnix = msg.pdtOriginUnix;
    }
    // Combined HLS is scheduled from PROGRAM-DATE-TIME + this room's trim.
    // A WAV mediaTime would yank the CAF playhead off the house clock.
    if (combinedHlsMedia || msg.adjust === false || !isFinite(mediaTime)) return;
    lastMediaAtT0 = mediaTime;
    lastT0 = t0;
    const nowMac = t1 - (ntpOffset || 0);
    const target = targetMediaSec(mediaTime, t0, nowMac, acousticOffsetSec);
    const head = playheadSec();
    const corr = correction(head, target);
    let rate = 1;
    if (corr.action === "seek") {
      seekTo(corr.seek);
      rate = setRate(1);
    } else if (corr.action === "rate") {
      rate = setRate(corr.rate);
    } else {
      rate = setRate(1);
    }
    sendPong(senderId, t0, t1, t2, { errorMs: corr.error * 1000, rate: rate });
  }

  function onMessage(event) {
    if (event && event.senderId) lastSenderId = event.senderId;
    const msg = event.data || {};
    const type = msg.type;
    if (type === "config") {
      if (typeof msg.acousticOffsetMs === "number") {
        acousticOffsetSec = Math.max(0, msg.acousticOffsetMs) / 1000;
      }
      if (typeof msg.houseLeadMs === "number" && isFinite(msg.houseLeadMs)) {
        houseLeadSecCfg = Math.max(0, msg.houseLeadMs) / 1000;
      }
      if (typeof msg.combinedHlsMedia === "boolean") {
        combinedHlsMedia = msg.combinedHlsMedia;
        if (combinedHlsMedia) combinedFallbackSent = false;
        window.PartySyncCombinedConfigured = true;
      }
      if (typeof msg.deviceName === "string") deviceName = msg.deviceName;
      recordStream(msg);
      applyCombinedPlayer();
      var hello = {
        type: "hello",
        deviceName: deviceName,
        acousticOffsetMs: acousticOffsetSec * 1000,
        houseLeadMs: houseLeadSecCfg * 1000,
        combinedHlsMedia: combinedHlsMedia,
        version: VERSION,
      };
      if (window.PartySyncUrlVideo) {
        try { hello.videoCaps = window.PartySyncUrlVideo.caps(); } catch (e) {}
      }
      context.sendCustomMessage(NAMESPACE, event.senderId, hello);
      return;
    }
    if (type === "clock") {
      noteClock(msg, event.senderId);
    }
    if (type === "mirrorFrame") {
      if (combinedHlsMedia) { teardownCombinedOverlays(); return; }
      if (window.PartySyncMirror) window.PartySyncMirror.frame(msg);
      return;
    }
    if (type === "screen" && window.PartySyncScreens) {
      var sender = event.senderId;
      if (combinedHlsMedia) {
        teardownCombinedOverlays();
      } else if (window.PartySyncMirror) {
        try {
          var mirrorMsg = msg.mirror
            ? Object.assign({}, msg.mirror, {
                audioDelayMs: msg.audioDelayMs || 0,
                houseLeadMs: msg.houseLeadMs || 0
              })
            : msg.mirror;
          window.PartySyncMirror.update(mirrorMsg, function (body) { context.sendCustomMessage(NAMESPACE, sender, body); });
        } catch (e) {}
      }
      if (combinedHlsMedia) {
        /* overlay already torn down */
      } else if (window.PartySyncUrlVideo) {
        try {
          var urlMsg = msg.urlVideo
            ? Object.assign({}, msg.urlVideo, {
                audioDelayMs: msg.audioDelayMs || 0,
                houseLeadMs: msg.houseLeadMs || 0
              })
            : msg.urlVideo;
          window.PartySyncUrlVideo.update(urlMsg, function (body) { context.sendCustomMessage(NAMESPACE, sender, body); });
        } catch (e) {}
      }
      var shown = window.PartySyncScreens.update(msg);
      if (window.PartySyncUrlVideo) {
        try { Object.assign(shown, window.PartySyncUrlVideo.status()); } catch (e) {}
      }
      if (window.PartySyncTouch) {
        // Spotify "Up next" (touch screens only; pp13 draws it in our own panel; absent queue hides it).
        try {
          window.PartySyncTouch.setSender(function (body) { context.sendCustomMessage(NAMESPACE, sender, body); });
          shown.touchUi = window.PartySyncTouch.update(msg.queue);
        } catch (e) { shown.touchUi = { error: String(e) }; }
      }
      context.sendCustomMessage(NAMESPACE, sender, Object.assign({ type: "screenAck", version: VERSION }, shown));
      setTimeout(function () {
        try {
          var later = window.PartySyncScreens.update(msg);
          context.sendCustomMessage(NAMESPACE, sender, Object.assign({ type: "screenAck", version: VERSION, late: true }, later));
        } catch (e) {}
      }, 2500);
    }
  }

  function applyCombinedPlaybackConfig(config) {
    if (!config || !combinedHlsMedia) return config;
    // 0.3 s autoPause starved 1080p60 after a seek (Theator BUFFERING every
    // ~5 s). Combined audio is in this same stream, so a stall is a glitch.
    config.autoPauseDuration = 1.0;
    config.autoResumeDuration = 1.5;
    config.autoResumeNumberOfSegments = 2;
    // Sit-behind must be house lead + this room's delay — the same target
    // catch-up uses (HouseMusicDelay.hlsLiveSyncSec). A fixed 2 s sat ahead
    // of the 3.5 s house clock, left ~1 s of buffer (rebufferingGoal 1 s),
    // and is the same mismatch that made hls.js stutter on Theator 1080p60.
    var delay = (houseLeadSecCfg > 0 ? houseLeadSecCfg : 3.5) + (acousticOffsetSec > 0 ? acousticOffsetSec : 0);
    var shaka = config.shakaConfig || {};
    var manifest = shaka.manifest || {};
    manifest.defaultPresentationDelay = delay;
    // Shaka's default HLS seek range is 0-width: seeks to the house target
    // were rejected and the playhead snapped back to the live edge.
    manifest.availabilityWindowOverride = 30;
    shaka.manifest = manifest;
    // CAF docs: autoPauseDuration is not supported by Shaka Player. Buffer
    // goals have to be set on shakaConfig.streaming (Shaka Network and
    // Buffering tutorial: rebufferingGoal < bufferingGoal).
    var streaming = shaka.streaming || {};
    streaming.rebufferingGoal = Math.max(2.0, delay - 1.5);
    streaming.bufferingGoal = Math.max(4.0, delay + 1.0);
    if (streaming.bufferBehind == null) streaming.bufferBehind = 15;
    // One sync controller only: ours, on house-clock PDT. Shaka's liveSync
    // catch-up changes playbackRate toward the live edge and fights that
    // lock (PlayerConfiguration.streaming.liveSync; PR #5304). Default is
    // off; set it explicitly for both the current object shape and the
    // older boolean. Also keep low-latency / VOD rate trim off so a short
    // buffer cannot slip into slow motion.
    if (streaming.liveSync && typeof streaming.liveSync === "object") {
      streaming.liveSync.enabled = false;
    } else {
      streaming.liveSync = { enabled: false };
    }
    streaming.vodDynamicPlaybackRate = false;
    streaming.lowLatencyMode = false;
    // Chromecast Shaka default is 5 s, which would land a house-clock seek
    // five seconds early (PlayerConfiguration.streaming.safeSeekOffset).
    streaming.safeSeekOffset = 0;
    streaming.safeSeekEndOffset = 0;
    shaka.streaming = streaming;
    config.shakaConfig = shaka;
    return config;
  }

  playerManager.setMediaPlaybackInfoHandler((loadRequest, config) => {
    config.autoPauseDuration = 0.3;
    config.autoResumeDuration = 0.5;
    config.autoResumeNumberOfSegments = 1;
    applyCombinedPlaybackConfig(config);
    return config;
  });

  function teardownCombinedOverlays() {
    try { document.body.classList.remove("ps-mirror"); } catch (e) {}
    if (window.PartySyncMirror) {
      try { window.PartySyncMirror.update(null, function () {}); } catch (e) {}
    }
    if (window.PartySyncUrlVideo) {
      try { window.PartySyncUrlVideo.update(null, function () {}); } catch (e) {}
    }
    try {
      var ov = document.getElementById("ps-mirror-video");
      if (ov) { try { ov.pause(); } catch (e2) {} ov.removeAttribute("src"); try { ov.load(); } catch (e2) {} }
    } catch (e) {}
    try {
      var uv = document.getElementById("ps-url-video");
      if (uv) { try { uv.pause(); } catch (e2) {} uv.removeAttribute("src"); }
    } catch (e) {}
  }

  function applyCombinedPlayer() {
    if (combinedHlsMedia) {
      try {
        var v = videoEl();
        if (v) { v.muted = false; v.defaultMuted = false; v.removeAttribute("muted"); }
      } catch (e) {}
      teardownCombinedOverlays();
    }
  }

  function shakaPlayer() {
    try {
      if (playerManager && typeof playerManager.getShakaPlayer === "function") {
        var sh = playerManager.getShakaPlayer();
        if (sh) return sh;
      }
    } catch (e) {}
    try {
      var p = playerManager && playerManager.getPlayer && playerManager.getPlayer();
      if (p && (p.getPlayheadTimeAsDate || p.getPresentationStartTimeAsDate)) return p;
    } catch (e) {}
    return null;
  }

  function combinedFrameUnix(v) {
    try {
      var sh = shakaPlayer();
      if (sh) {
        if (typeof sh.getPlayheadTimeAsDate === "function") {
          var ph = sh.getPlayheadTimeAsDate();
          if (ph && !isNaN(ph.getTime()) && ph.getTime() > 0) return ph.getTime() / 1000;
        }
        if (typeof sh.getPresentationStartTimeAsDate === "function") {
          var st = sh.getPresentationStartTimeAsDate();
          if (st && !isNaN(st.getTime()) && st.getTime() > 0 && v && isFinite(v.currentTime)) {
            return st.getTime() / 1000 + v.currentTime;
          }
        }
      }
    } catch (e) {}
    try {
      if (v && typeof v.getStartDate === "function") {
        var d = v.getStartDate();
        if (d && !isNaN(d.getTime()) && d.getTime() > 0) return d.getTime() / 1000 + v.currentTime;
      }
    } catch (e) {}
    if (pdtOriginUnix != null && isFinite(pdtOriginUnix) && v && isFinite(v.currentTime)) {
      return pdtOriginUnix + v.currentTime;
    }
    return null;
  }

  var lastQualAt = 0;
  var lastDecoded = 0;
  var lastFps = 0;

  function combinedQuality() {
    var v = videoEl();
    var q = null;
    try { if (v && v.getVideoPlaybackQuality) q = v.getVideoPlaybackQuality(); } catch (e) {}
    var now = Date.now();
    var fps = lastFps;
    var dropped = q ? q.droppedVideoFrames : null;
    if (q && lastQualAt && now > lastQualAt) {
      lastFps = fps = (q.totalVideoFrames - lastDecoded) / ((now - lastQualAt) / 1000);
    }
    if (q) { lastDecoded = q.totalVideoFrames; lastQualAt = now; }
    return { fps: isFinite(fps) ? fps : null, dropped: dropped };
  }

  function reportCombinedSync(err, action, appliedRate) {
    var q = combinedQuality();
    var rate = appliedRate != null ? appliedRate : lastObservedPlaybackRate;
    try {
      var el = videoEl();
      if (el && isFinite(el.playbackRate) && el.playbackRate > 0 && (rate == null || rate === 1)) {
        rate = el.playbackRate;
      }
    } catch (e) {}
    if (!isFinite(rate) || rate <= 0) rate = 1;
    var body = {
      type: "combinedSync",
      errorMs: err * 1000,
      audioErrorMs: err * 1000,
      pictureErrorMs: err * 1000,
      action: action,
      rate: rate
    };
    if (q.fps != null && isFinite(q.fps)) body.fps = q.fps;
    if (q.dropped != null) body.droppedFrames = q.dropped;
    tellMac(body);
  }

  var lastCombinedSeekHead = null;
  var lastCombinedSeekMoved = undefined;

  function cafPlayerState() {
    try {
      var st = playerManager.getPlayerState && playerManager.getPlayerState();
      if (st) return String(st).toLowerCase();
    } catch (e) {}
    return "playing";
  }

  function combinedSeekableRange() {
    var start = null, end = null;
    function accept(s, e) {
      if (isFinite(s) && isFinite(e) && e > s) {
        if (start == null) { start = s; end = e; }
        else { start = Math.max(start, s); end = Math.min(end, e); }
      }
    }
    try {
      var live = playerManager.getLiveSeekableRange && playerManager.getLiveSeekableRange();
      if (live) accept(live.start, live.end);
    } catch (e) {}
    try {
      var sh = shakaPlayer();
      if (sh && typeof sh.seekRange === "function") {
        var sr = sh.seekRange();
        if (sr) accept(sr.start, sr.end);
      }
    } catch (e) {}
    try {
      var el = videoEl();
      if (el && el.seekable && el.seekable.length) {
        accept(el.seekable.start(0), el.seekable.end(el.seekable.length - 1));
      }
    } catch (e) {}
    if (start == null) return null;
    return { start: start, end: end };
  }

  function seekCombined(t) {
    t = Math.max(0, t);
    var range = combinedSeekableRange();
    if (range) t = Math.min(Math.max(t, range.start), Math.max(range.start, range.end - 0.05));
    var headBefore = playheadSec();
    lastCombinedSeekHead = headBefore;
    try {
      var sh = shakaPlayer();
      if (sh && typeof sh.seek === "function") sh.seek(t);
    } catch (e) {}
    try {
      var v = videoEl();
      if (v) v.currentTime = t;
    } catch (e) {}
    try {
      if (playerManager && typeof playerManager.seek === "function") playerManager.seek(t);
    } catch (e) {}
    return t;
  }

  function noteSeekMovement(headNow) {
    if (lastCombinedSeekHead == null) return;
    lastCombinedSeekMoved = Math.abs(headNow - lastCombinedSeekHead) >= 0.10;
  }

  function applyCatchUpRate(v, rate) {
    if (!v || typeof rate !== "number" || !isFinite(rate) || rate <= 0) return;
    try { v.playbackRate = rate; } catch (e) {}
  }

  function catchUpCombined() {
    if (!combinedHlsMedia) return;
    applyCombinedPlayer();
    var v = videoEl();
    var head = playheadSec();
    if (lastCombinedSeekHead != null) noteSeekMovement(head);
    if (head < 1) {
      reportCombinedSync(0, v ? "starting" : "no-element");
      return;
    }
    try {
      if (v && isFinite(v.playbackRate) && v.playbackRate > 0) {
        lastObservedPlaybackRate = v.playbackRate;
      }
    } catch (e) {}
    var fu = combinedFrameUnix(v);
    var c = window.PartySyncHouseClock;
    var hu = (c && c.ready && c.ready()) ? c.unixNow() : null;
    var lead = houseLeadSecCfg;
    var delay = acousticOffsetSec;
    var ranges = combinedBufferedRanges(v);
    var seekable = combinedSeekableRange();
    var logic = window.CombinedCatchUp;
    var decision;
    if (logic && typeof logic.decide === "function") {
      decision = logic.decide({
        playheadSec: head,
        frameUnix: fu,
        utcNow: hu,
        houseLeadSec: lead,
        deviceDelaySec: delay,
        buffered: ranges,
        seekable: seekable,
        cooldownActive: Date.now() - lastCombinedSeekAt < COMBINED_SEEK_COOLDOWN_MS,
        playerState: cafPlayerState(),
        lastSeekMoved: lastCombinedSeekMoved
      });
    } else {
      decision = combinedCatchUpDecision(fu, hu, lead, delay, head, ranges, Date.now() - lastCombinedSeekAt < COMBINED_SEEK_COOLDOWN_MS);
    }
    applyCatchUpRate(v, decision.rate != null ? decision.rate : 1);
    if (typeof decision.seek === "number" && isFinite(decision.seek) &&
        (decision.action === "seek" || decision.action === "clamped-live" || decision.action === "clamped-buffer")) {
      try { seekCombined(decision.seek); lastCombinedSeekAt = Date.now(); } catch (e) {}
    }
    reportCombinedSync(decision.error, decision.action, decision.rate);
  }

  function combinedBufferedRanges(v) {
    var ranges = [];
    function push(start, end) {
      if (isFinite(start) && isFinite(end) && end > start) ranges.push({ start: start, end: end });
    }
    try {
      if (v && v.buffered) {
        for (var i = 0; i < v.buffered.length; i++) push(v.buffered.start(i), v.buffered.end(i));
      }
    } catch (e) {}
    try {
      var sh = shakaPlayer();
      if (sh && typeof sh.getBufferedInfo === "function") {
        var info = sh.getBufferedInfo();
        var lists = [].concat((info && info.total) || [], (info && info.video) || [], (info && info.audio) || []);
        for (var j = 0; j < lists.length; j++) {
          if (lists[j]) push(lists[j].start, lists[j].end);
        }
      }
    } catch (e2) {}
    return ranges;
  }

  // Mirrors CombinedCatchUp.decide in PartySyncCore. Keep the constants
  // and actions in lockstep with CombinedCatchUp.swift.
  function combinedCatchUpDecision(fu, hu, lead, delay, head, ranges, cooldownActive) {
    if (!(head >= 1)) return { action: "starting", error: 0 };
    if (fu == null || !isFinite(fu)) return { action: "no-pdt", error: 0 };
    if (hu == null || !isFinite(hu)) return { action: "no-clock", error: 0 };
    if (!(lead > 0)) return { action: "no-lead", error: 0 };
    var err = fu - (hu - lead - delay);
    if (!isFinite(err)) return { action: "no-clock", error: 0 };
    if (Math.abs(err) < COMBINED_SEEK_BAND) return { action: "hold", error: err };
    if (cooldownActive) return { action: "cooldown", error: err };
    var t = Math.max(0, head - err);
    if (!ranges || !ranges.length) {
      return { action: "seek", error: err, seek: t, why: "unknown-buffer" };
    }
    for (var i = 0; i < ranges.length; i++) {
      if (t >= ranges[i].start && t < ranges[i].end) return { action: "seek", error: err, seek: t };
    }
    var start = ranges[0].start, end = ranges[0].end;
    for (var j = 1; j < ranges.length; j++) {
      if (ranges[j].start < start) start = ranges[j].start;
      if (ranges[j].end > end) end = ranges[j].end;
    }
    var margin = 0.05;
    if (t >= end) return { action: "clamped-live", error: err, seek: Math.max(start, end - margin) };
    var clamped = Math.min(Math.max(t, start), Math.max(start, end - margin));
    return { action: "clamped-buffer", error: err, seek: clamped };
  }

  function reportCombinedFallback(reason) {
    if (!combinedHlsMedia || combinedFallbackSent) return;
    combinedFallbackSent = true;
    tellMac({ type: "combinedFallback", reason: String(reason || "hls error") });
  }

  setInterval(function () { if (combinedHlsMedia) catchUpCombined(); }, 1000);

  try {
    playerManager.addEventListener(
      cast.framework.events.EventType.ERROR,
      function (ev) {
        if (!combinedHlsMedia) return;
        var d = ev && ev.detailedErrorCode != null ? ev.detailedErrorCode : "";
        var r = (ev && ev.error && (ev.error.message || ev.error.reason)) || d || "player error";
        reportCombinedFallback(r);
      }
    );
  } catch (e) {}

  // pp13: the party WAV must never be paused, sought, stopped or skipped by anything on the device (touch
  // controls, a stray sender, a voice command). The Mac's WAV path only sends LOAD / PLAY / GET_STATUS.
  // Video (VideoParty) still gets PAUSE/SEEK from the Mac, so this only applies while the WAV plays.
  function partyWavPlaying() {
    try {
      const mi = playerManager.getMediaInformation();
      return !!(mi && String(mi.contentType || "").toLowerCase() === "audio/wav");
    } catch (e) { return false; }
  }

  function tellMac(body) {
    const senders = (context.getSenders && context.getSenders()) || [];
    const id = lastSenderId || (senders[0] && (senders[0].id || senders[0].senderId));
    if (!id) return;
    try { context.sendCustomMessage(NAMESPACE, id, Object.assign({ version: VERSION }, body)); } catch (e) {}
  }

  function refusal() {
    try {
      const m = cast.framework.messages;
      const err = new m.ErrorData(m.ErrorType.INVALID_REQUEST);
      if (m.ErrorReason && m.ErrorReason.NOT_SUPPORTED) err.reason = m.ErrorReason.NOT_SUPPORTED;
      return err;
    } catch (e) { return null; }
  }

  // pp13c: only types CAF's PlayerManager accepts. QUEUE_NEXT / QUEUE_PREV / QUEUE_SHUFFLE are in the
  // MessageType enum but setMessageInterceptor throws "Unknown message type" for them, which aborted this
  // script before context.start() → CAST_INIT_TIMEOUT on every device (pp13b, Nov 29 14:49). A failed
  // guard must never stop the receiver from starting, so each one is isolated.
  const GUARDED = ["PAUSE", "SEEK", "STOP", "SKIP_AD", "QUEUE_UPDATE", "QUEUE_INSERT", "QUEUE_REMOVE", "QUEUE_REORDER", "SET_PLAYBACK_RATE"];
  GUARDED.forEach(function (name) {
    const type = cast.framework.messages.MessageType[name];
    if (!type) return;
    try {
      playerManager.setMessageInterceptor(type, function (req) {
        if (!partyWavPlaying()) return req;
        tellMac({ type: "guard", what: "refused " + name, sender: String((req && req.senderId) || "") });
        return refusal();
      });
    } catch (e) {}
  });

  // Belt and braces: if the player still ends up PAUSED on the party WAV (a path that skips the message
  // pipeline), resume it at once. Buffering is a different state and is left to the framework.
  let resumedAt = 0;
  setInterval(function () {
    try {
      if (!partyWavPlaying()) return;
      const st = playerManager.getPlayerState && playerManager.getPlayerState();
      if (st !== "PAUSED") return;
      const now = Date.now();
      if (now - resumedAt < 2000) return;
      resumedAt = now;
      playerManager.play();
      tellMac({ type: "guard", what: "resumed a pause the Mac did not ask for" });
    } catch (e) {}
  }, 250);

  context.addCustomMessageListener(NAMESPACE, onMessage);

  function audioCaps() {
    const caps = {
      hasOutputLatency: false,
      hasOutputTimestamp: false,
      outputLatency: null,
      contextTime: null,
      performanceTime: null,
    };
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) audioCtx = new AC();
      }
      if (audioCtx) {
        if (typeof audioCtx.outputLatency === "number" && isFinite(audioCtx.outputLatency) && audioCtx.outputLatency >= 0) {
          caps.hasOutputLatency = true;
          caps.outputLatency = audioCtx.outputLatency;
        }
        if (typeof audioCtx.getOutputTimestamp === "function") {
          caps.hasOutputTimestamp = true;
          const ts = audioCtx.getOutputTimestamp();
          if (ts) {
            if (isFinite(ts.contextTime)) caps.contextTime = ts.contextTime;
            if (isFinite(ts.performanceTime)) caps.performanceTime = ts.performanceTime;
          }
        }
      }
    } catch (e) {}
    return caps;
  }

  function playoutSnapshot() {
    const head = playheadSec();
    const caps = audioCaps();
    const latency = caps.hasOutputLatency ? caps.outputLatency : 0;
    const audibleStreamSec = Math.max(0, head - latency);
    const ntpReady = ntpOffset != null;
    const snap = {
      type: "playout",
      version: VERSION,
      streamId: streamId,
      playhead: head,
      outputLatency: caps.outputLatency,
      contextTime: caps.contextTime,
      performanceTime: caps.performanceTime,
      audibleStreamSec: audibleStreamSec,
      audibleUnix: ntpReady ? (nowUnix() - ntpOffset) : null,
      hasOutputLatency: caps.hasOutputLatency,
      hasOutputTimestamp: caps.hasOutputTimestamp,
      hasMediaCurrentTime: isFinite(head) && head > 0,
      ntpReady: ntpReady,
      deviceName: deviceName,
    };
    return snap;
  }

  setInterval(function () {
    const senders = (context.getSenders && context.getSenders()) || [];
    const id = lastSenderId || (senders[0] && (senders[0].id || senders[0].senderId));
    if (!id) return;
    try { context.sendCustomMessage(NAMESPACE, id, playoutSnapshot()); } catch (e) {}
  }, PLAYOUT_MS);

  const options = new cast.framework.CastReceiverOptions();
  options.playbackConfig = playbackConfig;
  options.customNamespaces = {};
  options.customNamespaces[NAMESPACE] = cast.framework.system.MessageType.JSON;
  options.maxInactivity = 3600;
  options.disableIdleTimeout = true;
  if (!window.PartySyncCastStarted) {
    window.PartySyncCastStarted = true;
    context.start(options);
  }

  // The loader already called context.start(). Boot+config often arrive
  // before this file is injected, so announce ourselves until config lands.
  function announceReady() {
    try {
      var senders = (context.getSenders && context.getSenders()) || [];
      if (!lastSenderId && senders[0]) lastSenderId = senders[0].id || senders[0].senderId;
    } catch (e) {}
    tellMac({ type: "receiverReady", version: VERSION });
  }
  announceReady();
  var readyIv = setInterval(function () {
    if (window.PartySyncCombinedConfigured) { clearInterval(readyIv); return; }
    announceReady();
  }, 1000);
})();

