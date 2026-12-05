/* 词阅听 tts-demo v2 worker: Kokoro + Piper, off the UI thread */
import { KokoroTTS, env as kokoroEnv } from "./vendor/kokoro.web.js";
import * as ort from "./vendor/piper-ort/ort.min.mjs";
import createPiperPhonemize from "./vendor/piper/piper_phonemize.js";

const LOCAL_MODEL_BASE = new URL("./models/Kokoro-82M-v1.0-ONNX/", import.meta.url).href;
const LOCAL_WASM_BASE = new URL("./vendor/", import.meta.url).href;
const LOCAL_VOICE_BASE = new URL("./models/Kokoro-82M-v1.0-ONNX/voices/", import.meta.url).href;
const PIPER_ORT_BASE = new URL("./vendor/piper-ort/", import.meta.url).href;
const PIPER_WASM = new URL("./vendor/piper/piper_phonemize.wasm", import.meta.url).href;
const PIPER_DATA = new URL("./vendor/piper/piper_phonemize.data", import.meta.url).href;
const PIPER_MODEL_BASE = new URL("./models/piper/", import.meta.url).href;

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const HF_PREFIXES = [
  "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/",
  "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/v1.0/",
  "https://hf.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/",
  "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231/",
];
const MODEL_PARTS = ["aa", "ab", "ac", "ad", "ae", "af"].map((s) => `model_quantized.onnx.part${s}`);

const PIPER_VOICES = {
  "us-f": { file: "en_US-amy-medium", label: "amy" },
  "us-m": { file: "en_US-ryan-medium", label: "ryan" },
  "uk-f": { file: "en_GB-alba-medium", label: "alba" },
};

const nativeFetch = self.fetch.bind(self);

function rewriteRemoteToLocal(url) {
  const clean = String(url).split("?")[0];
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
  for (const name of MODEL_PARTS) {
    const r = await nativeFetch(base + name);
    if (!r.ok) {
      if (!chunks.length) return null;
      break;
    }
    chunks.push(await r.arrayBuffer());
  }
  if (!chunks.length) return null;
  return new Response(new Blob(chunks), { headers: { "Content-Type": "application/octet-stream" } });
}

function installFetchInterceptor() {
  self.fetch = async (input, init) => {
    const raw = typeof input === "string" ? input : input && input.url;
    if (!raw) return nativeFetch(input, init);
    const local = rewriteRemoteToLocal(raw);
    const url = local || raw;
    let res = await nativeFetch(url, init);
    if (!res.ok && String(url).includes("model_quantized.onnx") && !String(url).includes(".part")) {
      const joined = await fetchModelParts(url);
      if (joined) return joined;
    }
    return res;
  };
}

function threadPlan(isolated, hw) {
  const cores = hw || 1;
  if (!isolated) return 1;
  return Math.min(4, Math.ceil(cores / 2));
}

function extractPcm(audio) {
  const data = audio.audio || audio.data || audio.waveform;
  const sr = audio.sampling_rate || audio.sample_rate || audio.sr || 24000;
  if (!data || !data.length) throw new Error("合成结果没有音频数据");
  return { data: data instanceof Float32Array ? data : new Float32Array(data), sr };
}

const state = {
  isolated: !!self.crossOriginIsolated,
  hw: self.navigator?.hardwareConcurrency || 1,
  threads: 1,
  kokoro: null,
  piperPhoneme: null,
  piperSessions: {},
  piperCfg: {},
};

installFetchInterceptor();
self.__KOKORO_VOICE_BASE = LOCAL_VOICE_BASE;
kokoroEnv.wasmPaths = LOCAL_WASM_BASE;

async function loadKokoro(devicePref) {
  if (state.kokoro) return { cached: true };
  const t0 = performance.now();
  const order = devicePref === "webgpu" ? ["webgpu", "wasm"] : ["wasm"];
  let lastErr;
  for (const dev of order) {
    try {
      const tts = await KokoroTTS.from_pretrained(MODEL_ID, {
        dtype: "q8",
        device: dev,
        progress_callback: (p) => {
          self.postMessage({ type: "progress", engine: "kokoro", payload: p });
        },
      });
      state.kokoro = { tts, device: dev, loadMs: performance.now() - t0 };
      return { device: dev, loadMs: state.kokoro.loadMs };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Kokoro 加载失败");
}

async function loadPiperPhonemize() {
  if (state.piperPhoneme) return;
  state.piperPhoneme = await createPiperPhonemize({
    print: (data) => {
      const cb = state._phonemeCb;
      state._phonemeCb = null;
      if (cb) {
        try { cb(null, JSON.parse(data)); }
        catch (e) { cb(e); }
      }
    },
    printErr: (message) => {
      const cb = state._phonemeCb;
      state._phonemeCb = null;
      if (cb) cb(new Error(String(message)));
    },
    locateFile: (url) => {
      if (url.endsWith(".wasm")) return PIPER_WASM;
      if (url.endsWith(".data")) return PIPER_DATA;
      return url;
    },
  });
}

async function loadPiperVoice(voiceKey) {
  const meta = PIPER_VOICES[voiceKey];
  if (!meta) throw new Error("未知音色 " + voiceKey);
  if (state.piperSessions[voiceKey]) return;
  const t0 = performance.now();
  const jsonUrl = PIPER_MODEL_BASE + meta.file + ".onnx.json";
  const onnxUrl = PIPER_MODEL_BASE + meta.file + ".onnx";
  self.postMessage({ type: "progress", engine: "piper", payload: { status: "loading", file: meta.file } });
  const cfg = await (await nativeFetch(jsonUrl)).json();
  const buf = await (await nativeFetch(onnxUrl)).arrayBuffer();
  const session = await ort.InferenceSession.create(buf, { executionProviders: ["wasm"] });
  state.piperCfg[voiceKey] = cfg;
  state.piperSessions[voiceKey] = session;
  return { loadMs: performance.now() - t0, file: meta.file };
}

async function initPiper() {
  const t0 = performance.now();
  state.threads = threadPlan(state.isolated, state.hw);
  ort.env.wasm.wasmPaths = PIPER_ORT_BASE;
  ort.env.wasm.numThreads = state.threads;
  await loadPiperPhonemize();
  return { loadMs: performance.now() - t0, device: "wasm" };
}

function phonemize(text, espeakVoice) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (state._phonemeCb) {
        state._phonemeCb = null;
        reject(new Error("音素转换超时"));
      }
    }, 20000);
    state._phonemeCb = (err, data) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(data);
    };
    try {
      state.piperPhoneme.callMain([
        "-l",
        espeakVoice,
        "--input",
        JSON.stringify([{ text }]),
        "--espeak_data",
        "/espeak-ng-data",
      ]);
    } catch (err) {
      clearTimeout(timer);
      state._phonemeCb = null;
      reject(err);
    }
  });
}

