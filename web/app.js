/* STINK.MIXER Phase 01.2 — STINKY.WAY remote for BananaSplit + Spotify. */
"use strict";

const MIN_DB = -60;
const MAX_DB = 12;
const SPAN = MAX_DB - MIN_DB;

// Default output mapping: V2 then B2. Adjust for your own routing.
const OUTPUTS = [
  { id: "V2", label: "V2 OUT" },
  { id: "B2", label: "B2 OUT" },
];

const $ = (id) => document.getElementById(id);
const template = $("strip-template");
const channelsEl = $("channels");
const outputsEl = $("outputs");
const outputGroup = $("output-group");
const mixerView = $("mixer-view");
const soundboardView = $("soundboard-view");
const tabMixer = $("tab-mixer");
const tabSoundboard = $("tab-soundboard");
const sbPadsEl = $("sb-pads");
const sbStatus = $("sb-status");
const sfxSide = $("sfx-side");
const sfxSlot = $("sfx-slot");
const sbStop = $("sb-stop");
const outInd = $("out-ind");
const padTemplate = $("pad-template");
const appEl = $("app");
const loginEl = $("login");
const statusEl = $("status");
const statusText = $("status-text");
const unity = $("unity");
const unityTop = $("unity-top");
const unitySmall = $("unity-small");
const loginError = $("login-error");

const appStrips = new Map();
const outStrips = new Map();
const sbPadUIs = [];
let layoutKey = "";
let outputSig = "";
let events = null;
let reconnectTimer = null;
let lastMsg = 0;
let lastResume = 0;
let steady = false;
let currentView = "mixer";
let lastMixerState = null;
let sfxStrip = null;
let sbPanelBySlot = new Map();
let sbRevision = "";
let sbPolling = false;
let sbPollTimer = null;
let sbFetching = false;
let sbOffline = false;
let sbStopBusy = false;
let sbStopTimer = null;
const sbHitTimers = new Map();

const holds = new Map();
const queues = new Map();

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dbToPos = (db) => clamp((db - MIN_DB) / SPAN, 0, 1);
const posToDb = (p) => Math.round((MIN_DB + clamp(p, 0, 1) * SPAN) * 10) / 10;
const fmtDb = (db) => (Math.abs(db) < 0.05 ? "0.0" : (db > 0 ? "+" : "") + db.toFixed(1));
const routeFor = (id) => (/^[1-8]$/.test(String(id)) ? `strips/${id}` : `buses/${id}`);

function setStatus(state, text) {
  statusEl.dataset.state = state;
  statusText.textContent = text;
  appEl.dataset.link = state;
  steady = state === "online";
  if (state === "offline") {
    const all = [...appStrips.values(), ...outStrips.values()];
    if (sfxStrip) all.push(sfxStrip);
    for (const u of all) {
      u.meterLit.style.height = "0%";
      u.meter.classList.remove("hot");
    }
  }
}

function hold(key, ms = 450) {
  holds.set(key, performance.now() + ms);
}

function held(key) {
  return (holds.get(key) || 0) > performance.now();
}

/* --------------------------------------------------------------- network */

async function api(path, options = {}) {
  const { quiet, ...init } = options;
  const r = await fetch(path, {
    ...init,
    credentials: "same-origin",
    cache: "no-store",
  });
  if (r.status === 401) {
    if (!quiet) showLogin("Pairing expired — enter the access key");
    throw new Error("unauthorised");
  }
  return r;
}

async function login(key) {
  const r = await fetch("/api/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-STINK-MIXER": "1" },
    body: JSON.stringify({ key: key.trim().toUpperCase() }),
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!r.ok) {
    let message = "Wrong key";
    try {
      const body = await r.json();
      if (body && body.error) message = body.error;
    } catch (e) { /* plain refusal */ }
    throw new Error(message);
  }
}

function dropLink() {
  if (events) {
    events.close();
    events = null;
  }
  clearTimeout(reconnectTimer);
}

function showLogin(message = "") {
  loginError.textContent = message;
  loginEl.hidden = false;
  appEl.hidden = true;
  stopSoundboard();
  dropLink();
}

function showApp() {
  loginEl.hidden = true;
  appEl.hidden = false;
  startSpotify();
  showView(currentView);
}

/* --------------------------------------------------------------- unity */

let unityHoldTimer = null;
let unityHolding = false;
let unityBusy = false;
let unityFlashTimer = null;

function unityIdle() {
  unityTop.textContent = "0 dB";
  unitySmall.textContent = "ALL";
}

function cancelUnityHold() {
  if (unityHoldTimer) {
    clearTimeout(unityHoldTimer);
    unityHoldTimer = null;
  }
  if (unityHolding) {
    unityHolding = false;
    unity.classList.remove("holding");
    if (!unityBusy) unityIdle();
  }
}

