import crypto from "crypto";
import { getFieldEncryptionKey } from "./env.js";

// In-memory media store for development and testing
const memoryMediaStore = new Map();

/**
 * Field-level AES-256-GCM encryption for sensitive fields (e.g. ID numbers).
 */
export function encryptField(plainText, keyHex = null) {
  if (!plainText) return plainText;
  const key = Buffer.from(keyHex || getFieldEncryptionKey(), "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

  let encrypted = cipher.update(String(plainText), "utf8", "hex");
  encrypted += cipher.final("hex");
  const authTag = cipher.getAuthTag().toString("hex");

  return `enc:v1:${iv.toString("hex")}:${authTag}:${encrypted}`;
}

/**
 * Field-level AES-256-GCM decryption.
 */
export function decryptField(encryptedText, keyHex = null) {
  if (!encryptedText || typeof encryptedText !== "string" || !encryptedText.startsWith("enc:v1:")) {
    return encryptedText;
  }

  const parts = encryptedText.split(":");
  if (parts.length !== 5) return encryptedText;

  const [, , ivHex, authTagHex, cipherHex] = parts;
  const key = Buffer.from(keyHex || getFieldEncryptionKey(), "hex");
  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(authTagHex, "hex");

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(cipherHex, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

/**
 * Validates image buffer using magic byte inspection (preventing file spoofing).
 */
export function sniffImageMimeType(buffer) {
  if (!buffer || buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }

  // WebP: RIFF ... WEBP
  const riff = buffer.toString("ascii", 0, 4);
  const webp = buffer.toString("ascii", 8, 12);
  if (riff === "RIFF" && webp === "WEBP") {
    return "image/webp";
  }

  return null;
}

/**
 * Strips EXIF and GPS metadata from JPEG buffers.
 */
export function stripExifFromJpeg(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return buffer;
  }

  const chunks = [buffer.subarray(0, 2)]; // Keep SOI marker
  let pos = 2;

  while (pos < buffer.length) {
    if (buffer[pos] !== 0xff) break;
    const marker = buffer[pos + 1];

    // EOI (End of Image) or SOS (Start of Scan)
    if (marker === 0xd9 || marker === 0xda) {
      chunks.push(buffer.subarray(pos));
      break;
    }

    const length = buffer.readUInt16BE(pos + 2);
    // APP1 (EXIF / GPS) is 0xE1; APP2 is 0xE2
    if (marker === 0xe1) {
      // Skip APP1 EXIF segment
      pos += 2 + length;
    } else {
      chunks.push(buffer.subarray(pos, pos + 2 + length));
      pos += 2 + length;
    }
  }

  return Buffer.concat(chunks);
}

/**
 * Malware scan hook interface with default no-op pass.
 */
export async function scanForMalware(buffer) {
  // Plug in ClamAV / AWS GuardDuty / VirusTotal API here
  if (!buffer || buffer.length === 0) {
    return { safe: false, reason: "Empty file" };
  }
  return { safe: true };
}

/**
 * Cloud Storage Adapter: Supports S3/R2 or in-memory fallback.
 */
export class StorageService {
  constructor() {
    this.bucket = process.env.S3_BUCKET || "trimly-media";
    this.configuredCdnUrl = process.env.CDN_URL?.trim() ? process.env.CDN_URL.trim().replace(/\/$/, "") : null;
    this.cdnUrl = this.configuredCdnUrl || "https://media.trimly.app";
  }

  getPublicUrl(key) {
    if (this.configuredCdnUrl) {
      return `${this.configuredCdnUrl}/${key}`;
    }
    const safePath = String(key)
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return `/api/mobile/v1/media/public/${safePath}`;
  }

  /**
   * Generates a pre-signed HMAC-authenticated direct upload URL.
   */
  async getUploadUrl({ key, contentType, maxSize = 5 * 1024 * 1024, isPrivate = false, userId = null }) {
    const uploadId = crypto.randomUUID();
    const exp = Math.floor(Date.now() / 1000) + 900; // 15 minutes
    const payload = Buffer.from(
      JSON.stringify({ key, userId, contentType, maxSize, isPrivate, exp, uploadId }),
      "utf8"
    ).toString("base64url");
    const sig = crypto.createHmac("sha256", getFieldEncryptionKey()).update(payload).digest("hex");
    const token = `${payload}.${sig}`;

    return {
      uploadUrl: `/api/mobile/v1/media/upload?key=${encodeURIComponent(key)}&token=${encodeURIComponent(token)}`,
      objectKey: key,
      maxSizeBytes: maxSize,
      contentType,
      isPrivate,
      uploadId,
    };
  }

  /**
   * Verifies a signed upload token created by getUploadUrl.
   */
  verifyUploadToken({ key, token }) {
    if (!key || !token || typeof token !== "string") return { valid: false, reason: "Missing upload token" };
    const dotIdx = token.indexOf(".");
    if (dotIdx <= 0) return { valid: false, reason: "Malformed upload token" };

    const payload = token.slice(0, dotIdx);
    const sig = token.slice(dotIdx + 1);
    if (!/^[a-fA-F0-9]{64}$/.test(sig)) return { valid: false, reason: "Invalid upload signature" };

    const expected = crypto.createHmac("sha256", getFieldEncryptionKey()).update(payload).digest("hex");
    const sigBuf = Buffer.from(sig, "hex");
    const expBuf = Buffer.from(expected, "hex");
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { valid: false, reason: "Invalid upload signature" };
    }

    try {
      const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      const now = Math.floor(Date.now() / 1000);
      if (!data.exp || Number(data.exp) < now) return { valid: false, reason: "Upload URL expired" };
      if (data.key !== key) return { valid: false, reason: "Key mismatch" };
      return { valid: true, data };
    } catch {
      return { valid: false, reason: "Corrupted upload token" };
    }
  }

  /**
   * Saves uploaded object to persistent MongoDB collection (with in-memory cache fallback).
   */
  async putObject({ key, buffer, contentType, isPrivate = false }) {
    const doc = {
      key,
      buffer,
      contentType,
      isPrivate: Boolean(isPrivate),
      size: buffer.length,
      createdAt: new Date(),
    };
    memoryMediaStore.set(key, doc);

    if (process.env.MONGODB_URI) {
      try {
        const { getDb } = await import("./mongodb.js");
        const db = await getDb();
        await db.collection("media_objects").updateOne(
          { key },
          {
            $set: {
              key,
              data: buffer,
              contentType,
              isPrivate: Boolean(isPrivate),
              size: buffer.length,
              updatedAt: new Date(),
            },
            $setOnInsert: { createdAt: new Date() },
          },
          { upsert: true }
        );
      } catch (err) {
        console.warn("[storage] Mongo media persist fallback to memory:", err?.message || err);
      }
    }

    const publicUrl = isPrivate ? null : this.getPublicUrl(key);
    return { key, publicUrl, size: buffer.length };
  }

  /**
   * Retrieves an object from storage (memory cache -> MongoDB persistent store).
   */
  async getObject({ key }) {
    const cached = memoryMediaStore.get(key);
    if (cached) return cached;

    if (process.env.MONGODB_URI) {
      try {
        const { getDb } = await import("./mongodb.js");
        const db = await getDb();
        const found = await db.collection("media_objects").findOne({ key });
        if (found) {
          const rawBuf = Buffer.isBuffer(found.data)
            ? found.data
            : found.data?.buffer
            ? Buffer.from(found.data.buffer)
            : Buffer.from(found.data || []);
          const item = {
            buffer: rawBuf,
            contentType: found.contentType,
            isPrivate: Boolean(found.isPrivate),
            size: found.size || rawBuf.length,
            createdAt: found.createdAt,
          };
          memoryMediaStore.set(key, item);
          return item;
        }
      } catch (err) {
        console.warn("[storage] Mongo media read fallback:", err?.message || err);
      }
    }
    return null;
  }

  /**
   * Generates a short-lived signed download URL for private documents (e.g. ID documents for admins).
   */
  getSignedDownloadUrl({ key, expiresInSeconds = 300 }) {
    const expires = Math.floor(Date.now() / 1000) + expiresInSeconds;
    const hmac = crypto.createHmac("sha256", getFieldEncryptionKey());
    hmac.update(`${key}:${expires}`);
    const signature = hmac.digest("hex");

    return `/api/mobile/v1/media/private/${encodeURIComponent(key)}?exp=${expires}&sig=${signature}`;
  }

  /**
   * Verifies private document signature.
   */
  verifySignedDownloadUrl({ key, expires, signature }) {
    if (!key || !expires || !signature || !/^\d+$/.test(String(expires)) || !/^[a-fA-F0-9]{64}$/.test(String(signature))) {
      return false;
    }
    const now = Math.floor(Date.now() / 1000);
    if (parseInt(expires, 10) < now) return false;

    const hmac = crypto.createHmac("sha256", getFieldEncryptionKey());
    hmac.update(`${key}:${expires}`);
    const expected = hmac.digest("hex");
    const sigBuf = Buffer.from(signature, "hex");
    const expBuf = Buffer.from(expected, "hex");
    return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
  }
}

export const storage = new StorageService();
