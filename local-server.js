import http from "node:http";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import arizaHandler from "./api/ariza.js";
import adminHandler from "./api/admin.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Loads key=value pairs from a local .env file without external dependencies.
 */
function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;

  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIndex = normalized.indexOf("=");
    if (eqIndex <= 0) continue;

    const key = normalized.slice(0, eqIndex).trim();
    let value = normalized.slice(eqIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnvFile(path.join(__dirname, ".env"));

const PORT = Number(process.env.PORT) || 3000;
const INDEX_PATH = path.join(__dirname, "index.html");

function sendServerError(res, message) {
  if (res.writableEnded) return;
  const body = JSON.stringify({ ok: false, error: message });
  res.writeHead(500, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  console.log(`${req.method} ${url.pathname}`);

  if (url.pathname === "/api/ariza") {
    try {
      await arizaHandler(req, res);
    } catch (err) {
      console.error("API xatosi:", err);
      sendServerError(res, "Ichki server xatosi yuz berdi.");
    }
    return;
  }

  if (
    url.pathname === "/admin" ||
    url.pathname === "/admin/" ||
    url.pathname === "/api/admin" ||
    url.pathname.startsWith("/api/admin/")
  ) {
    try {
      await adminHandler(req, res);
    } catch (err) {
      console.error("Admin API xatosi:", err);
      sendServerError(res, "Admin API so'rovini bajarishda xatolik yuz berdi.");
    }
    return;
  }

  if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/" || url.pathname === "/index.html")) {
    try {
      const html = await readFile(INDEX_PATH);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": html.length,
        "Cache-Control": "no-cache"
      });
      res.end(req.method === "HEAD" ? undefined : html);
    } catch {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("index.html faylini o'qib bo'lmadi.");
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Sahifa topilmadi");
});

server.listen(PORT, () => {
  console.log(`Balans Plus serveri ishga tushdi: http://localhost:${PORT}`);
});