function startUnityHold() {
  if (unityHolding || unityBusy) return;
  clearTimeout(unityFlashTimer);
  unityFlashTimer = null;
  unityHolding = true;
  unity.classList.remove("done", "error");
  unity.classList.add("holding");
  unityTop.textContent = "HOLD";
  unitySmall.textContent = "0 dB";
  unityHoldTimer = setTimeout(() => {
    unityHoldTimer = null;
    unityHolding = false;
    resetUnity();
  }, 700);
}

async function resetUnity() {
  if (unityBusy) return;
  const strips = [...appStrips.keys()];
  if (!strips.length) {
    unity.classList.remove("holding");
    unity.classList.add("error");
    unityTop.textContent = "ERR";
    unitySmall.textContent = "ALL";
    clearTimeout(unityFlashTimer);
    unityFlashTimer = setTimeout(() => {
      unity.classList.remove("error");
      unityIdle();
    }, 1200);
    return;
  }

  unityBusy = true;
  const before = new Map(strips.map((id) => [id, appStrips.get(id).gain]));
  for (const id of strips) {
    const u = appStrips.get(id);
    u.gain = 0;
    hold(id + ":gain", 1600);
    draw(u);
  }

  let ok = false;
  try {
    const changes = strips.map((id) => ({
      cmd: "set",
      path: `/strips/${id}/gain_db`,
      value: 0,
    }));
    const r = await api("/api/v1/command", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-STINK-MIXER": "1",
      },
      body: JSON.stringify(changes),
    });
    if (!r.ok) throw new Error("refused");
    let answer = null;
    try {
      answer = await r.json();
    } catch (e) { /* older mixer, 200 is enough */ }
    if (answer && answer.ok === false) throw new Error("refused");
    ok = true;
    setStatus("online", "ONLINE");
  } catch (e) {
    for (const id of strips) {
      const u = appStrips.get(id);
      u.gain = before.get(id);
      hold(id + ":gain", 0);
      draw(u);
    }
    if (e.message !== "unauthorised") {
      setStatus("offline", "MIXER REFUSED");
      refresh();
    }
  } finally {
    unityBusy = false;
    unity.classList.remove("holding");
    unity.classList.add(ok ? "done" : "error");
    unityTop.textContent = ok ? "FLAT" : "ERR";
    unitySmall.textContent = ok ? "0 dB" : "ALL";
    clearTimeout(unityFlashTimer);
    unityFlashTimer = setTimeout(() => {
      unity.classList.remove("done", "error");
      unityIdle();
    }, 1200);
  }
}

unity.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  try { unity.setPointerCapture(e.pointerId); } catch (err) { /* older Safari */ }
  startUnityHold();
});
unity.addEventListener("pointerup", cancelUnityHold);
unity.addEventListener("pointercancel", cancelUnityHold);
unity.addEventListener("lostpointercapture", cancelUnityHold);
unity.addEventListener("keydown", (e) => {
  if (e.key !== " " && e.key !== "Enter") return;
  if (e.repeat) return;
  e.preventDefault();
  startUnityHold();
});
unity.addEventListener("keyup", (e) => {
  if (e.key !== " " && e.key !== "Enter") return;
  e.preventDefault();
  cancelUnityHold();
});
unity.addEventListener("blur", cancelUnityHold);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) cancelUnityHold();
});

/* --------------------------------------------------------------- commands */

function send(id, kind, value) {
  const key = id + ":" + kind;
  const q = queues.get(key) || { busy: false, want: null };
  queues.set(key, q);
  q.want = value;
  if (q.busy) return;

  const next = async () => {
    if (q.want === null) {
      q.busy = false;
      return;
    }
    const val = q.want;
    q.want = null;
    q.busy = true;
    const change = {
      cmd: "set",
      path: `/${routeFor(id)}/${kind === "gain" ? "gain_db" : "mute"}`,
      value: val,
    };
    try {
      const r = await api("/api/v1/command", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-STINK-MIXER": "1" },
        body: JSON.stringify(change),
      });
      if (!r.ok) {
        setStatus("offline", "MIXER REFUSED");
        q.busy = false;
        q.want = null;
        hold(id + ":" + kind, 0);
        return;
      }
      setStatus("online", "ONLINE");
    } catch (e) {
      q.busy = false;
      q.want = null;
      if (e.message !== "unauthorised") setStatus("offline", "OFFLINE");
      return;
    }
    next();
  };
  next();
}

/* --------------------------------------------------------------- drawing */

