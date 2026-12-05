/* 词阅听 · 现场语音试听 v2 */
const KOKORO_MODEL_BYTES = 92361116;
const KOKORO_WASM_BYTES = 21596019;
const KOKORO_VOICE_BYTES = 522240 * 3;
const KOKORO_JS_BYTES = 2134960 + 44484 + 398170;
const PIPER_MODEL_BYTES = 18681741 + 18579715 + 18681754;
const PIPER_PHONEMIZE_BYTES = 18077249 + 635212 + 120752;
const PIPER_ORT_BYTES = 11246032 + 446164 + 24618;

const worker = new Worker(new URL("./tts-worker.js", import.meta.url), { type: "module" });

function log(...args) {
  const el = document.getElementById("log");
  const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  const ts = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  if (el) {
    el.textContent += `[${ts}] ${line}\n`;
    el.scrollTop = el.scrollHeight;
  }
  console.log("[tts-demo]", ...args);
}

function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return "—";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}
function fmtMs(ms) {
  if (ms == null || Number.isNaN(ms)) return "—";
  if (ms < 1000) return Math.round(ms) + " ms";
  return (ms / 1000).toFixed(2) + " 秒";
}

function splitSentences(text) {
  const t = String(text).replace(/\s+/g, " ").trim();
  if (!t) return [];
  const parts = t.match(/[^.!?…]+(?:[.!?…]+|$)/g);
  return (parts || [t]).map((s) => s.trim()).filter(Boolean);
}
function pickEngine(mode, text) {
  if (mode === "kokoro" || mode === "piper") return mode;
  const sents = splitSentences(text);
  const chars = text.trim().length;
  return (sents.length >= 2 || chars >= 80) ? "piper" : "kokoro";
}
function threadPlan(isolated, hw) {
  if (!isolated) return 1;
  return Math.min(4, Math.ceil((hw || 1) / 2));
}

/* ---- IndexedDB cache ---- */
const DB_NAME = "tts-demo-v2-cache";
const STORE = "clips";
const MAX_CACHE_BYTES = 80 * 1024 * 1024;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const os = db.createObjectStore(STORE, { keyPath: "key" });
        os.createIndex("byTime", "t", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function cacheKey(engine, voice, speed, text) {
  return `${engine}|${voice}|${speed || 1}|${text}`;
}
async function cacheGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
    req.onsuccess = () => {
      const v = req.result;
      if (!v) return resolve(null);
      resolve({
        data: v.data instanceof Float32Array ? v.data : new Float32Array(v.data),
        sr: v.sr,
        audioSec: v.audioSec,
      });
    };
    req.onerror = () => reject(req.error);
  });
}
async function cachePut(key, rec) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put({
      key,
      data: rec.data,
      sr: rec.sr,
      audioSec: rec.audioSec,
      bytes: rec.data.byteLength,
      t: Date.now(),
    });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  evictIfNeeded().catch(() => {});
}
async function cacheStats() {
  const db = await openDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE, "readonly");
    const os = tx.objectStore(STORE);
    const req = os.getAll();
    req.onsuccess = () => {
      const rows = req.result || [];
      resolve({
        count: rows.length,
        bytes: rows.reduce((s, r) => s + (r.bytes || 0), 0),
      });
    };
    req.onerror = () => resolve({ count: 0, bytes: 0 });
  });
}
async function evictIfNeeded() {
  const db = await openDb();
  const rows = await new Promise((resolve) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => resolve([]);
  });
  let total = rows.reduce((s, r) => s + (r.bytes || 0), 0);
  if (total <= MAX_CACHE_BYTES) return;
  rows.sort((a, b) => a.t - b.t);
  const tx = db.transaction(STORE, "readwrite");
  const os = tx.objectStore(STORE);
  for (const r of rows) {
    if (total <= MAX_CACHE_BYTES) break;
    os.delete(r.key);
    total -= r.bytes || 0;
  }
}

/* ---- worker RPC ---- */
let rpcId = 1;
const pending = new Map();
const state = {
  caps: {
    wasm: typeof WebAssembly === "object",
    sab: typeof SharedArrayBuffer === "function",
    isolated: !!window.crossOriginIsolated,
    webgpu: !!navigator.gpu,
    hw: navigator.hardwareConcurrency || 1,
  },
  threads: 1,
  engineMode: "auto",
  voice: "us-f",
  ready: { kokoro: false, piper: false },
  loadMs: {},
  device: { kokoro: "wasm", piper: "wasm" },
  loading: false,
  last: null,
  samples: null,
  audioCtx: null,
  currentSource: null,
  currentAudioEl: null,
  playToken: 0,
  cacheInfo: { count: 0, bytes: 0 },
};

