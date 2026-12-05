/* 词阅听 · Kokoro in-browser TTS prototype */
import { KokoroTTS, env as kokoroEnv } from "./vendor/kokoro.web.js";

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const LOCAL_MODEL_BASE = new URL("./models/Kokoro-82M-v1.0-ONNX/", import.meta.url).href;
const LOCAL_WASM_BASE = new URL("./vendor/", import.meta.url).href;
const LOCAL_VOICE_BASE = new URL("./models/Kokoro-82M-v1.0-ONNX/voices/", import.meta.url).href;
const MODEL_BYTES = 92361116;
const WASM_BYTES = 21596019;
const VOICE_BYTES = 522240 * 3;
const RUNTIME_JS_BYTES = 2134960 + 44484 + 398170;
const TOTAL_BUNDLE_BYTES = MODEL_BYTES + WASM_BYTES + VOICE_BYTES + RUNTIME_JS_BYTES;

const HF_PREFIXES = [
  "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/",
  "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/v1.0/",
  "https://hf.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/",
  "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231/",
];

const MIRRORS = {
  local: null,
  huggingface: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/",
  "hf-mirror": "https://hf-mirror.com/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/",
};

const MODEL_PARTS = ["aa", "ab", "ac", "ad", "ae", "af"].map(
  (s) => `model_quantized.onnx.part${s}`
);

globalThis.__KOKORO_VOICE_BASE = LOCAL_VOICE_BASE;
kokoroEnv.wasmPaths = LOCAL_WASM_BASE;

const nativeFetch = window.fetch.bind(window);
let modelSource = "local";
let interceptInstalled = false;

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
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

function fmtMs(ms) {
  if (ms == null || Number.isNaN(ms)) return "—";
  if (ms < 1000) return Math.round(ms) + " ms";
  return (ms / 1000).toFixed(2) + " 秒";
}

function rewriteRemoteToLocal(url) {
  const clean = url.split("?")[0];
  for (const p of HF_PREFIXES) {
    if (clean.startsWith(p)) return LOCAL_MODEL_BASE + clean.slice(p.length);
  }
  if (clean.includes("cdn.jsdelivr.net/npm/@huggingface/transformers") && clean.includes("/dist/")) {
    return LOCAL_WASM_BASE + clean.split("/dist/")[1];
  }
  if (clean.includes("/voices/") && clean.includes("Kokoro-82M") && clean.endsWith(".bin")) {
    return LOCAL_VOICE_BASE + clean.split("/voices/")[1];
  }
  return null;
}

async function fetchModelParts(onnxUrl) {
  const base = onnxUrl.replace(/model_quantized\.onnx$/, "");
  const chunks = [];
  let total = 0;
  for (const name of MODEL_PARTS) {
    const r = await nativeFetch(base + name);
    if (!r.ok) {
      if (chunks.length === 0) return null;
      break;
    }
    const buf = await r.arrayBuffer();
    chunks.push(buf);
    total += buf.byteLength;
    log("拼接模型分卷", name, fmtBytes(buf.byteLength));
    setLoadMsg(`正在拼接模型分卷（已收到 ${fmtBytes(total)}）…`);
  }
  if (!chunks.length) return null;
  const blob = new Blob(chunks, { type: "application/octet-stream" });
  try {
    const cache = await caches.open("kokoro-local-model");
    await cache.put(onnxUrl, new Response(blob, { headers: { "Content-Type": "application/octet-stream" } }));
  } catch (err) {
    log("缓存拼接后的模型失败", String(err));
  }
  return new Response(blob, { headers: { "Content-Type": "application/octet-stream" } });
}