function draw(u) {
  const h = u.track.clientHeight;
  if (!h) return;
  const capH = u.cap.offsetHeight;
  const travel = Math.max(0, h - capH);
  const pos = dbToPos(u.gain);
  u.cap.style.top = (1 - pos) * travel + "px";
  u.zero.style.top = (1 - dbToPos(0)) * travel + capH / 2 - 0.5 + "px";
  u.fader.setAttribute("aria-valuenow", u.gain.toFixed(1));
  u.fader.setAttribute("aria-valuetext", fmtDb(u.gain) + " dB");
  u.db.textContent = fmtDb(u.gain);
}

function drawMeter(u, c) {
  let db = -60;
  if (Array.isArray(c.m) && c.m.length) {
    const left = Number(c.m[0]);
    const right = Number(c.m[1]);
    db = Math.max(Number.isFinite(left) ? left : -60, Number.isFinite(right) ? right : -60);
  }
  if (c.mute) db = -60;
  const pct = clamp((db + 60) / 60, 0, 1) * 100;
  u.meterLit.style.height = pct.toFixed(1) + "%";
  u.meter.classList.toggle("hot", db > -6);
}

function makeStrip(id, output = false, label = "") {
  const node = template.content.firstElementChild.cloneNode(true);
  if (output) node.classList.add("output");
  const u = {
    id,
    output,
    label,
    gain: 0,
    drag: null,
    lastTap: 0,
    node,
    name: node.querySelector(".name"),
    db: node.querySelector(".db"),
    mute: node.querySelector(".mute"),
    muteLabel: node.querySelector(".mute-label"),
    fader: node.querySelector(".fader"),
    track: node.querySelector(".track"),
    cap: node.querySelector(".cap"),
    zero: node.querySelector(".zero"),
    meter: node.querySelector(".meter"),
    meterLit: node.querySelector(".lit"),
  };
  u.name.textContent = output ? label : "CH " + id;
  u.mute.setAttribute("aria-label", (output ? label : "Channel " + id) + " mute");
  u.fader.setAttribute("aria-label", (output ? label : "Channel " + id) + " volume");

  const end = (e) => {
    const d = u.drag;
    if (!d || d.id !== e.pointerId) return;
    u.drag = null;
    u.fader.classList.remove("drag");
    hold(id + ":gain");
    if (!d.moved) {
      const now = performance.now();
      if (now - u.lastTap < 350) {
        u.gain = 0;
        draw(u);
        send(id, "gain", 0);
        u.lastTap = 0;
      } else {
        u.lastTap = now;
      }
    }
  };

  u.fader.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    u.fader.setPointerCapture(e.pointerId);
    u.drag = { id: e.pointerId, y: e.clientY, pos: dbToPos(u.gain), moved: false };
    u.fader.classList.add("drag");
  });
  u.fader.addEventListener("pointermove", (e) => {
    const d = u.drag;
    if (!d || d.id !== e.pointerId) return;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.abs(dy) < 4) return;
    d.moved = true;
    const travel = Math.max(40, u.track.clientHeight - u.cap.offsetHeight);
    let v = posToDb(d.pos - dy / travel);
    if (Math.abs(v) < 0.6) v = 0;
    v = clamp(v, MIN_DB, MAX_DB);
    if (v !== u.gain) {
      u.gain = v;
      hold(id + ":gain", 120);
      draw(u);
      send(id, "gain", v);
    }
  });
  u.fader.addEventListener("pointerup", end);
  u.fader.addEventListener("pointercancel", end);

  u.fader.addEventListener("keydown", (e) => {
    const step = { ArrowUp: 0.5, ArrowDown: -0.5, PageUp: 3, PageDown: -3 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    u.gain = clamp(Math.round((u.gain + step) * 10) / 10, MIN_DB, MAX_DB);
    hold(id + ":gain");
    draw(u);
    send(id, "gain", u.gain);
  });

  u.mute.addEventListener("click", () => {
    const on = u.mute.getAttribute("aria-pressed") !== "true";
    hold(id + ":mute", 1200);
    setMute(u, on);
    send(id, "mute", on);
  });

  new ResizeObserver(() => draw(u)).observe(u.track);
  return u;
}

function setMute(u, on) {
  u.mute.setAttribute("aria-pressed", String(on));
  u.node.classList.toggle("muted", on);
  u.muteLabel.textContent = on ? "MUTED" : "MUTE";
}

/* --------------------------------------------------------------- state */