state.threads = threadPlan(state.caps.isolated, state.caps.hw);

worker.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.type === "progress") {
    const p = msg.payload || {};
    const pct = typeof p.progress === "number" ? p.progress : (p.total ? 100 * (p.loaded || 0) / p.total : null);
    if (pct != null) setBar(pct);
    const file = String(p.file || p.name || "").split("/").pop();
    if (p.status) setLoadMsg(`${msg.engine || ""} ${p.status}${file ? " · " + file : ""}${pct != null ? " " + pct.toFixed(0) + "%" : ""}`.trim());
    return;
  }
  if (msg.type === "info") {
    state.caps.isolated = !!msg.isolated;
    state.caps.hw = msg.hw || state.caps.hw;
    state.threads = msg.threads || threadPlan(state.caps.isolated, state.caps.hw);
    renderStatus();
    return;
  }
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.type === "error") reject(new Error(msg.message));
    else resolve(msg);
  }
};

worker.onerror = (err) => {
  log("worker 错误", err && (err.message || err.filename + ":" + err.lineno));
};

function callWorker(payload, timeoutMs = 300000) {
  const id = rpcId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("合成超时"));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    worker.postMessage({ ...payload, id });
  });
}

/* ---- audio ---- */
function ensureCtx() {
  if (!state.audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new AC();
  }
  if (state.audioCtx.state === "suspended") state.audioCtx.resume();
  return state.audioCtx;
}
function stopPlayback() {
  state.playToken++;
  try { if (state.currentSource) state.currentSource.stop(); } catch (_) {}
  state.currentSource = null;
  if (state.currentAudioEl) {
    try { state.currentAudioEl.pause(); state.currentAudioEl.currentTime = 0; } catch (_) {}
    state.currentAudioEl = null;
  }
}
function bufferFromPcm(data, sr) {
  const ctx = ensureCtx();
  const arr = data instanceof Float32Array ? data : new Float32Array(data);
  const buf = ctx.createBuffer(1, arr.length, sr);
  buf.getChannelData(0).set(arr);
  return buf;
}
function playPcm(data, sr, when = 0) {
  const ctx = ensureCtx();
  const src = ctx.createBufferSource();
  src.buffer = bufferFromPcm(data, sr);
  src.connect(ctx.destination);
  const startAt = Math.max(when || 0, ctx.currentTime);
  src.start(startAt);
  state.currentSource = src;
  return { src, startAt, duration: data.length / sr };
}

async function synthOne(engine, voice, text, speed = 1, useCache = true) {
  const key = cacheKey(engine, voice, speed, text);
  if (useCache) {
    const hit = await cacheGet(key);
    if (hit) return { ...hit, synthMs: 0, cacheHit: true, engine, voice, empty: false };
  }
  const msg = await callWorker({ type: "synth", engine, voice, text, speed });
  const rec = {
    data: msg.data,
    sr: msg.sr,
    audioSec: msg.audioSec,
    synthMs: msg.synthMs,
    cacheHit: false,
    engine,
    voice,
    empty: !!msg.empty,
    peak: msg.peak,
    voiceId: msg.voiceId,
  };
  if (!rec.empty) cachePut(key, rec).catch((e) => log("缓存写入失败", e.message));
  return rec;
}

