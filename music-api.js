"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const PORT = Number(process.env.PORT || 3000);
const COOKIES_PATH = process.env.YT_COOKIES_PATH || "/tmp/yt-cookies.txt";
const BGUTIL_ENTRY = process.env.BGUTIL_ENTRY || "/opt/bgutil/build/main.js";
const BGUTIL_URL = process.env.BGUTIL_URL || "http://127.0.0.1:4416";

const FIRST_CHUNK = 32 * 1024;
const DEFAULT_CHUNK = 64 * 1024;
const MAX_CHUNK = 256 * 1024;
const MAX_CACHE_ITEMS = 25;
const MAX_CACHE_BYTES = 80 * 1024 * 1024;
const MAX_JOB_MS = 180 * 1000;
const FAILED_JOB_TTL_MS = 60 * 1000;
const COMPLETED_JOB_TTL_MS = 5 * 60 * 1000;
const SEARCH_TIMEOUT_MS = 35 * 1000;
const DEBUG_TIMEOUT_MS = 45 * 1000;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

// ============================================================
// Cookies & bgutil PO Token Server
// ============================================================

let hasCookies = false;
function writeCookiesIfPresent() {
  const raw = process.env.YT_COOKIES || "";
  if (!raw.trim()) {
    hasCookies = fs.existsSync(COOKIES_PATH) && fs.statSync(COOKIES_PATH).size > 0;
    return;
  }
  const normalized = raw.includes("\n") ? raw : raw.replace(/\\n/g, "\n");
  try {
    fs.writeFileSync(COOKIES_PATH, normalized, { encoding: "utf8", mode: 0o600 });
    hasCookies = true;
    console.log(`[cookies] wrote ${COOKIES_PATH} (${normalized.length} bytes)`);
  } catch (err) {
    console.error("[cookies] failed to write:", err.message);
  }
}

let bgutilProc = null;
let bgutilAvailable = false;
let shuttingDown = false;

function startBgutil() {
  if (!fs.existsSync(BGUTIL_ENTRY)) {
    console.log(`[bgutil] not found at ${BGUTIL_ENTRY}, skipping`);
    return;
  }
  bgutilAvailable = true;
  console.log(`[bgutil] starting ${BGUTIL_ENTRY}`);
  bgutilProc = spawn(process.execPath, [BGUTIL_ENTRY], {
    cwd: path.dirname(path.dirname(BGUTIL_ENTRY)),
    stdio: ["ignore", "pipe", "pipe"],
  });
  bgutilProc.stdout.on("data", (d) => {
    const line = String(d).trim();
    if (line) console.log(`[bgutil] ${line}`);
  });
  bgutilProc.stderr.on("data", (d) => {
    const line = String(d).trim();
    if (line) console.error(`[bgutil:err] ${line}`);
  });
  bgutilProc.on("exit", (code, sig) => {
    console.warn(`[bgutil] exited code=${code} sig=${sig}`);
    bgutilProc = null;
    if (!shuttingDown) {
      setTimeout(startBgutil, 3000);
    }
  });
}

function buildYtDlpBaseArgs() {
  const args = ["--no-playlist", "--no-warnings", "--js-runtimes", "node"];
  if (bgutilAvailable) {
    args.push("--extractor-args", `youtubepot-bgutilhttp:base_url=${BGUTIL_URL}`);
  }
  if (hasCookies && fs.existsSync(COOKIES_PATH)) {
    args.push("--cookies", COOKIES_PATH);
  }
  return args;
}

// ============================================================
// Bounded LRU Audio Cache & Progressive Jobs
// ============================================================

const cache = new Map(); // id -> Buffer (insertion order = LRU)
let cacheBytes = 0;

function cacheGet(id) {
  const buf = cache.get(id);
  if (!buf) return null;
  cache.delete(id);
  cache.set(id, buf);
  return buf;
}

function cacheSet(id, buf) {
  if (!buf || buf.length === 0) return;
  if (buf.length > MAX_CACHE_BYTES) return;
  const old = cache.get(id);
  if (old) {
    cacheBytes -= old.length;
    cache.delete(id);
  }
  while (cache.size >= MAX_CACHE_ITEMS || cacheBytes + buf.length > MAX_CACHE_BYTES) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    const oldestBuf = cache.get(oldestKey);
    cacheBytes -= oldestBuf ? oldestBuf.length : 0;
    cache.delete(oldestKey);
  }
  cache.set(id, buf);
  cacheBytes += buf.length;
}