function rebuildApp(state) {
  const L = state.layout || { strips: 6 };
  const expected = state.ch.filter((c) => c.strip && Number(c.id) <= L.strips).length;
  const key = JSON.stringify(L);
  if (key === layoutKey && appStrips.size === expected) return false;
  layoutKey = key;

  channelsEl.textContent = "";
  appStrips.clear();
  for (const c of state.ch) {
    if (!c.strip || Number(c.id) > L.strips) continue;
    const u = makeStrip(String(c.id), false);
    appStrips.set(String(c.id), u);
    channelsEl.append(u.node);
  }
  return true;
}

function busInUse(id, layout) {
  if (!layout || !id) return true;
  const n = Number(id.slice(1));
  return id[0] === "V" ? n <= layout.v : n <= layout.b;
}

function syncOutputs(state) {
  const byId = new Map(state.ch.map((c) => [String(c.id), c]));
  const present = OUTPUTS.filter(
    (spec) => byId.has(spec.id) && busInUse(spec.id, state.layout)
  );
  const sig = present.map((spec) => spec.id).join("|");
  if (sig !== outputSig) {
    outputSig = sig;
    outputsEl.textContent = "";
    outStrips.clear();
    for (const spec of present) {
      const u = makeStrip(spec.id, true, spec.label);
      outStrips.set(spec.id, u);
      outputsEl.append(u.node);
    }
    outputGroup.hidden = present.length === 0;
  }

  for (const spec of OUTPUTS) {
    const el = $("out-" + spec.id.toLowerCase());
    if (!el) continue;
    const c = byId.get(spec.id);
    el.hidden = !c;
    el.classList.toggle("off", !c || c.mute);
    if (c) el.title = c.name + (c.mute ? " · muted" : " · live");
  }
  return present;
}

function applyState(state) {
  if (!state || !Array.isArray(state.ch)) return;
  lastMixerState = state;
  rebuildApp(state);
  syncOutputs(state);

  const byId = new Map(state.ch.map((c) => [String(c.id), c]));
  for (const [id, u] of appStrips) {
    const c = byId.get(id);
    if (!c) continue;
    u.name.textContent = c.name || "CH " + id;
    u.name.title = c.name || "";
    if (!held(id + ":gain") && !u.drag) {
      u.gain = c.gain;
      draw(u);
    }
    if (!held(id + ":mute")) setMute(u, c.mute);
    drawMeter(u, c);
  }

  for (const [id, u] of outStrips) {
    const c = byId.get(id);
    if (!c) continue;
    u.name.textContent = c.name || u.label;
    u.name.title = c.name || "";
    if (!held(id + ":gain") && !u.drag) {
      u.gain = c.gain;
      draw(u);
    }
    if (!held(id + ":mute")) setMute(u, c.mute);
    drawMeter(u, c);
  }

  if (currentView === "soundboard") ensureSfx();
  if (sfxStrip) {
    const c = byId.get("6");
    if (c) updateSfx(c);
    else sfxSide.hidden = true;
  }
}

/* --------------------------------------------------------------- spotify */

const spEl = $("spotify");
const spArt = $("spotify-art");
const spArtFallback = $("spotify-art-fallback");
const spTitle = $("spotify-title");
const spArtist = $("spotify-artist");
const spProgressRow = $("spotify-progress-row");
const spProgress = $("spotify-progress");
const spElapsed = $("spotify-elapsed");
const spTotal = $("spotify-total");
const spPrev = $("spotify-prev");
const spPlay = $("spotify-play");
const spNext = $("spotify-next");

let sp = null;
let spFetching = false;
let spSending = false;
let spStarted = false;
let spArtKey = null;
let spArtBad = null;
let spBasePos = 0;
let spBaseAt = 0;
let spDuration = 0;
let spPlaying = false;
let spotifyTimer = null;
let spotifyTick = null;

function fmtTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  return m + ":" + String(s % 60).padStart(2, "0");
}

function spotifyOffline(message = "SPOTIFY OFFLINE") {
  sp = null;
  spEl.classList.add("offline");
  spTitle.textContent = message;
  spArtist.textContent = message === "SPOTIFY OFFLINE" ? "OPEN APP TO CONNECT" : "CHECK CONNECTION";
  spProgressRow.hidden = true;
  spArt.hidden = true;
  spArtFallback.hidden = false;
  spArtKey = null;
  spArtBad = null;
  spPrev.disabled = true;
  spPlay.disabled = true;
  spNext.disabled = true;
  spPlay.dataset.playing = "false";
  spPlay.setAttribute("aria-label", "Play");
}

function updateSpotifyProgress() {
  if (!sp || !sp.running || !spDuration) {
    spProgress.style.width = "0%";
    return;
  }
  const elapsed = clamp(
    spBasePos + (spPlaying ? (performance.now() - spBaseAt) / 1000 : 0),
    0,
    spDuration
  );
  spProgress.style.width = ((elapsed / spDuration) * 100).toFixed(1) + "%";
  spElapsed.textContent = fmtTime(elapsed);
}