async function playText(text, timingEl, opts = {}) {
  const voice = opts.voice || state.voice;
  const mode = opts.engineMode || state.engineMode;
  const engine = pickEngine(mode, text);
  const sents = splitSentences(text);
  const tStart = performance.now();
  const token = ++state.playToken;
  if (timingEl) timingEl.textContent = sents.length > 1 ? `正在合成第 1 句（${engine}）…` : `正在合成（${engine}）…`;

  let ttfs = null;
  let totalAudio = 0;
  let totalSynth = 0;
  let hits = 0;
  let nextWhen = 0;
  const ctx = ensureCtx();

  const playRec = (rec) => {
    if (token !== state.playToken) return;
    const { startAt, duration } = playPcm(rec.data, rec.sr, nextWhen);
    if (ttfs == null) ttfs = performance.now() - tStart;
    nextWhen = startAt + duration;
    totalAudio += rec.audioSec;
    if (rec.cacheHit) hits++;
    else totalSynth += rec.synthMs;
  };

  try {
    if (sents.length <= 1) {
      const rec = await synthOne(engine, voice, text);
      if (token !== state.playToken) return null;
      if (rec.empty) throw new Error("合成音频为空");
      playRec(rec);
    } else {
      let next = synthOne(engine, voice, sents[0]);
      for (let i = 0; i < sents.length; i++) {
        const rec = await next;
        if (token !== state.playToken) return null;
        if (rec.empty) throw new Error("第 " + (i + 1) + " 句合成为空");
        playRec(rec);
        if (timingEl) {
          timingEl.textContent = rec.cacheHit
            ? `第 ${i + 1}/${sents.length} 句缓存命中，首音 ${fmtMs(ttfs)}`
            : `第 ${i + 1}/${sents.length} 句已开始播放，首音 ${fmtMs(ttfs)}，本句合成 ${fmtMs(rec.synthMs)}`;
        }
        if (i + 1 < sents.length) next = synthOne(engine, voice, sents[i + 1]);
      }
    }
    const wall = performance.now() - tStart;
    const rtf = totalAudio > 0 ? (totalSynth / 1000) / totalAudio : 0;
    state.last = { engine, voice, text, ttfs, wall, totalAudio, totalSynth, rtf, hits, sents: sents.length, cacheHit: hits === sents.length };
    renderStatus();
    await refreshCacheInfo();
    if (timingEl) {
      const hitTxt = hits ? `，缓存命中 ${hits}/${sents.length} 句` : "";
      timingEl.textContent = `引擎 ${engine}，首音 ${fmtMs(ttfs)}，合成 ${fmtMs(totalSynth)}，音频 ${totalAudio.toFixed(2)} 秒，RTF ${rtf.toFixed(2)}${hitTxt}`;
    }
    log("播放完成", state.last);
    return state.last;
  } catch (err) {
    log("播放失败", err.message);
    if (timingEl) timingEl.textContent = "失败：" + err.message;
    throw err;
  }
}

function playOriginal(relFile, voiceKey, timingEl) {
  const v = voiceKey || state.voice;
  const url = new URL(`./samples/${v}/${relFile}`, import.meta.url).href;
  stopPlayback();
  const el = new Audio(url);
  el.preload = "auto";
  state.currentAudioEl = el;
  el.play().catch((err) => { if (timingEl) timingEl.textContent = "原录音播放失败：" + err.message; });
  if (timingEl) timingEl.textContent = "正在播放原录音（微软神经语音，预录 mp3）…";
  el.onended = () => { if (timingEl && state.currentAudioEl === el) timingEl.textContent = "原录音播放完毕。"; };
}

/* ---- load / prefetch ---- */
function enginesToLoad() {
  if (state.engineMode === "auto") return ["kokoro", "piper"];
  return [state.engineMode];
}
async function loadModels() {
  if (state.loading) return;
  const need = enginesToLoad().filter((e) => !state.ready[e]);
  if (!need.length) {
    setLoadMsg("模型已经在内存里，可以直接试听。");
    return;
  }
  if (!state.caps.wasm) {
    setLoadMsg("这个浏览器不支持 WebAssembly。");
    return;
  }
  state.loading = true;
  document.getElementById("btn-load").disabled = true;
  setBar(2);
  setLoadMsg("正在加载 " + need.join(" + ") + "，请保持屏幕常亮…");
  try {
    const devicePref = document.getElementById("device-pref")?.value || "wasm";
    const msg = await callWorker({ type: "init", engines: need, voice: state.voice, devicePref });
    if (msg.threads) state.threads = msg.threads;
    if (typeof msg.isolated === "boolean") state.caps.isolated = msg.isolated;
    for (const [eng, info] of Object.entries(msg.engines || {})) {
      state.ready[eng] = true;
      state.loadMs[eng] = info.loadMs;
      if (info.device) state.device[eng] = info.device;
    }
    setBar(100);
    setLoadMsg("模型已就绪（" + enginesToLoad().map((e) => e + (state.loadMs[e] != null ? " " + fmtMs(state.loadMs[e]) : "")).join("，") + "）。线程数 " + state.threads + (state.caps.isolated ? "（已多线程）" : "（单线程）") + "。");
    document.getElementById("btn-load").textContent = "模型已就绪";
    log("加载完成", { engines: msg.engines, threads: state.threads, isolated: msg.isolated });
    renderStatus();
    if (!new URLSearchParams(location.search).has("autotest")) maybePrefetch();
  } catch (err) {
    document.getElementById("btn-load").disabled = false;
    setLoadMsg("模型加载失败：" + err.message);
    log("加载失败", err.message);
  } finally {
    state.loading = false;
    renderStatus();
  }
}