function installFetchInterceptor() {
  if (interceptInstalled) return;
  interceptInstalled = true;
  window.fetch = async (input, init) => {
    const raw = typeof input === "string" ? input : input && input.url;
    if (!raw) return nativeFetch(input, init);

    let url = raw;
    const local = rewriteRemoteToLocal(url);
    if (modelSource === "local") {
      if (local) url = local;
    } else if (local && url !== local) {
      // keep remote if user chose a mirror; voices still prefer local when present
    } else if (modelSource !== "local") {
      const prefix = MIRRORS[modelSource];
      const rew = rewriteRemoteToLocal(url);
      if (!rew && prefix) {
        /* leave huggingface urls, optionally remap host */
      }
      if (prefix) {
        for (const p of HF_PREFIXES) {
          if (url.split("?")[0].startsWith(p)) url = prefix + url.split("?")[0].slice(p.length);
        }
      }
    }

    try {
      if (modelSource === "local" && url.includes("model_quantized.onnx") && !url.includes(".part")) {
        const cached = await caches.open("kokoro-local-model").then((c) => c.match(url)).catch(() => null);
        if (cached) return cached;
      }
    } catch (_) {}

    let res;
    try {
      res = await nativeFetch(url, init);
    } catch (err) {
      if (local && url !== local && modelSource !== "local") {
        log("远程失败，改走本地", url);
        return nativeFetch(local, init);
      }
      throw err;
    }

    if (!res.ok && url.includes("model_quantized.onnx") && !url.includes(".part")) {
      const joined = await fetchModelParts(url);
      if (joined) return joined;
    }
    return res;
  };
}

function detectCaps() {
  const wasm = typeof WebAssembly === "object" && typeof WebAssembly.instantiate === "function";
  const sab = typeof SharedArrayBuffer === "function";
  const isolated = !!(globalThis.crossOriginIsolated);
  const webgpu = typeof navigator !== "undefined" && !!navigator.gpu;
  const threads = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 1;
  return { wasm, sab, isolated, webgpu, threads };
}

let cachedBytes = 0;
let cachedFlag = false;

async function refreshCacheInfo() {
  cachedBytes = 0;
  cachedFlag = false;
  if (!("caches" in window)) return { cached: false, bytes: 0, keys: [] };
  try {
    const names = await caches.keys();
    for (const name of names) {
      const cache = await caches.open(name);
      const keys = await cache.keys();
      for (const req of keys) {
        const res = await cache.match(req);
        if (!res) continue;
        const len = res.headers.get("content-length");
        if (len) cachedBytes += Number(len);
        else {
          try {
            const buf = await res.clone().arrayBuffer();
            cachedBytes += buf.byteLength;
          } catch (_) {}
        }
        const u = req.url || "";
        if (u.includes("model_quantized") || u.includes("Kokoro") || u.includes("ort-wasm")) {
          cachedFlag = true;
        }
      }
    }
    return { cached: cachedFlag, bytes: cachedBytes, keys: names };
  } catch (err) {
    return { cached: false, bytes: 0, keys: [], error: String(err) };
  }
}

const state = {
  caps: detectCaps(),
  tts: null,
  device: "wasm",
  voice: "us-f",
  loading: false,
  ready: false,
  loadMs: null,
  lastSynth: null,
  samples: null,
  audioCtx: null,
  currentSource: null,
  currentAudioEl: null,
};

function setLoadMsg(t) {
  const el = document.getElementById("load-msg");
  if (el) el.textContent = t;
}

function setBar(pct) {
  const el = document.getElementById("bar");
  if (el) el.style.width = Math.max(0, Math.min(100, pct)) + "%";
}

