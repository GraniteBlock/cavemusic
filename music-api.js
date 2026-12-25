const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const PORT = process.env.PORT || 3001;
const CACHE_DIR = "/tmp/cache";
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const COOKIE_FILE = "/tmp/yt-cookies.txt";
const POT_URL = "http://127.0.0.1:4416";

fs.mkdirSync(CACHE_DIR, { recursive: true });

// Start local PO Token provider (bgutil) inside the same container
if (fs.existsSync("/opt/bgutil/build/main.js")) {
  const pot = spawn("node", ["/opt/bgutil/build/main.js", "--host", "127.0.0.1", "--port", "4416"], {
    stdio: "inherit",
  });
  pot.on("error", (e) => console.error("[bgutil] spawn error:", e.message));
  pot.on("exit", (code) => console.error("[bgutil] exited with code", code));
  console.log("Started bgutil PO token provider on", POT_URL);
}

// Optional: YT_COOKIES env var on Render
if (process.env.YT_COOKIES && process.env.YT_COOKIES.trim()) {
  fs.writeFileSync(COOKIE_FILE, process.env.YT_COOKIES, "utf8");
  console.log("Loaded YT_COOKIES from environment");
}

function getYtBaseArgs(overrideClient) {
  const args = [
    "--no-playlist",
    "--no-warnings",
    "--js-runtimes", "node",
    "--extractor-args", `youtubepot-bgutilhttp:base_url=${POT_URL}`,
  ];
  if (overrideClient && overrideClient.trim()) {
    args.push("--extractor-args", `youtube:player_client=${overrideClient.trim()}`);
  }
  if (fs.existsSync(COOKIE_FILE)) {
    args.push("--cookies", COOKIE_FILE);
  }
  return args;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
}

http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }

  // Diagnostic endpoint: /debug?id=aBkTkxKDduc (&client=mweb optional)
  if (url.pathname === "/debug") {
    const id = (url.searchParams.get("id") || "aBkTkxKDduc").trim();
    const client = url.searchParams.get("client") || "";
    if (!ID_RE.test(id)) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Invalid video id");
      return;
    }
    const args = ["-v", ...getYtBaseArgs(client), "-F", `https://www.youtube.com/watch?v=${id}`];
    const proc = spawn("yt-dlp", args);
    let out = "";
    let err = "";
    proc.stdout.on("data", (c) => (out += c.toString()));
    proc.stderr.on("data", (c) => (err += c.toString()));
    proc.on("close", (code) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`EXIT: ${code}\nARGS: ${args.join(" ")}\n\n--- STDERR ---\n${err}\n--- STDOUT ---\n${out}`);
    });
    return;
  }

  if (url.pathname === "/search") {
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) return sendJson(res, 400, { results: [] });

    const proc = spawn("yt-dlp", [
      "--no-warnings",
      "--flat-playlist",
      "--dump-json",
      "--js-runtimes", "node",
      `ytsearch8:${q}`,
    ]);

    let out = "";
    let err = "";
    proc.stdout.on("data", (chunk) => (out += chunk.toString()));
    proc.stderr.on("data", (chunk) => (err += chunk.toString()));
    proc.on("error", (e) => {
      console.error("[search] spawn error:", e.message);
      sendJson(res, 500, { results: [] });
    });
    proc.on("close", (code) => {
      if (code !== 0) console.error(`[search] exit=${code} q=${q} stderr=${err.trim()}`);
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

  if (url.pathname === "/stream") {
    const id = (url.searchParams.get("id") || "").trim();
    if (!ID_RE.test(id)) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Invalid video id");
      return;
    }

    const cacheFile = path.join(CACHE_DIR, `${id}.dfpwm`);
    if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 0) {
      console.log(`[stream] cache hit ${id}`);
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      fs.createReadStream(cacheFile).pipe(res);
      return;
    }

    console.log(`[stream] start ${id}`);
    const tmpFile = `${cacheFile}.${Date.now()}.tmp`;
    const fileOut = fs.createWriteStream(tmpFile);
    let finishedCleanly = false;
    let headersSent = false;
    let bytesOut = 0;
    let ytErr = "";
    let ffErr = "";

    const yt = spawn("yt-dlp", [
      ...getYtBaseArgs(),
      "-f", "bestaudio/best",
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

    yt.stderr.on("data", (c) => {
      ytErr += c.toString();
      if (ytErr.length > 4000) ytErr = ytErr.slice(-4000);
    });
    ff.stderr.on("data", (c) => {
      ffErr += c.toString();
      if (ffErr.length > 4000) ffErr = ffErr.slice(-4000);
    });

    yt.stdout.pipe(ff.stdin);
    yt.stdout.on("error", () => {});
    ff.stdin.on("error", () => {});

    ff.stdout.on("data", (chunk) => {
      if (!headersSent) {
        headersSent = true;
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
      }
      bytesOut += chunk.length;
      if (!res.destroyed) res.write(chunk);
      fileOut.write(chunk);
    });

    const cleanup = () => {
      try { yt.kill("SIGKILL"); } catch {}
      try { ff.kill("SIGKILL"); } catch {}
      if (!finishedCleanly) {
        fileOut.destroy();
        fs.unlink(tmpFile, () => {});
      }
    };

    ff.on("close", (code) => {
      if (code === 0 && bytesOut > 0 && !res.destroyed) {
        finishedCleanly = true;
        console.log(`[stream] ok ${id} (${bytesOut} bytes)`);
        res.end();
        fileOut.end(() => {
          fs.rename(tmpFile, cacheFile, () => {});
        });
      } else {
        console.error(
          `[stream] FAIL ${id} ffCode=${code} bytes=${bytesOut}\n  yt-dlp: ${ytErr.trim()}\n  ffmpeg: ${ffErr.trim()}`
        );
        cleanup();
        if (!headersSent && !res.destroyed) {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end((ytErr || ffErr || "yt-dlp returned empty stream").trim().slice(0, 300));
        } else if (!res.destroyed) {
          res.end();
        }
      }
    });

    res.on("close", () => {
      if (!finishedCleanly && !res.writableEnded) cleanup();
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
}).listen(PORT, "0.0.0.0", () => {
  console.log(`CaveMusic API listening on port ${PORT}`);
});