async function synthKokoro(text, voiceKey, speed) {
  if (!state.kokoro) throw new Error("Kokoro 尚未加载");
  const voiceId = { "us-f": "af_heart", "us-m": "am_michael", "uk-f": "bf_emma" }[voiceKey] || "af_heart";
  const t0 = performance.now();
  const audio = await state.kokoro.tts.generate(text, { voice: voiceId, speed: speed || 1 });
  const { data, sr } = extractPcm(audio);
  return { data, sr, synthMs: performance.now() - t0, voiceId };
}

async function synthPiper(text, voiceKey, speed) {
  if (!state.piperPhoneme) throw new Error("Piper 尚未加载");
  if (!state.piperSessions[voiceKey]) await loadPiperVoice(voiceKey);
  const cfg = state.piperCfg[voiceKey];
  const session = state.piperSessions[voiceKey];
  const t0 = performance.now();
  const ph = await phonemize(text, cfg.espeak.voice);
  const ids = ph.phoneme_ids;
  if (!ids || !ids.length) throw new Error("音素转换结果为空");
  const lengthScale = (cfg.inference?.length_scale || 1) / (speed || 1);
  const feeds = {
    input: new ort.Tensor("int64", BigInt64Array.from(ids.map((n) => BigInt(n))), [1, ids.length]),
    input_lengths: new ort.Tensor("int64", BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new ort.Tensor("float32", Float32Array.from([
      cfg.inference?.noise_scale ?? 0.667,
      lengthScale,
      cfg.inference?.noise_w ?? 0.8,
    ]), [3]),
  };
  const out = await session.run(feeds);
  const tensor = out.output || out.audio || Object.values(out)[0];
  const data = tensor.data instanceof Float32Array ? tensor.data : new Float32Array(tensor.data);
  const sr = cfg.audio?.sample_rate || 22050;
  return { data, sr, synthMs: performance.now() - t0, voiceId: PIPER_VOICES[voiceKey].label };
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  const { type, id } = msg;
  try {
    if (type === "info") {
      state.isolated = !!self.crossOriginIsolated;
      state.hw = self.navigator?.hardwareConcurrency || 1;
      state.threads = threadPlan(state.isolated, state.hw);
      self.postMessage({
        type: "info",
        isolated: state.isolated,
        hw: state.hw,
        threads: state.threads,
      });
      return;
    }
    if (type === "init") {
      const engines = msg.engines || [msg.engine || "kokoro"];
      state.isolated = !!self.crossOriginIsolated;
      state.hw = self.navigator?.hardwareConcurrency || 1;
      state.threads = threadPlan(state.isolated, state.hw);
      const result = { type: "ready", id, isolated: state.isolated, hw: state.hw, threads: state.threads, engines: {} };
      if (engines.includes("piper") || engines.includes("auto")) {
        result.engines.piper = await initPiper();
        if (msg.voice) await loadPiperVoice(msg.voice);
      }
      if (engines.includes("kokoro") || engines.includes("auto")) {
        result.engines.kokoro = await loadKokoro(msg.devicePref || "wasm");
      }
      self.postMessage(result);
      return;
    }
    if (type === "loadVoice") {
      if (msg.engine === "piper" || msg.engine === "auto") await loadPiperVoice(msg.voice);
      self.postMessage({ type: "voiceReady", id, voice: msg.voice });
      return;
    }
    if (type === "synth") {
      const engine = msg.engine === "piper" ? "piper" : "kokoro";
      const r = engine === "piper"
        ? await synthPiper(msg.text, msg.voice, msg.speed || 1)
        : await synthKokoro(msg.text, msg.voice, msg.speed || 1);
      const peak = r.data.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      self.postMessage({
        type: "audio",
        id,
        engine,
        voice: msg.voice,
        text: msg.text,
        sr: r.sr,
        data: r.data,
        synthMs: r.synthMs,
        audioSec: r.data.length / r.sr,
        peak,
        empty: peak < 1e-4,
        voiceId: r.voiceId,
        threads: state.threads,
        isolated: state.isolated,
      }, [r.data.buffer]);
      return;
    }
    throw new Error("未知消息 " + type);
  } catch (err) {
    self.postMessage({ type: "error", id, message: String(err && (err.message || err)), stack: err && err.stack });
  }
};