function applySpotify(data) {
  sp = data;
  const running = Boolean(data && data.running);
  spEl.classList.toggle("offline", !running);

  spPrev.disabled = !running || !data.can_previous;
  spNext.disabled = !running || !data.can_next;
  spPlay.disabled = !running || !data.can_playpause;

  if (!running) {
    spotifyOffline("SPOTIFY OFFLINE");
    return;
  }

  spTitle.textContent = data.title || "NO TRACK";
  spArtist.textContent = data.artist || data.album || "SPOTIFY";
  spTitle.title = [data.title, data.artist].filter(Boolean).join(" — ");

  spBasePos = Number(data.position) || 0;
  spBaseAt = performance.now();
  spDuration = Number(data.length) || 0;
  spPlaying = Boolean(data.playing);
  spPlay.dataset.playing = String(spPlaying);
  spPlay.setAttribute("aria-label", spPlaying ? "Pause" : "Play");

  const key = data.art_key || null;
  if (!key) {
    spArtKey = null;
    spArt.hidden = true;
    spArtFallback.hidden = false;
  } else if (key !== spArtKey && key !== spArtBad) {
    spArtKey = key;
    spArtFallback.hidden = false;
    spArt.hidden = true;
    spArt.src = "/api/spotify/art?v=" + encodeURIComponent(key);
  }

  spProgressRow.hidden = !(spDuration > 0);
  spTotal.textContent = fmtTime(spDuration);
  updateSpotifyProgress();
}

async function fetchSpotify() {
  if (document.hidden || appEl.hidden || spFetching) return;
  spFetching = true;
  try {
    const r = await api("/api/spotify", { quiet: true });
    if (!r.ok) {
      spotifyOffline("SPOTIFY UNAVAILABLE");
      return;
    }
    applySpotify(await r.json());
  } catch (e) {
    if (e.message === "unauthorised") {
      showLogin("Pairing expired — enter the access key");
      return;
    }
    spotifyOffline("SPOTIFY UNAVAILABLE");
  } finally {
    spFetching = false;
  }
}

async function spotifyAction(action) {
  if (spSending || !sp || !sp.running) return;
  spSending = true;
  try {
    const r = await api("/api/spotify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-STINK-MIXER": "1" },
      body: JSON.stringify({ action }),
    });
    if (!r.ok) {
      spotifyOffline("SPOTIFY OFFLINE");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 450));
    await fetchSpotify();
  } catch (e) {
    if (e.message === "unauthorised") {
      showLogin("Pairing expired — enter the access key");
      return;
    }
    spotifyOffline("SPOTIFY UNAVAILABLE");
  } finally {
    spSending = false;
  }
}

function startSpotify() {
  if (spStarted) return;
  spStarted = true;
  fetchSpotify();
  spotifyTimer = setInterval(() => {
    if (!document.hidden && !appEl.hidden) fetchSpotify();
  }, 2500);
  spotifyTick = setInterval(() => {
    if (!document.hidden) updateSpotifyProgress();
  }, 500);
}

spArt.addEventListener("load", () => {
  if (!spArtKey) return;
  spArt.hidden = false;
  spArtFallback.hidden = true;
});

spArt.addEventListener("error", () => {
  spArtBad = spArtKey;
  spArt.hidden = true;
  spArtFallback.hidden = false;
});

spPrev.addEventListener("click", () => spotifyAction("previous"));
spPlay.addEventListener("click", () => spotifyAction("playpause"));
spNext.addEventListener("click", () => spotifyAction("next"));

/* --------------------------------------------------------------- soundboard */

function padSlotLabel(slot) {
  return String(slot).padStart(2, "0");
}

function buildPads() {
  if (sbPadUIs.length) return;
  for (let slot = 1; slot <= 12; slot++) {
    const node = padTemplate.content.firstElementChild.cloneNode(true);
    const u = {
      slot,
      node,
      img: node.querySelector(".sb-art img"),
      fallback: node.querySelector(".sb-fallback"),
      num: node.querySelector(".sb-num"),
      name: node.querySelector(".sb-name"),
      fill: node.querySelector(".sb-fill"),
      mark: node.querySelector(".sb-mark"),
      key: null,
      badKey: null,
      number: null,
    };
    u.num.textContent = padSlotLabel(slot);
    u.name.textContent = "EMPTY";
    u.fallback.textContent = padSlotLabel(slot);
    node.dataset.slot = String(slot);
    node.disabled = true;
    node.classList.add("empty");
    u.img.addEventListener("load", () => {
      if (u.key) node.classList.add("has-art");
    });
    u.img.addEventListener("error", () => {
      u.badKey = u.key;
      node.classList.remove("has-art");
    });
    node.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      triggerPad(slot);
    });
    node.addEventListener("click", (e) => {
      // Keyboard and assistive-technology activation only; pointer uses pointerdown.
      if (e.detail === 0) triggerPad(slot);
    });
    sbPadsEl.append(node);
    sbPadUIs.push(u);
  }
}

