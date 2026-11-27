/* PartySync CAF Web Receiver. Clock math matches CastReceiverClock.swift.
 * Version pp8-2026-11-27b: screen styles + party QR (screens.js). */
(function () {
  const NAMESPACE = "urn:x-cast:com.partysync.sync";
  const DEADBAND = 0.025;
  const SEEK_THRESHOLD = 0.150;
  const MIN_RATE = 0.97;
  const MAX_RATE = 1.03;
  const RATE_PER_SEC = 0.03 / 0.150;

  const context = cast.framework.CastReceiverContext.getInstance();
  const playerManager = context.getPlayerManager();

  const playbackConfig = Object.assign(new cast.framework.PlaybackConfig(), {
    autoPauseDuration: 0.3,
    autoResumeDuration: 0.5,
    autoResumeNumberOfSegments: 1,
  });

  let acousticOffsetSec = 0;
  let deviceName = "";
  let ntpOffset = 0;
  let ntpRtt = null;
  let lastSeq = 0;
  let lastMediaAtT0 = 0;
  let lastT0 = 0;

  function nowUnix() {
    return Date.now() / 1000;
  }

  function videoEl() {
    return document.querySelector("video");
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

  function applyClock(msg, senderId) {
    const t1 = nowUnix();
    const t0 = Number(msg.t0);
    const mediaTime = Number(msg.mediaTime);
    const seq = Number(msg.seq) || 0;
    if (!isFinite(t0) || !isFinite(mediaTime)) return;
    lastSeq = seq;
    lastMediaAtT0 = mediaTime;
    lastT0 = t0;
    const t2 = nowUnix();
    const nowMac = t1 - ntpOffset;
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
    context.sendCustomMessage(NAMESPACE, senderId, {
      type: "pong",
      seq: seq,
      t0: t0,
      t1: t1,
      t2: t2,
      playhead: playheadSec(),
      errorMs: corr.error * 1000,
      rate: rate,
      deviceName: deviceName,
    });
  }

  function onMessage(event) {
    const msg = event.data || {};
    const type = msg.type;
    if (type === "config") {
      if (typeof msg.acousticOffsetMs === "number") {
        acousticOffsetSec = Math.max(0, msg.acousticOffsetMs) / 1000;
      }
      if (typeof msg.deviceName === "string") deviceName = msg.deviceName;
      context.sendCustomMessage(NAMESPACE, event.senderId, {
        type: "hello",
        deviceName: deviceName,
        acousticOffsetMs: acousticOffsetSec * 1000,
      });
      return;
    }
    if (type === "clock") {
      applyClock(msg, event.senderId);
    }
    if (type === "screen" && window.PartySyncScreens) {
      var shown = window.PartySyncScreens.update(msg);
      context.sendCustomMessage(NAMESPACE, event.senderId, Object.assign({ type: "screenAck" }, shown));
    }
  }

  playerManager.setMediaPlaybackInfoHandler((loadRequest, config) => {
    config.autoPauseDuration = 0.3;
    config.autoResumeDuration = 0.5;
    config.autoResumeNumberOfSegments = 1;
    return config;
  });

  context.addCustomMessageListener(NAMESPACE, onMessage);

  const options = new cast.framework.CastReceiverOptions();
  options.playbackConfig = playbackConfig;
  options.customNamespaces = {};
  options.customNamespaces[NAMESPACE] = cast.framework.system.MessageType.JSON;
  options.maxInactivity = 3600;
  options.disableIdleTimeout = true;
  context.start(options);
})();
