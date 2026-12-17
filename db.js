import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DB_PATH = path.join(__dirname, "arizalar.db");
const BLOB_PATHNAME = "arizalar.json";
const MAX_BLOB_RETRIES = 10;

export const ALLOWED_HOLATLAR = ["yangi", "jarayonda", "mijoz", "rad"];

function isBlobEnabled() {
  const token = (process.env.BLOB_READ_WRITE_TOKEN || "").trim();
  const storeId = (process.env.BLOB_STORE_ID || "").trim();
  return Boolean(token || storeId);
}

function formatLocalTimestamp(date = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tashkent",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date);
}

/* ==================== Vercel Blob Storage ==================== */

async function readBlobStore() {
  const { get } = await import("@vercel/blob");
  const result = await get(BLOB_PATHNAME, { access: "private", useCache: false });

  if (!result || result.statusCode === 304 || !result.stream) {
    return {
      data: { nextId: 1, items: [] },
      etag: null
    };
  }

  const text = await new Response(result.stream).text();
  const parsed = text.trim() ? JSON.parse(text) : null;
  const items = Array.isArray(parsed?.items) ? parsed.items : [];
  const maxExistingId = items.reduce((max, item) => Math.max(max, Number(item?.id) || 0), 0);
  const nextId =
    Number.isInteger(parsed?.nextId) && parsed.nextId > maxExistingId
      ? parsed.nextId
      : maxExistingId + 1;

  return {
    data: { nextId, items },
    etag: result.blob.etag || null
  };
}

function isConcurrencyConflict(err, BlobPreconditionFailedError, hadEtag) {
  if (!err) return false;
  if (BlobPreconditionFailedError && err instanceof BlobPreconditionFailedError) {
    return true;
  }
  if (err.name === "BlobPreconditionFailedError") {
    return true;
  }
  // Concurrent first-time write when allowOverwrite: false was used
  if (!hadEtag && typeof err.message === "string" && /already exists|precondition/i.test(err.message)) {
    return true;
  }
  return false;
}