function setPadArt(u, key) {
  const k = key || null;
  if (!k) {
    if (u.key !== null) {
      u.key = null;
      u.badKey = null;
      u.img.removeAttribute("src");
    }
    u.node.classList.remove("has-art");
    return;
  }
  if (k === u.key) return;
  if (k === u.badKey) {
    u.node.classList.remove("has-art");
    return;
  }
  u.key = k;
  u.badKey = null;
  u.node.classList.remove("has-art");
  u.img.src = "/api/soundboard/art?v=" + encodeURIComponent(k);
}

function updatePad(u, p) {
  if (!p) {
    u.number = null;
    u.node.disabled = true;
    u.node.classList.add("empty");
    u.node.classList.remove("playing", "not-ready");
    u.num.textContent = padSlotLabel(u.slot);
    u.name.textContent = "EMPTY";
    u.fallback.textContent = padSlotLabel(u.slot);
    u.mark.textContent = "";
    u.fill.style.width = "0%";
    setPadArt(u, null);
    u.node.setAttribute("aria-label", "Empty sound pad " + u.slot);
    return;
  }

  u.number = p.number;
  u.node.disabled = sbOffline;
  u.node.classList.remove("empty");
  u.node.classList.toggle("not-ready", !p.ready);
  u.name.textContent = p.name || "PAD";
  u.num.textContent = padSlotLabel(u.slot);
  u.fallback.textContent = padSlotLabel(u.slot);
  setPadArt(u, p.art_key);

  const progress = p.progress;
  const playing = progress !== null && progress !== undefined && Number.isFinite(Number(progress));
  u.node.classList.toggle("playing", playing);
  u.mark.textContent = playing ? "▶" : "";
  u.fill.style.width = playing ? Math.max(0, Math.min(1, Number(progress))) * 100 + "%" : "0%";
  u.node.setAttribute(
    "aria-label",
    "Pad " + u.slot + ": " + (p.name || "sound") + (playing ? ", playing" : "")
  );
  u.node.title = p.name || "";
}

function applySoundboard(panel) {
  const pads = Array.isArray(panel.pads) ? panel.pads : [];
  sbRevision = panel.revision || "";
  sbPanelBySlot = new Map(pads.map((p) => [p.slot, p]));
  sbOffline = false;
  sbPadsEl.classList.remove("offline");
  sbStatus.dataset.state = "online";
  sbStatus.textContent = pads.length ? pads.length + " PADS" : "NO PADS";
  sbStop.disabled = false;
  for (const u of sbPadUIs) updatePad(u, sbPanelBySlot.get(u.slot));
}

function setSoundboardOffline(message) {
  sbOffline = true;
  sbPadsEl.classList.add("offline");
  sbStatus.dataset.state = "offline";
  sbStatus.textContent = message;
  sbStop.disabled = true;
  for (const u of sbPadUIs) u.node.disabled = true;
}

function scheduleSoundboard(ms) {
  clearTimeout(sbPollTimer);
  if (sbPolling) sbPollTimer = setTimeout(refreshSoundboard, ms);
}

async function refreshSoundboard() {
  if (!sbPolling) return;
  if (document.hidden || appEl.hidden) {
    scheduleSoundboard(1200);
    return;
  }
  if (sbFetching) {
    scheduleSoundboard(300);
    return;
  }
  sbFetching = true;
  let delay = 700;
  try {
    const r = await api("/api/soundboard", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-STINK-MIXER": "1",
      },
      body: JSON.stringify({ op: "panel" }),
    });
    if (!r.ok) {
      setSoundboardOffline(r.status === 503 ? "SOUNDBOARD OFFLINE" : "SOUNDBOARD ERROR");
      delay = 3000;
    } else {
      applySoundboard(await r.json());
    }
  } catch (e) {
    if (e.message === "unauthorised") {
      showLogin("Pairing expired — enter the access key");
      return;
    }
    setSoundboardOffline("SOUNDBOARD OFFLINE");
    delay = 3000;
  } finally {
    sbFetching = false;
    scheduleSoundboard(delay);
  }
}

function startSoundboard() {
  if (sbPolling) return;
  sbPolling = true;
  if (!sbPadUIs.length) buildPads();
  sbStatus.dataset.state = "linking";
  sbStatus.textContent = "CONNECTING";
  sbStop.disabled = true;
  refreshSoundboard();
}

