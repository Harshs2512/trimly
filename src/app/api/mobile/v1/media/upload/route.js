import {
  sniffImageMimeType,
  stripExifFromJpeg,
  scanForMalware,
  storage,
} from "@/lib/storage";
import { getMobileSession } from "@/lib/mobileAuth";
import { getRequestId, mobileError, mobileSuccess } from "@/lib/mobileResponse";

export async function PUT(request) {
  return handleUpload(request);
}

export async function POST(request) {
  return handleUpload(request);
}

async function handleUpload(request) {
  const requestId = getRequestId(request);
  try {
    const { searchParams } = new URL(request.url);
    const key = searchParams.get("key");
    const token = searchParams.get("token");
    if (!key || key.includes("..") || key.startsWith("/")) {
      return mobileError({
        code: "VALIDATION_ERROR",
        message: "Missing or invalid object key.",
        status: 400,
        requestId,
      });
    }

    const tokenVerification = storage.verifyUploadToken({ key, token });
    if (!tokenVerification.valid) {
      return mobileError({
        code: "UNAUTHORIZED_UPLOAD",
        message: tokenVerification.reason || "Invalid or expired upload token.",
        status: 401,
        requestId,
      });
    }

    const { userId: tokenUserId, contentType: expectedContentType, maxSize } = tokenVerification.data;

    // Enforce key ownership and optional caller session check
    if (request.headers.get("authorization")?.startsWith("Bearer ")) {
      const auth = await getMobileSession(request);
      if (!auth.session) {
        return mobileError({
          code: auth.error.code,
          message: auth.error.message,
          status: auth.error.status,
          requestId,
        });
      }
      if (tokenUserId && String(auth.session.user.id) !== String(tokenUserId)) {
        return mobileError({
          code: "FORBIDDEN",
          message: "You are not authorized to upload to this key.",
          status: 403,
          requestId,
        });
      }
    }

    if (tokenUserId && !key.includes(`/${tokenUserId}/`)) {
      return mobileError({
        code: "FORBIDDEN",
        message: "Object key does not match owner scope.",
        status: 403,
        requestId,
      });
    }

    const rawBuffer = Buffer.from(await request.arrayBuffer());
    if (rawBuffer.length === 0) {
      return mobileError({
        code: "EMPTY_FILE",
        message: "Uploaded file cannot be empty.",
        status: 400,
        requestId,
      });
    }

    const effectiveMaxSize = Math.min(Number(maxSize) || 5 * 1024 * 1024, 5 * 1024 * 1024);
    if (rawBuffer.length > effectiveMaxSize) {
      return mobileError({
        code: "FILE_TOO_LARGE",
        message: "File exceeds allowed upload size limit.",
        status: 400,
        requestId,
      });
    }

    // 1. Magic byte sniffing & content-type match against signed URL
    const mimeType = sniffImageMimeType(rawBuffer);
    if (!mimeType || (expectedContentType && mimeType !== expectedContentType)) {
      return mobileError({
        code: "INVALID_MIME_TYPE",
        message: "File does not match expected image format (JPEG, PNG, or WebP).",
        status: 400,
        requestId,
      });
    }

    // 2. Malware scan hook
    const scan = await scanForMalware(rawBuffer);
    if (!scan.safe) {
      return mobileError({
        code: "MALWARE_DETECTED",
        message: "File failed security scan.",
        status: 400,
        requestId,
      });
    }

    // 3. Strip EXIF / GPS metadata if JPEG
    let processedBuffer = rawBuffer;
    if (mimeType === "image/jpeg") {
      processedBuffer = stripExifFromJpeg(rawBuffer);
    }

    const isPrivate = key.startsWith("private/");
    const result = await storage.putObject({
      key,
      buffer: processedBuffer,
      contentType: mimeType,
      isPrivate,
    });

    return mobileSuccess(result, { status: 200, requestId });
  } catch (error) {
    console.error("[mobile-media-upload]", error);
    return mobileError({
      code: "INTERNAL_ERROR",
      message: "Failed to upload media.",
      status: 500,
      requestId,
    });
  }
}