async function mutateBlobStore(mutator) {
  const { put, BlobPreconditionFailedError } = await import("@vercel/blob");

  for (let attempt = 1; attempt <= MAX_BLOB_RETRIES; attempt++) {
    const { data, etag } = await readBlobStore();
    const result = mutator(data);

    if (result && result.skipWrite) {
      return result.value;
    }

    const json = JSON.stringify(data);
    const putOptions = {
      access: "private",
      contentType: "application/json",
      addRandomSuffix: false
    };

    if (etag) {
      putOptions.ifMatch = etag;
    } else {
      putOptions.allowOverwrite = false;
    }

    try {
      await put(BLOB_PATHNAME, json, putOptions);
      return result ? result.value : undefined;
    } catch (err) {
      const conflict = isConcurrencyConflict(err, BlobPreconditionFailedError, Boolean(etag));
      if (!conflict || attempt === MAX_BLOB_RETRIES) {
        throw err;
      }
      const delayMs = 25 + Math.floor(Math.random() * 95);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/* ==================== Local SQLite Storage ==================== */

let sqliteContextPromise = null;

async function getSqliteContext() {
  if (!sqliteContextPromise) {
    sqliteContextPromise = (async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(DB_PATH);

      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS arizalar (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ism TEXT NOT NULL,
          telefon TEXT NOT NULL,
          xizmat TEXT NOT NULL,
          izoh TEXT NOT NULL DEFAULT '',
          holat TEXT NOT NULL DEFAULT 'yangi',
          yaratilgan TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        )
      `);

      return {
        db,
        insertArizaStmt: db.prepare(
          "INSERT INTO arizalar (ism, telefon, xizmat, izoh) VALUES (?, ?, ?, ?)"
        ),
        selectArizaByIdStmt: db.prepare(
          "SELECT id, ism, telefon, xizmat, izoh, holat, yaratilgan FROM arizalar WHERE id = ?"
        ),
        listArizalarStmt: db.prepare(`
          SELECT id, ism, telefon, xizmat, izoh, holat, yaratilgan
          FROM arizalar
          WHERE (? = '' OR holat = ?)
            AND (
              ? = ''
              OR lower(ism) LIKE ? ESCAPE '\\'
              OR lower(telefon) LIKE ? ESCAPE '\\'
              OR lower(xizmat) LIKE ? ESCAPE '\\'
              OR lower(izoh) LIKE ? ESCAPE '\\'
              OR CAST(id AS TEXT) LIKE ? ESCAPE '\\'
            )
          ORDER BY id DESC
        `),
        countByHolatStmt: db.prepare(
          "SELECT holat, COUNT(*) AS soni FROM arizalar GROUP BY holat"
        ),
        updateHolatStmt: db.prepare(
          "UPDATE arizalar SET holat = ? WHERE id = ?"
        ),
        deleteArizaStmt: db.prepare(
          "DELETE FROM arizalar WHERE id = ?"
        )
      };
    })();
  }
  return sqliteContextPromise;
}

/* ==================== Public Async Data API ==================== */

/**
 * Inserts a new consultation request and returns the saved row.
 */
export async function saqlashAriza({ ism, telefon, xizmat, izoh = "" }) {
  if (isBlobEnabled()) {
    return mutateBlobStore((store) => {
      const item = {
        id: store.nextId,
        ism,
        telefon,
        xizmat,
        izoh,
        holat: "yangi",
        yaratilgan: formatLocalTimestamp()
      };
      store.nextId += 1;
      store.items.push(item);
      return { value: item };
    });
  }

  const { insertArizaStmt, selectArizaByIdStmt } = await getSqliteContext();
  const result = insertArizaStmt.run(ism, telefon, xizmat, izoh);
  const id = Number(result.lastInsertRowid);
  return selectArizaByIdStmt.get(id);
}

/**
 * Lists applications filtered by optional search query and status, newest first.
 */
export async function listArizalar({ q = "", holat = "" } = {}) {
  const cleanHolat = ALLOWED_HOLATLAR.includes(holat) ? holat : "";
  const trimmedQ = typeof q === "string" ? q.trim().toLowerCase() : "";

  if (isBlobEnabled()) {
    const { data } = await readBlobStore();
    return data.items
      .filter((item) => {
        if (cleanHolat && item.holat !== cleanHolat) return false;
        if (!trimmedQ) return true;

        const haystacks = [
          String(item.id ?? ""),
          String(item.ism ?? ""),
          String(item.telefon ?? ""),
          String(item.xizmat ?? ""),
          String(item.izoh ?? "")
        ];
        return haystacks.some((val) => val.toLowerCase().includes(trimmedQ));
      })
      .sort((a, b) => Number(b.id) - Number(a.id));
  }

  const escapedQ = trimmedQ.replace(/[\\%_]/g, "\\$&");
  const pattern = `%${escapedQ}%`;
  const { listArizalarStmt } = await getSqliteContext();

  return listArizalarStmt.all(
    cleanHolat,
    cleanHolat,
    trimmedQ,
    pattern,
    pattern,
    pattern,
    pattern,
    pattern
  );
}

/**
 * Returns total and per-status counts of all applications.
 */
export async function getHolatCounts() {
  const counts = {
    jami: 0,
    yangi: 0,
    jarayonda: 0,
    mijoz: 0,
    rad: 0
  };

  if (isBlobEnabled()) {
    const { data } = await readBlobStore();
    for (const item of data.items) {
      counts.jami += 1;
      if (Object.hasOwn(counts, item.holat)) {
        counts[item.holat] += 1;
      }
    }
    return counts;
  }

  const { countByHolatStmt } = await getSqliteContext();
  for (const row of countByHolatStmt.all()) {
    const count = Number(row.soni) || 0;
    counts.jami += count;
    if (Object.hasOwn(counts, row.holat)) {
      counts[row.holat] = count;
    }
  }

  return counts;
}

/**
 * Updates the status of an application by ID and returns the updated row or null.
 */
export async function updateArizaHolat(id, holat) {
  if (!Number.isInteger(id) || id <= 0 || !ALLOWED_HOLATLAR.includes(holat)) {
    return null;
  }

  if (isBlobEnabled()) {
    return mutateBlobStore((store) => {
      const target = store.items.find((item) => Number(item.id) === id);
      if (!target) {
        return { skipWrite: true, value: null };
      }
      target.holat = holat;
      return { value: { ...target } };
    });
  }

  const { updateHolatStmt, selectArizaByIdStmt } = await getSqliteContext();
  const result = updateHolatStmt.run(holat, id);
  if (result.changes === 0) return null;
  return selectArizaByIdStmt.get(id);
}

/**
 * Deletes an application by ID and returns true if a row was removed.
 */
export async function deleteAriza(id) {
  if (!Number.isInteger(id) || id <= 0) {
    return false;
  }

  if (isBlobEnabled()) {
    return mutateBlobStore((store) => {
      const index = store.items.findIndex((item) => Number(item.id) === id);
      if (index === -1) {
        return { skipWrite: true, value: false };
      }
      store.items.splice(index, 1);
      return { value: true };
    });
  }

  const { deleteArizaStmt } = await getSqliteContext();
  const result = deleteArizaStmt.run(id);
  return result.changes > 0;
}