function stopSoundboard() {
  sbPolling = false;
  clearTimeout(sbPollTimer);
  sbPollTimer = null;
}

async function triggerPad(slot) {
  if (sbOffline || !sbPolling && currentView !== "soundboard") return;
  const p = sbPanelBySlot.get(slot);
  if (!p) return;
  const u = sbPadUIs[slot - 1];
  if (!u) return;

  clearTimeout(sbHitTimers.get(slot));
  u.node.classList.add("hit");
  sbHitTimers.set(slot, setTimeout(() => {
    u.node.classList.remove("hit");
    sbHitTimers.delete(slot);
  }, 140));

  try {
    const r = await api("/api/soundboard", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-STINK-MIXER": "1",
      },
      body: JSON.stringify({ op: "pad", number: p.number, revision: sbRevision }),
    });
    if (!r.ok) {
      if (r.status === 400 || r.status === 409) {
        scheduleSoundboard(120);
      } else {
        setSoundboardOffline("SOUNDBOARD OFFLINE");
        scheduleSoundboard(3000);
      }
      return;
    }
    scheduleSoundboard(140);
  } catch (e) {
    if (e.message === "unauthorised") {
      showLogin("Pairing expired — enter the access key");
      return;
    }
    setSoundboardOffline("SOUNDBOARD OFFLINE");
    scheduleSoundboard(3000);
  }
}

async function stopAllPads() {
  if (sbStopBusy || sbOffline) return;
  sbStopBusy = true;
  clearTimeout(sbStopTimer);
  sbStop.classList.remove("done");
  sbStop.textContent = "STOPPING";
  try {
    const r = await api("/api/soundboard", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-STINK-MIXER": "1",
      },
      body: JSON.stringify({ op: "stop" }),
    });
    if (!r.ok) {
      sbStop.textContent = "ERR";
      if (r.status === 503) setSoundboardOffline("SOUNDBOARD OFFLINE");
      sbStopTimer = setTimeout(() => {
        sbStop.textContent = "STOP ALL";
      }, 900);
      return;
    }
    for (const u of sbPadUIs) {
      u.node.classList.remove("playing");
      u.mark.textContent = "";
      u.fill.style.width = "0%";
    }
    sbStop.classList.add("done");
    sbStop.textContent = "STOPPED";
    sbStopTimer = setTimeout(() => {
      sbStop.classList.remove("done");
      sbStop.textContent = "STOP ALL";
    }, 900);
    scheduleSoundboard(180);
  } catch (e) {
    if (e.message === "unauthorised") {
      showLogin("Pairing expired — enter the access key");
      return;
    }
    sbStop.textContent = "ERR";
    sbStopTimer = setTimeout(() => {
      sbStop.textContent = "STOP ALL";
    }, 900);
    setSoundboardOffline("SOUNDBOARD OFFLINE");
    scheduleSoundboard(3000);
  } finally {
    sbStopBusy = false;
  }
}

function ensureSfx() {
  if (sfxStrip) {
    sfxSide.hidden = !appStrips.has("6");
    return;
  }
  if (!appStrips.has("6") || !lastMixerState) {
    sfxSide.hidden = true;
    return;
  }
  sfxStrip = makeStrip("6", false);
  sfxSlot.append(sfxStrip.node);
  sfxSide.hidden = false;
  const c = lastMixerState.ch.find((x) => String(x.id) === "6");
  if (c) updateSfx(c);
  requestAnimationFrame(() => draw(sfxStrip));
}

function updateSfx(c) {
  if (!sfxStrip || !c) return;
  sfxStrip.name.textContent = c.name || "SFX";
  sfxStrip.name.title = c.name || "";
  if (!held("6:gain") && !sfxStrip.drag) {
    sfxStrip.gain = c.gain;
    draw(sfxStrip);
  }
  if (!held("6:mute")) setMute(sfxStrip, c.mute);
  drawMeter(sfxStrip, c);
}

function showView(view) {
  const sb = view === "soundboard";
  currentView = sb ? "soundboard" : "mixer";
  mixerView.hidden = sb;
  soundboardView.hidden = !sb;
  tabMixer.classList.toggle("active", !sb);
  tabSoundboard.classList.toggle("active", sb);
  tabMixer.setAttribute("aria-pressed", String(!sb));
  tabSoundboard.setAttribute("aria-pressed", String(sb));
  outInd.hidden = sb;
  sbStop.hidden = !sb;
  appEl.dataset.view = currentView;

  if (sb) {
    ensureSfx();
    startSoundboard();
  } else {
    stopSoundboard();
  }

  requestAnimationFrame(() => {
    if (sb) {
      if (sfxStrip) draw(sfxStrip);
    } else {
      appStrips.forEach(draw);
      outStrips.forEach(draw);
    }
  });
}