// job = {
//   id, chunks: Buffer[], available: number, done: boolean,
//   error: string|null, fullBuf: Buffer|null, startedAt: number,
//   finishedAt: number|null, waiters: Function[], ytProc, ffProc, killTimer
// }
const jobs = new Map();

function notifyWaiters(job) {
  const list = job.waiters;
  job.waiters = [];
  for (const fn of list) {
    try {
      fn();
    } catch (_) {}
  }
}

function getSlice(job, offset, size) {
  const end = Math.min(job.available, offset + size);
  if (offset >= end) return Buffer.alloc(0);
  if (job.fullBuf) {
    return job.fullBuf.subarray(offset, end);
  }
  const parts = [];
  let pos = 0;
  for (let i = 0; i < job.chunks.length; i++) {
    const c = job.chunks[i];
    const cEnd = pos + c.length;
    if (cEnd > offset && pos < end) {
      const s = Math.max(0, offset - pos);
      const e = Math.min(c.length, end - pos);
      parts.push(c.subarray(s, e));
    }
    pos = cEnd;
    if (pos >= end) break;
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

function killProc(proc) {
  if (!proc || proc.killed) return;
  try {
    proc.kill("SIGKILL");
  } catch (_) {}
}

function startJob(id) {
  const job = {
    id,
    chunks: [],
    available: 0,
    done: false,
    error: null,
    fullBuf: null,
    startedAt: Date.now(),
    finishedAt: null,
    waiters: [],
    ytProc: null,
    ffProc: null,
    killTimer: null,
  };
  jobs.set(id, job);

  const ytUrl = `https://www.youtube.com/watch?v=${id}`;
  const ytArgs = [
    ...buildYtDlpBaseArgs(),
    "-f",
    "bestaudio/best",
    "-o",
    "-",
    ytUrl,
  ];
  const ffArgs = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    "pipe:0",
    "-f",
    "dfpwm",
    "-ar",
    "48000",
    "-ac",
    "1",
    "pipe:1",
  ];

  let ytErrBuf = "";
  let ffErrBuf = "";
  let finalized = false;

  const finalize = (errMsg) => {
    if (finalized) return;
    finalized = true;
    if (job.killTimer) {
      clearTimeout(job.killTimer);
      job.killTimer = null;
    }
    if (errMsg && job.available === 0) {
      job.error = errMsg;
    } else if (job.available === 0) {
      job.error = (ytErrBuf || ffErrBuf || "empty stream").trim().slice(0, 120);
    } else {
      job.fullBuf = Buffer.concat(job.chunks);
      job.chunks = [];
      cacheSet(id, job.fullBuf);
    }
    job.done = true;
    job.finishedAt = Date.now();
    job.ytProc = null;
    job.ffProc = null;
    console.log(
      `[job:${id}] done bytes=${job.available} ms=${job.finishedAt - job.startedAt} err=${job.error || "none"}`
    );
    notifyWaiters(job);
  };

  console.log(`[job:${id}] starting conversion`);
  const ytProc = spawn("yt-dlp", ytArgs, { stdio: ["ignore", "pipe", "pipe"] });
  const ffProc = spawn("ffmpeg", ffArgs, { stdio: ["pipe", "pipe", "pipe"] });
  job.ytProc = ytProc;
  job.ffProc = ffProc;

  job.killTimer = setTimeout(() => {
    console.warn(`[job:${id}] timeout after ${MAX_JOB_MS}ms`);
    killProc(ytProc);
    killProc(ffProc);
    finalize("conversion timed out");
  }, MAX_JOB_MS);

  ytProc.stdout.pipe(ffProc.stdin);
  ffProc.stdin.on("error", () => {});

  ytProc.stderr.on("data", (d) => {
    ytErrBuf = (ytErrBuf + String(d)).slice(-800);
  });
  ffProc.stderr.on("data", (d) => {
    ffErrBuf = (ffErrBuf + String(d)).slice(-800);
  });

  ytProc.on("error", (err) => {
    killProc(ffProc);
    finalize(`yt-dlp: ${err.message}`);
  });
  ffProc.on("error", (err) => {
    killProc(ytProc);
    finalize(`ffmpeg: ${err.message}`);
  });

  ytProc.on("close", (code) => {
    if (code !== 0 && job.available === 0) {
      const msg = (ytErrBuf || `yt-dlp exit ${code}`).trim().slice(0, 120);
      console.error(`[job:${id}] yt-dlp failed: ${msg}`);
    }
    try {
      ffProc.stdin.end();
    } catch (_) {}
  });

  ffProc.stdout.on("data", (chunk) => {
    if (!chunk || chunk.length === 0) return;
    job.chunks.push(chunk);
    job.available += chunk.length;
    notifyWaiters(job);
  });

  ffProc.on("close", (code) => {
    killProc(ytProc);
    if (code !== 0 && job.available === 0) {
      const msg = (ytErrBuf || ffErrBuf || `ffmpeg exit ${code}`).trim().slice(0, 120);
      finalize(msg);
    } else {
      finalize(null);
    }
  });

  return job;
}

function getOrStartJob(id) {
  let job = jobs.get(id);
  if (job) {
    if (job.done && job.error && job.available === 0) {
      if (Date.now() - (job.finishedAt || 0) < FAILED_JOB_TTL_MS) {
        return job;
      }
      jobs.delete(id);
      job = null;
    } else if (job.done && !job.error && !cache.has(id)) {
      jobs.delete(id);
      job = null;
    }
  }
  if (!job) {
    job = startJob(id);
  }
  return job;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    if (!job.done) continue;
    const ttl = job.error ? FAILED_JOB_TTL_MS : COMPLETED_JOB_TTL_MS;
    if (now - (job.finishedAt || now) > ttl) {
      jobs.delete(id);
    }
  }
}, 60 * 1000).unref();