let prefetching = false;
async function maybePrefetch() {
  const auto = document.getElementById("chk-prefetch")?.checked;
  if (auto) prefetchWords();
}
async function prefetchWords() {
  if (prefetching || !state.samples) return;
  const mode = state.engineMode;
  const engine = mode === "auto" ? "kokoro" : mode;
  if (!state.ready[engine] && !(mode === "auto" && state.ready.kokoro)) {
    setLoadMsg("请先加载模型，再预合成。");
    return;
  }
  const use = state.ready[engine] ? engine : (state.ready.kokoro ? "kokoro" : "piper");
  prefetching = true;
  const words = state.samples.words.map((w) => w.text);
  setLoadMsg(`正在后台预合成单词 0/${words.length}（${use}）…`);
  let n = 0;
  for (const w of words) {
    try {
      await synthOne(use, state.voice, w);
    } catch (err) {
      log("预合成失败", w, err.message);
    }
    n++;
    setLoadMsg(`正在后台预合成单词 ${n}/${words.length}（${use}）…`);
  }
  await refreshCacheInfo();
  setLoadMsg(`单词预合成完成（${use}，${state.voice}）。点单词基本可以秒出。`);
  prefetching = false;
  renderStatus();
}

/* ---- UI ---- */
function setLoadMsg(t) {
  const el = document.getElementById("load-msg");
  if (el) el.textContent = t;
}
function setBar(pct) {
  const el = document.getElementById("bar");
  if (el) el.style.width = Math.max(0, Math.min(100, pct)) + "%";
}
async function refreshCacheInfo() {
  state.cacheInfo = await cacheStats();
  renderStatus();
}
function isolationNote() {
  const c = state.caps;
  if (c.isolated) return { t: "是", cls: "ok" };
  if (sessionStorage.getItem("ttsCoiGaveUp") || sessionStorage.getItem("ttsCoiReloaded")) {
    return { t: "否（自动刷新后仍未开启，将单线程运行）", cls: "warn" };
  }
  return { t: "否（正在尝试自动刷新以开启多线程）", cls: "warn" };
}
function renderStatus() {
  const c = state.caps;
  const iso = isolationNote();
  const last = state.last;
  const rows = [
    ["跨域隔离", iso.t, iso.cls],
    ["使用线程", `${state.threads} 个（本机 ${c.hw} 核${c.isolated ? "，已多线程" : "，当前单线程"}）`, c.isolated ? "ok" : "warn"],
    ["运算后端", "WebAssembly" + (c.webgpu ? "（本机也有 WebGPU，可选）" : "")],
    ["当前引擎", state.engineMode === "auto" ? "自动（短句 Kokoro / 长段落 Piper）" : (state.engineMode === "piper" ? "Piper（速度快）" : "Kokoro（音质好）")],
    ["打包体积", `Kokoro ${fmtBytes(KOKORO_MODEL_BYTES + KOKORO_WASM_BYTES + KOKORO_VOICE_BYTES + KOKORO_JS_BYTES)} + Piper ${fmtBytes(PIPER_MODEL_BYTES + PIPER_PHONEMIZE_BYTES + PIPER_ORT_BYTES)}`],
    ["模型状态", `Kokoro ${state.ready.kokoro ? "已就绪" : "未加载"} / Piper ${state.ready.piper ? "已就绪" : "未加载"}`],
    ["音频缓存", state.cacheInfo.count ? `${state.cacheInfo.count} 条，${fmtBytes(state.cacheInfo.bytes)}` : "尚无（读过的会存下来）", state.cacheInfo.count ? "ok" : "warn"],
    ["首次加载", Object.keys(state.loadMs).length ? Object.entries(state.loadMs).map(([k, v]) => `${k} ${fmtMs(v)}`).join("，") : "—"],
    ["最近一次", last ? `${last.engine} 首音 ${fmtMs(last.ttfs)} / 合成 ${fmtMs(last.totalSynth)} / 音频 ${last.totalAudio.toFixed(2)} 秒 / RTF ${last.rtf.toFixed(2)}${last.hits ? " / 缓存命中" : ""}` : "—"],
  ];
  const grid = document.getElementById("status-grid");
  if (!grid) return;
  grid.innerHTML = rows.map(([k, v, cls]) =>
    `<div class="kv"><div class="k">${k}</div><div class="v ${cls || ""}">${v}</div></div>`
  ).join("");
}

