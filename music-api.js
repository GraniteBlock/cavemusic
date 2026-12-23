const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const PORT = process.env.PORT || 3001;
const CACHE_DIR = "/tmp/cache";
const ID_RE = /^[A-Za-z0-9_-]{11}$/;

fs.mkdirSync(CACHE_DIR, { recursive: true });

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
}

http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  // 1) Keep-alive endpoint pinged by CaveOS Hub
  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }

  // 2) YouTube search endpoint
  if (url.pathname === "/search") {
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) return sendJson(res, 400, { results: [] });

    const proc = spawn("yt-dlp", [
      "--no-warnings",
      "--flat-playlist",
      "--dump-json",
      `ytsearch8:${q}`,
    ]);

    let out = "";
    proc.stdout.on("data", (chunk) => (out += chunk.toString()));
    proc.on("error", () => sendJson(res, 500, { results: [] }));
    proc.on("close", () => {
      const results = [];
      for (const line of out.split("\n")) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line);
          if (item.id && ID_RE.test(item.id)) {
            results.push({
              id: item.id,
              title: item.title || "Untitled",
              artist: item.uploader || item.channel || "YouTube",
              duration: Number(item.duration) || 0,
            });
          }
        } catch {}
      }
      sendJson(res, 200, { results });
    });
    return;
  }

  // 3) Convert YouTube audio -> 48kHz mono DFPWM (with /tmp caching)
  if (url.pathname === "/stream") {
    const id = (url.searchParams.get("id") || "").trim();
    if (!ID_RE.test(id)) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Invalid video id");
      return;
    }

    const cacheFile = path.join(CACHE_DIR, `${id}.dfpwm`);
    if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 0) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      fs.createReadStream(cacheFile).pipe(res);
      return;
    }

    const tmpFile = `${cacheFile}.${Date.now()}.tmp`;
    const fileOut = fs.createWriteStream(tmpFile);
    let finishedCleanly = false;

    const yt = spawn("yt-dlp", [
      "--no-warnings",
      "-f", "bestaudio",
      "-o", "-",
      `https://www.youtube.com/watch?v=${id}`,
    ]);

    const ff = spawn("ffmpeg", [
      "-loglevel", "error",
      "-i", "pipe:0",
      "-f", "dfpwm",
      "-ar", "48000",
      "-ac", "1",
      "pipe:1",
    ]);

    yt.stdout.pipe(ff.stdin);
    yt.stdout.on("error", () => {});
    ff.stdin.on("error", () => {});

    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    ff.stdout.pipe(res);
    ff.stdout.pipe(fileOut);

    const cleanup = () => {
      try { yt.kill("SIGKILL"); } catch {}
      try { ff.kill("SIGKILL"); } catch {}
      if (!finishedCleanly) {
        fileOut.destroy();
        fs.unlink(tmpFile, () => {});
      }
    };

    ff.on("close", (code) => {
      if (code === 0 && !res.destroyed) {
        finishedCleanly = true;
        fileOut.end(() => {
          fs.rename(tmpFile, cacheFile, () => {});
        });
      } else {
        cleanup();
      }
    });

    req.on("close", () => {
      if (!finishedCleanly) cleanup();
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
}).listen(PORT, "0.0.0.0", () => {
  console.log(`CaveMusic API listening on port ${PORT}`);
});