// ============================================================
// HTTP Helpers
// ============================================================

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function parseUrl(req) {
  try {
    return new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  } catch {
    return new URL("http://localhost/");
  }
}

function validateId(raw) {
  const id = String(raw || "").trim();
  return VIDEO_ID_RE.test(id) ? id : null;
}

// ============================================================
// Route Handlers
// ============================================================

function handleHealth(_req, res) {
  res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": 2 });
  res.end("ok");
}

function handleSearch(urlObj, res) {
  const q = String(urlObj.searchParams.get("q") || "").trim();
  if (!q) return sendJson(res, 400, { error: "missing q", results: [] });

  const args = [
    ...buildYtDlpBaseArgs(),
    "--flat-playlist",
    "--dump-json",
    `ytsearch10:${q}`,
  ];

  let out = "";
  let errOut = "";
  let finished = false;
  const proc = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });

  const timer = setTimeout(() => {
    if (finished) return;
    finished = true;
    killProc(proc);
    sendJson(res, 504, { error: "search timed out", results: [] });
  }, SEARCH_TIMEOUT_MS);

  proc.stdout.on("data", (d) => {
    out += String(d);
  });
  proc.stderr.on("data", (d) => {
    errOut = (errOut + String(d)).slice(-800);
  });
  proc.on("error", (err) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    sendJson(res, 502, { error: err.message, results: [] });
  });
  proc.on("close", (code) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    const results = [];
    for (const line of out.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const j = JSON.parse(trimmed);
        if (j && j.id && VIDEO_ID_RE.test(String(j.id))) {
          results.push({
            id: String(j.id),
            title: String(j.title || j.id),
            artist: String(j.uploader || j.channel || ""),
            url: `https://www.youtube.com/watch?v=${j.id}`,
            duration: Number(j.duration) || undefined,
          });
        }
      } catch (_) {}
    }
    if (results.length === 0 && code !== 0) {
      return sendJson(res, 502, {
        error: errOut.trim().slice(0, 140) || `yt-dlp exit ${code}`,
        results: [],
      });
    }
    return sendJson(res, 200, { results });
  });
}

function handlePrepare(urlObj, res) {
  const id = validateId(urlObj.searchParams.get("id"));
  if (!id) return sendJson(res, 400, { status: "error", error: "invalid id" });

  const cached = cacheGet(id);
  if (cached && cached.length > 0) {
    return sendJson(res, 200, {
      status: "ready",
      id,
      size: cached.length,
      available: cached.length,
      done: true,
      chunkSize: DEFAULT_CHUNK,
    });
  }

  const job = getOrStartJob(id);
  if (job.available >= FIRST_CHUNK || (job.done && job.available > 0)) {
    return sendJson(res, 200, {
      status: "ready",
      id,
      size: job.done ? job.available : null,
      available: job.available,
      done: job.done,
      chunkSize: DEFAULT_CHUNK,
    });
  }
  if (job.done && job.error) {
    return sendJson(res, 200, { status: "error", id, error: job.error });
  }
  return sendJson(res, 200, {
    status: "preparing",
    id,
    available: job.available,
  });
}