function bindToggles(containerId, attr, current, onChange) {
  const box = document.getElementById(containerId);
  for (const btn of box.querySelectorAll("button[data-val]")) {
    btn.setAttribute("aria-pressed", btn.dataset.val === current ? "true" : "false");
    btn.addEventListener("click", () => {
      onChange(btn.dataset.val);
      for (const x of box.querySelectorAll("button[data-val]")) {
        x.setAttribute("aria-pressed", x.dataset.val === btn.dataset.val ? "true" : "false");
      }
    });
  }
}

function makeItem({ titleHtml, cn, synthText, origFile, origVoices, extraNote }) {
  const div = document.createElement("div");
  div.className = "item";
  div.innerHTML = `${titleHtml}${cn ? `<div class="cn">${cn}</div>` : ""}
    <div class="row">
      <button class="btn-synth" type="button">播放合成</button>
      ${origFile ? `<button class="btn-orig" type="button">对比原录音</button>` : ""}
    </div>
    <p class="timing"></p>
    ${extraNote ? `<p class="hint">${extraNote}</p>` : ""}`;
  const timing = div.querySelector(".timing");
  div.querySelector(".btn-synth").addEventListener("click", async () => {
    const need = pickEngine(state.engineMode, synthText);
    if (!state.ready[need] && !(state.engineMode === "auto" && (state.ready.kokoro || state.ready.piper))) {
      await loadModels();
    }
    stopPlayback();
    playText(synthText, timing).catch(() => {});
  });
  const origBtn = div.querySelector(".btn-orig");
  if (origBtn) {
    origBtn.addEventListener("click", () => {
      const can = !origVoices || origVoices.includes(state.voice);
      if (!can) {
        timing.textContent = "这个音色没有对应的原录音（现有 APP 课文没有美式男声）。";
        return;
      }
      playOriginal(origFile, state.voice, timing);
    });
  }
  return div;
}

function renderLists() {
  const words = document.getElementById("words");
  const examples = document.getElementById("examples");
  words.innerHTML = "";
  examples.innerHTML = "";
  for (const w of state.samples.words) {
    words.appendChild(makeItem({
      titleHtml: `<span class="word">${w.text}</span><span class="ipa">${w.ipa}</span>`,
      cn: w.cn,
      synthText: w.text,
      origFile: w.file,
      origVoices: ["us-f", "us-m", "uk-f"],
    }));
    examples.appendChild(makeItem({
      titleHtml: `<p class="ex">“${w.example}”</p>`,
      cn: w.exampleCn + `（单词：${w.text}）`,
      synthText: w.example,
      origFile: w.exampleFile,
      origVoices: ["us-f", "us-m", "uk-f"],
    }));
  }
  const artBox = document.getElementById("article");
  artBox.innerHTML = "";
  const a = state.samples.article;
  artBox.appendChild(makeItem({
    titleHtml: `<p class="ex"><strong>${a.title}</strong><br>${a.text}</p>`,
    cn: a.cn,
    synthText: a.text,
    origFile: a.file,
    origVoices: a.voices,
    extraNote: a.note,
  }));
  const b = state.samples.articleLong;
  artBox.appendChild(makeItem({
    titleHtml: `<p class="ex"><strong>${b.title}</strong><br>${b.text}</p>`,
    cn: b.cn,
    synthText: b.text,
    origFile: null,
  }));
}

function updateIsoBanner() {
  const el = document.getElementById("iso-banner");
  if (!el) return;
  if (state.caps.isolated) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  if (!window.isSecureContext) {
    el.textContent = "当前不是安全连接，无法开启多线程。请用 https 打开。";
    return;
  }
  if (sessionStorage.getItem("ttsCoiReloaded") && !state.caps.isolated) {
    sessionStorage.setItem("ttsCoiGaveUp", "1");
    el.innerHTML = "未能自动开启多线程（需要页面在服务工进程控制下重新加载）。当前按单线程运行，速度会慢一些。<button type=\"button\" class=\"btn-sec\" style=\"margin-left:8px;min-height:36px;padding:6px 10px\" id=\"btn-iso\">再试一次</button>";
    el.querySelector("#btn-iso")?.addEventListener("click", () => window.__ttsRetryIsolation?.());
    return;
  }
  el.textContent = "正在开启多线程加速，页面将自动刷新一次，请稍候…";
}