function renderStatus() {
  const c = state.caps;
  const rows = [
    ["引擎", "Kokoro-82M（q8）"],
    ["打包体积", `${fmtBytes(TOTAL_BUNDLE_BYTES)}（模型 ${fmtBytes(MODEL_BYTES)} + 运行时 ${fmtBytes(WASM_BYTES + RUNTIME_JS_BYTES)} + 音色 ${fmtBytes(VOICE_BYTES)}）`],
    ["WebAssembly", c.wasm ? "支持" : "不支持", c.wasm ? "ok" : "bad"],
    ["WebGPU", c.webgpu ? "支持（可选）" : "不可用", c.webgpu ? "ok" : "warn"],
    ["多线程加速", c.isolated && c.sab ? "可用" : "不可用，将单线程运行", c.isolated && c.sab ? "ok" : "warn"],
    ["逻辑核心数", String(c.threads)],
    ["模型缓存", cachedFlag ? "已缓存 " + fmtBytes(cachedBytes) : (cachedBytes ? "有其他缓存 " + fmtBytes(cachedBytes) : "尚未缓存"), cachedFlag ? "ok" : "warn"],
    ["当前设备", state.ready ? state.device.toUpperCase() : "尚未加载"],
    ["首次加载耗时", state.loadMs != null ? fmtMs(state.loadMs) : "—"],
    ["最近一次合成", state.lastSynth
      ? `${fmtMs(state.lastSynth.synthMs)} / 音频 ${state.lastSynth.audioSec.toFixed(2)} 秒 / RTF ${state.lastSynth.rtf.toFixed(2)}`
      : "—"],
  ];
  const grid = document.getElementById("status-grid");
  if (!grid) return;
  grid.innerHTML = rows.map(([k, v, cls]) =>
    `<div class="kv"><div class="k">${k}</div><div class="v ${cls || ""}">${v}</div></div>`
  ).join("");
}

function pickDevice() {
  // Default is WASM: official docs prefer fp32 for WebGPU (too large to bundle),
  // and on machines without a real GPU, q8+WebGPU can be slower than threaded WASM.
  const q = new URLSearchParams(location.search).get("device");
  if (q === "wasm" || q === "webgpu") return q;
  const sel = document.getElementById("device-pref")?.value;
  if (sel === "webgpu" || sel === "wasm") return sel;
  return "wasm";
}

async function loadModel() {
  if (state.loading) return;
  if (state.ready) {
    setLoadMsg("模型已经在内存里，可以直接试听。");
    return;
  }
  if (!state.caps.wasm) {
    setLoadMsg("这个浏览器不支持 WebAssembly，无法运行现场合成。请换 Chrome / 系统浏览器再试。");
    return;
  }
  installFetchInterceptor();
  modelSource = document.getElementById("source")?.value || "local";
  state.loading = true;
  document.getElementById("btn-load").disabled = true;
  setBar(1);
  setLoadMsg(modelSource === "local" ? "正在从本页加载模型，请保持屏幕常亮…" : "正在从镜像加载模型…");
  const t0 = performance.now();
  const device = pickDevice();
  const tryDevices = device === "webgpu" ? ["webgpu", "wasm"] : ["wasm"];
  let lastErr;
  for (const dev of tryDevices) {
    try {
      log("开始加载", { device: dev, source: modelSource });
      const tts = await KokoroTTS.from_pretrained(MODEL_ID, {
        dtype: "q8",
        device: dev,
        progress_callback: (p) => {
          try {
            const pct = p && typeof p.progress === "number"
              ? p.progress
              : (p && p.total ? (100 * (p.loaded || 0) / p.total) : null);
            if (pct != null) setBar(pct);
            const file = (p && (p.file || p.name)) || "";
            const short = String(file).split("/").pop();
            if (p && p.status) {
              setLoadMsg(`${p.status}${short ? " · " + short : ""}${pct != null ? " " + pct.toFixed(0) + "%" : ""}`);
            }
          } catch (_) {}
        },
      });
      state.tts = tts;
      state.device = dev;
      state.ready = true;
      state.loadMs = performance.now() - t0;
      setBar(100);
      setLoadMsg(`模型已就绪（${dev.toUpperCase()}，用了 ${fmtMs(state.loadMs)}）。可以开始试听了。`);
      log("加载完成", { device: dev, ms: Math.round(state.loadMs) });
      await refreshCacheInfo();
      renderStatus();
      state.loading = false;
      document.getElementById("btn-load").textContent = "模型已就绪";
      return;
    } catch (err) {
      lastErr = err;
      log("加载失败", dev, String(err && err.message || err));
      if (dev === "webgpu") setLoadMsg("WebGPU 加载失败，改为 WASM 重试…");
    }
  }
  state.loading = false;
  document.getElementById("btn-load").disabled = false;
  setLoadMsg("模型加载失败：" + (lastErr && lastErr.message ? lastErr.message : String(lastErr)) + "。请确认 tts-demo 文件夹完整，或改选备用镜像再试。");
  renderStatus();
}

