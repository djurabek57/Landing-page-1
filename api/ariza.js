import https from "node:https";
import { saqlashAriza } from "../db.js";

const MAX_BODY_BYTES = 16 * 1024;
const LIMITS = {
  ismMin: 2,
  ismMax: 80,
  telefonMinChars: 7,
  telefonMaxChars: 25,
  telefonMinDigits: 9,
  telefonMaxDigits: 15,
  xizmatMin: 2,
  xizmatMax: 100,
  izohMax: 500
};

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "object") return req.body;
    if (typeof req.body === "string") {
      if (Buffer.byteLength(req.body, "utf8") > MAX_BODY_BYTES) {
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
    if (totalBytes > MAX_BODY_BYTES) {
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

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function validatePayload(body) {
  const ism = normalizeString(body.ism);
  const telefon = normalizeString(body.telefon);
  const xizmat = normalizeString(body.xizmat);
  const izoh = normalizeString(body.izoh);

  if (ism.length < LIMITS.ismMin || ism.length > LIMITS.ismMax) {
    return {
      ok: false,
      error: `Ism ${LIMITS.ismMin} dan ${LIMITS.ismMax} tagacha belgidan iborat bo'lishi kerak.`
    };
  }

  const telefonDigits = telefon.replace(/\D/g, "");
  const hasValidPhoneChars = /^[+\d\s\-()]+$/.test(telefon);
  if (
    telefon.length < LIMITS.telefonMinChars ||
    telefon.length > LIMITS.telefonMaxChars ||
    !hasValidPhoneChars ||
    telefonDigits.length < LIMITS.telefonMinDigits ||
    telefonDigits.length > LIMITS.telefonMaxDigits
  ) {
    return {
      ok: false,
      error: "Iltimos, to'g'ri telefon raqamini kiriting."
    };
  }

  if (xizmat.length < LIMITS.xizmatMin || xizmat.length > LIMITS.xizmatMax) {
    return {
      ok: false,
      error: "Iltimos, xizmat turini tanlang."
    };
  }

  if (izoh.length > LIMITS.izohMax) {
    return {
      ok: false,
      error: `Izoh ${LIMITS.izohMax} ta belgidan oshmasligi kerak.`
    };
  }

  return {
    ok: true,
    data: { ism, telefon, xizmat, izoh }
  };
}

function sendTelegramMessage(botToken, chatId, text) {
  const payload = JSON.stringify({
    chat_id: chatId,
    text
  });

  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: "api.telegram.org",
        path: `/bot${botToken}/sendMessage`,
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(payload)
        },
        timeout: 10000
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(raw);
            if (response.statusCode >= 200 && response.statusCode < 300 && parsed.ok) {
              resolve(parsed);
            } else {
              reject(new Error(`Telegram API status ${response.statusCode}`));
            }
          } catch {
            reject(new Error("Telegram API javobini o'qib bo'lmadi"));
          }
        });
      }
    );

    request.on("timeout", () => {
      request.destroy(new Error("Telegram API so'rovi vaqti tugadi"));
    });

    request.on("error", () => {
      reject(new Error("Telegram API bilan bog'lanishda xatolik"));
    });

    request.write(payload);
    request.end();
  });
}

/**
 * Validates, saves consultation requests to SQLite, and forwards them to Telegram.
 */
export default async function handler(req, res) {
  if (req.method !== "POST") {
    return sendJson(res, 405, {
      ok: false,
      error: "Faqat POST so'rovi qabul qilinadi."
    });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    const status = err && err.statusCode === 413 ? 413 : 400;
    const message =
      status === 413
        ? "So'rov hajmi belgilangan chegaradan katta."
        : "So'rov ma'lumotlari noto'g'ri formatda.";
    return sendJson(res, status, { ok: false, error: message });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return sendJson(res, 400, {
      ok: false,
      error: "So'rov ma'lumotlari noto'g'ri."
    });
  }

  // Honeypot anti-spam trap: silently succeed without notifying Telegram
  if (normalizeString(body.website).length > 0) {
    return sendJson(res, 200, {
      ok: true,
      message: "Arizangiz qabul qilindi."
    });
  }

  const validation = validatePayload(body);
  if (!validation.ok) {
    return sendJson(res, 400, {
      ok: false,
      error: validation.error
    });
  }

  const { ism, telefon, xizmat, izoh } = validation.data;

  let saved;
  try {
    saved = await saqlashAriza({ ism, telefon, xizmat, izoh });
  } catch (err) {
    console.error("Bazaga saqlash xatosi:", err.message);
    return sendJson(res, 500, {
      ok: false,
      error: "Arizani saqlashda xatolik yuz berdi. Birozdan so'ng qayta urinib ko'ring."
    });
  }

  const botToken = normalizeString(process.env.BOT_TOKEN);
  const chatId = normalizeString(process.env.CHAT_ID);

  if (!botToken || !chatId) {
    console.warn(
      `Ariza #${saved.id} bazaga saqlandi, lekin BOT_TOKEN yoki CHAT_ID sozlanmagan.`
    );
    return sendJson(res, 200, {
      ok: true,
      id: saved.id,
      message: "Arizangiz qabul qilindi va saqlandi."
    });
  }

  const telegramText = [
    `Yangi ariza #${saved.id}`,
    "",
    `Ism: ${ism}`,
    `Telefon: ${telefon}`,
    `Xizmat: ${xizmat}`,
    `Izoh: ${izoh || "Ko'rsatilmagan"}`
  ].join("\n");

  try {
    await sendTelegramMessage(botToken, chatId, telegramText);
    return sendJson(res, 200, {
      ok: true,
      id: saved.id,
      message: "Arizangiz muvaffaqiyatli yuborildi!"
    });
  } catch (err) {
    console.error(`Telegram yuborish xatosi (#${saved.id}):`, err.message);
    return sendJson(res, 200, {
      ok: true,
      id: saved.id,
      message: "Arizangiz qabul qilindi va saqlandi."
    });
  }
}