async function boot() {
  worker.postMessage({ type: "info" });
  try {
    const res = await fetch(new URL("./samples.json", import.meta.url));
    state.samples = await res.json();
  } catch (err) {
    setLoadMsg("无法读取 samples.json：" + err.message);
    return;
  }
  await refreshCacheInfo();
  renderStatus();
  updateIsoBanner();
  bindToggles("voices", "voice", state.voice, (v) => { state.voice = v; });
  bindToggles("engines", "engine", state.engineMode, (v) => { state.engineMode = v; renderStatus(); });
  renderLists();
  document.getElementById("btn-load").addEventListener("click", () => loadModels());
  document.getElementById("btn-stop").addEventListener("click", () => stopPlayback());
  document.getElementById("btn-prefetch").addEventListener("click", () => prefetchWords());
  document.getElementById("btn-free").addEventListener("click", async () => {
    const text = document.getElementById("free-text").value.trim();
    const timing = document.getElementById("free-timing");
    if (!text) { timing.textContent = "请先输入英文。"; return; }
    const need = pickEngine(state.engineMode, text);
    if (!state.ready[need]) await loadModels();
    stopPlayback();
    playText(text, timing).catch(() => {});
  });
  log("页面就绪 v2", { isolated: state.caps.isolated, sab: state.caps.sab, threads: state.threads, hw: state.caps.hw, ua: navigator.userAgent });

  window.__TTS_DEMO__ = {
    state, loadModels, playText, synthOne, splitSentences, pickEngine, callWorker, cacheGet, cacheKey, refreshCacheInfo,
  };

  const q = new URLSearchParams(location.search);
  if (q.has("autotest")) {
    runAutotest().catch((err) => {
      window.__TTS_AUTOTEST__ = { ok: false, error: String(err && err.stack || err) };
      log("autotest 失败", String(err));
    });
  }
}

async function runAutotest() {
  const report = { ok: false, caps: { ...state.caps, threads: state.threads }, results: [] };
  window.__TTS_AUTOTEST__ = report;
  const mode = new URLSearchParams(location.search).get("engine") || "both";
  const engines = mode === "both" ? ["kokoro", "piper"] : [mode];
  state.engineMode = engines.length === 1 ? engines[0] : "auto";
  await loadModels();
  report.loadMs = { ...state.loadMs };
  report.ready = { ...state.ready };
  report.threads = state.threads;
  report.isolated = state.caps.isolated;
  const tests = [
    { kind: "word", text: "apple" },
    { kind: "sentence", text: "An apple a day keeps the doctor away." },
    { kind: "paragraph", text: state.samples.articleLong.text },
  ];
  for (const engine of engines) {
    for (const t of tests) {
      const sents = splitSentences(t.text);
      const t0 = performance.now();
      let ttfs = null, totalSynth = 0, totalAudio = 0, parts = [];
      for (let i = 0; i < sents.length; i++) {
        const rec = await synthOne(engine, "us-f", sents[i], 1, false);
        if (ttfs == null) ttfs = performance.now() - t0;
        totalSynth += rec.synthMs;
        totalAudio += rec.audioSec;
        parts.push({ synthMs: rec.synthMs, audioSec: rec.audioSec, empty: rec.empty, sr: rec.sr, samples: rec.data.length, peak: rec.peak });
      }
      const wall = performance.now() - t0;
      const rtf = totalAudio > 0 ? (totalSynth / 1000) / totalAudio : 0;
      // cache-hit second pass for word
      let cacheMs = null;
      if (t.kind === "word") {
        const t1 = performance.now();
        const hit = await synthOne(engine, "us-f", t.text, 1, true);
        cacheMs = performance.now() - t1;
        report.cacheSecondMs = cacheMs;
        report.cacheHit = !!hit.cacheHit;
      }
      report.results.push({ engine, ...t, ttfs, totalSynth, totalAudio, rtf, wall, parts, empty: parts.some((p) => p.empty) });
    }
  }
  report.ok = report.results.every((r) => !r.empty && r.totalAudio > 0.2);
  log("autotest 结束", report);
  return report;
}

boot();