function ensureCtx() {
  if (!state.audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new AC({ sampleRate: 24000 });
  }
  if (state.audioCtx.state === "suspended") state.audioCtx.resume();
  return state.audioCtx;
}

function stopPlayback() {
  try { if (state.currentSource) { state.currentSource.stop(); } } catch (_) {}
  state.currentSource = null;
  if (state.currentAudioEl) {
    try { state.currentAudioEl.pause(); state.currentAudioEl.currentTime = 0; } catch (_) {}
    state.currentAudioEl = null;
  }
}

function floatToAudioBuffer(data, sampleRate) {
  const ctx = ensureCtx();
  const arr = data instanceof Float32Array ? data : new Float32Array(data);
  const buf = ctx.createBuffer(1, arr.length, sampleRate || 24000);
  buf.getChannelData(0).set(arr);
  return buf;
}

function audioStats(data, sampleRate) {
  const arr = data instanceof Float32Array ? data : new Float32Array(data);
  let peak = 0, sumSq = 0, nz = 0;
  for (let i = 0; i < arr.length; i++) {
    const a = Math.abs(arr[i]);
    if (a > peak) peak = a;
    sumSq += arr[i] * arr[i];
    if (a > 1e-4) nz++;
  }
  const rms = Math.sqrt(sumSq / Math.max(arr.length, 1));
  return {
    samples: arr.length,
    sampleRate,
    audioSec: arr.length / sampleRate,
    peak,
    rms,
    nonzero: nz,
    empty: peak < 1e-4 || nz < 10,
  };
}

function playBuffer(buf) {
  stopPlayback();
  const ctx = ensureCtx();
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start();
  state.currentSource = src;
  src.onended = () => { if (state.currentSource === src) state.currentSource = null; };
}

function extractPcm(audio) {
  // transformers RawAudio typically: { audio / data, sampling_rate / sr }
  if (!audio) throw new Error("合成结果为空");
  const data = audio.audio || audio.data || audio.waveform || (audio instanceof Float32Array ? audio : null);
  const sr = audio.sampling_rate || audio.sample_rate || audio.sr || 24000;
  if (!data || !data.length) throw new Error("合成结果没有音频数据");
  return { data, sr };
}

async function synthesize(text, voiceKey) {
  if (!state.ready || !state.tts) throw new Error("请先加载语音模型");
  const voiceId = state.samples.voices[voiceKey || state.voice].kokoro;
  const t0 = performance.now();
  const audio = await state.tts.generate(text, { voice: voiceId });
  const synthMs = performance.now() - t0;
  const { data, sr } = extractPcm(audio);
  const stats = audioStats(data, sr);
  const rtf = stats.audioSec > 0 ? synthMs / 1000 / stats.audioSec : Infinity;
  const result = { text, voice: voiceKey || state.voice, voiceId, synthMs, rtf, ...stats, data, sr };
  state.lastSynth = result;
  renderStatus();
  log("合成完成", {
    voice: voiceId,
    text: text.slice(0, 80),
    synthMs: Math.round(synthMs),
    audioSec: Number(stats.audioSec.toFixed(3)),
    rtf: Number(rtf.toFixed(3)),
    peak: Number(stats.peak.toFixed(3)),
    empty: stats.empty,
  });
  return result;
}