function handleChunk(urlObj, res) {
  const id = validateId(urlObj.searchParams.get("id"));
  if (!id) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    return res.end("invalid id");
  }
  const offset = Math.max(0, parseInt(urlObj.searchParams.get("offset"), 10) || 0);
  const size = Math.max(
    16384,
    Math.min(MAX_CHUNK, parseInt(urlObj.searchParams.get("size"), 10) || DEFAULT_CHUNK)
  );

  const cached = cacheGet(id);
  if (cached) {
    const slice = cached.subarray(offset, Math.min(cached.length, offset + size));
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(slice.length),
      "X-Available": String(cached.length),
      "X-Total-Size": String(cached.length),
      "X-Offset": String(offset),
      "X-Done": "1",
      "X-EOF": offset + slice.length >= cached.length ? "1" : "0",
      "Cache-Control": "no-store",
    });
    return res.end(slice);
  }

  const job = jobs.get(id);
  if (!job) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("not prepared");
  }

  const slice = getSlice(job, offset, size);
  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-Length": String(slice.length),
    "X-Available": String(job.available),
    "X-Offset": String(offset),
    "X-Done": job.done ? "1" : "0",
    "X-EOF": job.done && offset + slice.length >= job.available ? "1" : "0",
    "Cache-Control": "no-store",
  };
  if (job.done && !job.error) {
    headers["X-Total-Size"] = String(job.available);
  }
  res.writeHead(200, headers);
  return res.end(slice);
}

function handleStream(urlObj, res) {
  const id = validateId(urlObj.searchParams.get("id"));
  if (!id) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    return res.end("invalid id");
  }

  const cached = cacheGet(id);
  if (cached) {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(cached.length),
      "Cache-Control": "no-store",
    });
    return res.end(cached);
  }

  const job = getOrStartJob(id);
  let closed = false;
  let headersSent = false;
  let offset = 0;

  res.on("close", () => {
    closed = true;
  });

  const pump = () => {
    if (closed) return;
    if (job.available > offset) {
      if (!headersSent) {
        headersSent = true;
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "no-store",
        });
      }
      const chunk = getSlice(job, offset, DEFAULT_CHUNK);
      if (chunk.length > 0) {
        offset += chunk.length;
        res.write(chunk);
      }
    }
    if (job.done && offset >= job.available) {
      if (!headersSent) {
        headersSent = true;
        res.writeHead(502, { "Content-Type": "text/plain" });
        return res.end(job.error || "empty stream");
      }
      return res.end();
    }
    job.waiters.push(pump);
  };

  pump();
}

function handleDebug(urlObj, res) {
  const id = validateId(urlObj.searchParams.get("id"));
  if (!id) return sendJson(res, 400, { error: "invalid id" });

  const args = [...buildYtDlpBaseArgs(), "-F", `https://www.youtube.com/watch?v=${id}`];
  let stdout = "";
  let stderr = "";
  let finished = false;
  const proc = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });

  const timer = setTimeout(() => {
    if (finished) return;
    finished = true;
    killProc(proc);
    sendJson(res, 504, { error: "debug timed out", stdout, stderr });
  }, DEBUG_TIMEOUT_MS);

  proc.stdout.on("data", (d) => {
    stdout += String(d);
  });
  proc.stderr.on("data", (d) => {
    stderr += String(d);
  });
  proc.on("close", (code) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    sendJson(res, 200, {
      exitCode: code,
      hasCookies,
      bgutilAvailable,
      cacheItems: cache.size,
      cacheMB: Number((cacheBytes / (1024 * 1024)).toFixed(2)),
      activeJobs: [...jobs.values()].filter((j) => !j.done).length,
      stdout: stdout.slice(0, 8000),
      stderr: stderr.slice(0, 4000),
    });
  });
}

// ============================================================
// Server Startup
// ============================================================

writeCookiesIfPresent();
startBgutil();

const server = http.createServer((req, res) => {
  const urlObj = parseUrl(req);
  const p = urlObj.pathname;

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain" });
    return res.end("method not allowed");
  }

  if (p === "/" || p === "/health") return handleHealth(req, res);
  if (p === "/search") return handleSearch(urlObj, res);
  if (p === "/prepare") return handlePrepare(urlObj, res);
  if (p === "/chunk") return handleChunk(urlObj, res);
  if (p === "/stream") return handleStream(urlObj, res);
  if (p === "/debug") return handleDebug(urlObj, res);

  res.writeHead(404, { "Content-Type": "text/plain" });
  return res.end("not found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[cavemusic] listening on 0.0.0.0:${PORT}`);
});

function shutdown() {
  shuttingDown = true;
  for (const job of jobs.values()) {
    killProc(job.ytProc);
    killProc(job.ffProc);
  }
  killProc(bgutilProc);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);