import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALLOWED_HOLATLAR,
  deleteAriza,
  getHolatCounts,
  listArizalar,
  updateArizaHolat
} from "../db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MAX_ADMIN_BODY_BYTES = 16 * 1024;

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(body);
}

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "object") return req.body;
    if (typeof req.body === "string") {
      if (Buffer.byteLength(req.body, "utf8") > MAX_ADMIN_BODY_BYTES) {
        const err = new Error("Payload too large");
        err.statusCode = 413;
        throw err;
      }
      return JSON.parse(req.body);
    }
  }

  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_ADMIN_BODY_BYTES) {
      const err = new Error("Payload too large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function safeEqualStrings(a, b) {
  const hashA = crypto.createHash("sha256").update(String(a), "utf8").digest();
  const hashB = crypto.createHash("sha256").update(String(b), "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function sendUnauthorized(res, isApi) {
  const authHeader = {
    "WWW-Authenticate": 'Basic realm="Balans Plus Admin", charset="UTF-8"'
  };
  if (isApi) {
    sendJson(
      res,
      401,
      { ok: false, error: "Kirish uchun admin login va parol talab qilinadi." },
      authHeader
    );
    return;
  }

  const message = "Kirish taqiqlangan. Admin login va parolni kiriting.";
  res.writeHead(401, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(message),
    "Cache-Control": "no-store",
    ...authHeader
  });
  res.end(message);
}

function requireAdminAuth(req, res, isApi) {
  const expectedPassword = (process.env.ADMIN_PAROL || "").trim();
  if (!expectedPassword) {
    const msg = "ADMIN_PAROL muhit o'zgaruvchisi sozlanmagan.";
    if (isApi) {
      sendJson(res, 503, { ok: false, error: msg });
    } else {
      res.writeHead(503, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(msg),
        "Cache-Control": "no-store"
      });
      res.end(msg);
    }
    return false;
  }

  const header = req.headers.authorization || "";
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (!match) {
    sendUnauthorized(res, isApi);
    return false;
  }

  let decoded = "";
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    sendUnauthorized(res, isApi);
    return false;
  }

  const sep = decoded.indexOf(":");
  if (sep < 0) {
    sendUnauthorized(res, isApi);
    return false;
  }

  const username = decoded.slice(0, sep);
  const password = decoded.slice(sep + 1);

  if (!safeEqualStrings(username, "admin") || !safeEqualStrings(password, expectedPassword)) {
    sendUnauthorized(res, isApi);
    return false;
  }

  return true;
}

function formatCsvCell(value, allowLeadingPlus = false) {
  let str = value === null || value === undefined ? "" : String(value);
  const dangerousStart = allowLeadingPlus ? /^[=\-@\t\r]/ : /^[=+\-@\t\r]/;
  if (dangerousStart.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildArizalarCsv(rows) {
  const header = ["ID", "Ism", "Telefon", "Xizmat", "Izoh", "Holat", "Yaratilgan"].join(",");
  const lines = rows.map((row) =>
    [
      formatCsvCell(row.id),
      formatCsvCell(row.ism),
      formatCsvCell(row.telefon, true),
      formatCsvCell(row.xizmat),
      formatCsvCell(row.izoh),
      formatCsvCell(row.holat),
      formatCsvCell(row.yaratilgan)
    ].join(",")
  );
  return `\uFEFF${[header, ...lines].join("\r\n")}`;
}

async function readAdminHtml() {
  const candidates = [
    path.join(process.cwd(), "admin.html"),
    path.join(__dirname, "..", "admin.html")
  ];
  for (const filePath of candidates) {
    try {
      return await readFile(filePath);
    } catch {
      // Try next location
    }
  }
  throw new Error("admin.html not found");
}

/**
 * Handles /admin page serving and /api/admin/* endpoints with Basic Auth protection.
 */
export default async function handler(req, res) {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;
  const routeParam = url.searchParams.get("route") || "";

  const isAdminPage =
    routeParam === "page" || pathname === "/admin" || pathname === "/admin/";

  if (isAdminPage) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return sendJson(res, 405, { ok: false, error: "Metod ruxsat etilmagan." });
    }
    if (!requireAdminAuth(req, res, false)) return;

    try {
      const html = await readAdminHtml();
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": html.length,
        "Cache-Control": "no-store"
      });
      res.end(req.method === "HEAD" ? undefined : html);
    } catch {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("admin.html faylini o'qib bo'lmadi.");
    }
    return;
  }

  if (!requireAdminAuth(req, res, true)) return;

  if (req.method === "GET" && (routeParam === "arizalar" || pathname === "/api/admin/arizalar")) {
    const q = url.searchParams.get("q") || "";
    const holat = url.searchParams.get("holat") || "";
    const [arizalar, sonlar] = await Promise.all([
      listArizalar({ q, holat }),
      getHolatCounts()
    ]);
    return sendJson(res, 200, { ok: true, arizalar, sonlar });
  }

  if (req.method === "GET" && (routeParam === "csv" || pathname === "/api/admin/csv")) {
    const q = url.searchParams.get("q") || "";
    const holat = url.searchParams.get("holat") || "";
    const rows = await listArizalar({ q, holat });
    const csv = buildArizalarCsv(rows);
    const buffer = Buffer.from(csv, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="arizalar.csv"',
      "Content-Length": buffer.length,
      "Cache-Control": "no-store"
    });
    res.end(buffer);
    return;
  }

  const holatPathMatch = /^\/api\/admin\/arizalar\/(\d+)\/holat$/.exec(pathname);
  if (req.method === "PATCH" && (routeParam === "holat" || holatPathMatch)) {
    const rawId = routeParam === "holat" ? url.searchParams.get("id") : holatPathMatch[1];
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) {
      return sendJson(res, 400, { ok: false, error: "Noto'g'ri ariza ID." });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = err && err.statusCode === 413 ? 413 : 400;
      return sendJson(res, status, { ok: false, error: "So'rov ma'lumotlari noto'g'ri." });
    }

    const holat = typeof body.holat === "string" ? body.holat.trim() : "";
    if (!ALLOWED_HOLATLAR.includes(holat)) {
      return sendJson(res, 400, { ok: false, error: "Noto'g'ri holat qiymati." });
    }

    const updated = await updateArizaHolat(id, holat);
    if (!updated) {
      return sendJson(res, 404, { ok: false, error: "Ariza topilmadi." });
    }

    const sonlar = await getHolatCounts();
    return sendJson(res, 200, { ok: true, ariza: updated, sonlar });
  }

  const deletePathMatch = /^\/api\/admin\/arizalar\/(\d+)$/.exec(pathname);
  if (req.method === "DELETE" && (routeParam === "ariza" || deletePathMatch)) {
    const rawId = routeParam === "ariza" ? url.searchParams.get("id") : deletePathMatch[1];
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) {
      return sendJson(res, 400, { ok: false, error: "Noto'g'ri ariza ID." });
    }

    const deleted = await deleteAriza(id);
    if (!deleted) {
      return sendJson(res, 404, { ok: false, error: "Ariza topilmadi." });
    }

    const sonlar = await getHolatCounts();
    return sendJson(res, 200, { ok: true, sonlar });
  }

  return sendJson(res, 404, { ok: false, error: "Admin API yo'li topilmadi." });
}