async function playSynth(text, voiceKey, timingEl) {
  try {
    if (!state.ready) await loadModel();
    if (!state.ready) return null;
    if (timingEl) timingEl.textContent = "正在合成…";
    const r = await synthesize(text, voiceKey);
    if (r.empty) {
      if (timingEl) timingEl.textContent = "合成结束，但音频是空的，请换一句再试或查看日志。";
      return r;
    }
    playBuffer(floatToAudioBuffer(r.data, r.sr));
    if (timingEl) {
      timingEl.textContent = `合成 ${fmtMs(r.synthMs)}，音频 ${r.audioSec.toFixed(2)} 秒，实时率 RTF ${r.rtf.toFixed(2)}（小于 1 表示比播放还快）`;
    }
    return r;
  } catch (err) {
    log("合成出错", String(err && err.message || err));
    if (timingEl) timingEl.textContent = "失败：" + (err && err.message || err);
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
  el.play().catch((err) => {
    if (timingEl) timingEl.textContent = "原录音播放失败：" + err.message;
  });
  if (timingEl) timingEl.textContent = "正在播放原录音（微软神经语音，预录 mp3）…";
  el.onended = () => { if (timingEl && state.currentAudioEl === el) timingEl.textContent = "原录音播放完毕。"; };
}

function voiceButtons() {
  const box = document.getElementById("voices");
  box.innerHTML = "";
  for (const [id, meta] of Object.entries(state.samples.voices)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "voice";
    b.dataset.voice = id;
    b.setAttribute("aria-pressed", id === state.voice ? "true" : "false");
    b.innerHTML = `${meta.label}<small>${meta.sub}</small>`;
    b.addEventListener("click", () => {
      state.voice = id;
      for (const x of box.querySelectorAll(".voice")) {
        x.setAttribute("aria-pressed", x.dataset.voice === id ? "true" : "false");
      }
    });
    box.appendChild(b);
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
  div.querySelector(".btn-synth").addEventListener("click", () => playSynth(synthText, state.voice, timing));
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

async function boot() {
  installFetchInterceptor();
  try {
    const res = await nativeFetch(new URL("./samples.json", import.meta.url));
    state.samples = await res.json();
  } catch (err) {
    setLoadMsg("无法读取 samples.json：" + err.message);
    return;
  }
  await refreshCacheInfo();
  renderStatus();
  voiceButtons();
  renderLists();
  document.getElementById("btn-load").addEventListener("click", () => loadModel());
  document.getElementById("btn-stop").addEventListener("click", () => { stopPlayback(); });
  document.getElementById("source").addEventListener("change", () => {
    modelSource = document.getElementById("source").value;
    log("模型来源改为", modelSource);
  });
  document.getElementById("btn-free").addEventListener("click", () => {
    const text = document.getElementById("free-text").value.trim();
    const timing = document.getElementById("free-timing");
    if (!text) { timing.textContent = "请先输入英文。"; return; }
    playSynth(text, state.voice, timing);
  });
  log("页面就绪", state.caps);

  window.__TTS_DEMO__ = {
    state,
    loadModel,
    synthesize,
    playSynth,
    refreshCacheInfo,
    detectCaps,
    fmtBytes,
    TOTAL_BUNDLE_BYTES,
  };

  const q = new URLSearchParams(location.search);
  if (q.has("autotest")) {
    log("autotest 模式启动");
    runAutotest().catch((err) => {
      window.__TTS_AUTOTEST__ = { ok: false, error: String(err && err.stack || err) };
      log("autotest 失败", String(err));
    });
  }
}

async function runAutotest() {
  const report = {
    ok: false,
    startedAt: new Date().toISOString(),
    caps: state.caps,
    userAgent: navigator.userAgent,
    results: [],
  };
  window.__TTS_AUTOTEST__ = report;
  await loadModel();
  report.loadMs = state.loadMs;
  report.device = state.device;
  report.ready = state.ready;
  if (!state.ready) {
    report.error = "model failed to load";
    return report;
  }
  const tests = [
    { kind: "word", voice: "us-f", text: "apple" },
    { kind: "word", voice: "us-m", text: "apple" },
    { kind: "word", voice: "uk-f", text: "apple" },
    { kind: "sentence", voice: "us-f", text: "An apple a day keeps the doctor away." },
    { kind: "sentence", voice: "uk-f", text: "It is important to study hard." },
    { kind: "paragraph", voice: "us-f", text: state.samples.article.text },
  ];
  for (const t of tests) {
    const r = await synthesize(t.text, t.voice);
    const { data, ...rest } = r;
    report.results.push({ ...t, ...rest, data: undefined, samples: rest.samples });
  }
  report.ok = report.results.every((r) => !r.empty && r.samples > 1000);
  report.finishedAt = new Date().toISOString();
  log("autotest 结束", { ok: report.ok, n: report.results.length });
  return report;
}

boot();