/* --------------------------------------------------------------- link */

function connect() {
  if (events) events.close();
  clearTimeout(reconnectTimer);
  lastMsg = performance.now();
  events = new EventSource("/api/events");
  events.addEventListener("state", (e) => {
    lastMsg = performance.now();
    setStatus("online", "ONLINE");
    try {
      applyState(JSON.parse(e.data));
    } catch (err) { /* ignore one bad frame */ }
  });
  events.addEventListener("ping", () => {
    lastMsg = performance.now();
    if (steady) setStatus("online", "ONLINE");
  });
  events.addEventListener("offline", () => {
    setStatus("offline", "MIXER OFFLINE");
  });
  events.onopen = () => {
    lastMsg = performance.now();
    setStatus("online", "ONLINE");
  };
  events.onerror = () => {
    setStatus("offline", "RECONNECTING");
    if (events && events.readyState === EventSource.CLOSED) scheduleReconnect();
  };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, 2500);
}

async function refresh() {
  try {
    const r = await api("/api/v1/state");
    if (!r.ok) {
      setStatus("offline", "MIXER OFFLINE");
      return;
    }
    applyState(await r.json());
    setStatus("online", "ONLINE");
  } catch (e) {
    if (e.message !== "unauthorised") setStatus("offline", "OFFLINE");
  }
}

async function resume() {
  if (document.hidden) return;
  const now = Date.now();
  if (now - lastResume < 700) return;
  lastResume = now;
  if (!events || events.readyState === EventSource.CLOSED) connect();
  await refresh();
  await fetchSpotify();
  if (currentView === "soundboard") {
    if (!sbPolling) startSoundboard();
    else refreshSoundboard();
  }
}

async function boot() {
  try { localStorage.removeItem("stink.key"); } catch (e) { /* private mode */ }

  const hash = new URLSearchParams(location.hash.slice(1));
  const fragmentKey = hash.get("k");
  if (fragmentKey) {
    try {
      await login(fragmentKey);
      history.replaceState(null, "", location.pathname + location.search);
    } catch (e) {
      showLogin(e.message);
      return;
    }
  }

  try {
    const r = await api("/api/v1/state", { quiet: true });
    if (r.ok) {
      applyState(await r.json());
      showApp();
      setStatus("online", "ONLINE");
      connect();
      return;
    }
    if (r.status === 401) {
      showLogin();
      return;
    }
    showApp();
    setStatus("offline", "MIXER OFFLINE");
    connect();
  } catch (e) {
    if (e.message === "unauthorised") {
      showLogin();
      return;
    }
    showApp();
    setStatus("offline", "OFFLINE");
    scheduleReconnect();
  }
}

/* --------------------------------------------------------------- events */

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = $("key").value;
  if (!key.trim()) return;
  loginError.textContent = "";
  try {
    await login(key);
    await boot();
  } catch (err) {
    loginError.textContent = err.message;
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) resume();
});

window.addEventListener("pageshow", resume);
window.addEventListener("focus", resume);
window.addEventListener("online", () => {
  if (appEl.hidden) return;
  setStatus("linking", "LINKING");
  connect();
  refresh();
  fetchSpotify();
  if (currentView === "soundboard") refreshSoundboard();
});
window.addEventListener("offline", () => {
  dropLink();
  setStatus("offline", "NO NETWORK");
});
window.addEventListener("resize", () => {
  appStrips.forEach(draw);
  outStrips.forEach(draw);
  if (sfxStrip) draw(sfxStrip);
});

appEl.addEventListener("contextmenu", (e) => e.preventDefault());
tabMixer.addEventListener("click", () => showView("mixer"));
tabSoundboard.addEventListener("click", () => showView("soundboard"));
sbStop.addEventListener("click", stopAllPads);
buildPads();
document.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });

async function health() {
  if (document.hidden || appEl.hidden) return;
  if (!navigator.onLine) {
    dropLink();
    setStatus("offline", "NO NETWORK");
    return;
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const r = await fetch("/api/ping", {
      cache: "no-store",
      credentials: "same-origin",
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (r.status === 401) {
      showLogin("Pairing expired — enter the access key");
      return;
    }
    if (!r.ok) setStatus("offline", "MIXER OFFLINE");
  } catch (e) {
    dropLink();
    setStatus("offline", "NO NETWORK");
  }

  if (!events || events.readyState === EventSource.CLOSED) connect();
  else if (performance.now() - lastMsg > 26000) {
    connect();
    refresh();
  }
}

setInterval(health, 12000);

boot();
