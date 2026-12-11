import { storage } from "@/lib/storage";
import { getRequestId, mobileError } from "@/lib/mobileResponse";

export async function GET(request, { params }) {
  const requestId = getRequestId(request);
  try {
    const { key: keySegments } = await params;
    const key = Array.isArray(keySegments) ? keySegments.join("/") : keySegments;

    if (!key || key.includes("..") || !key.startsWith("public/")) {
      return mobileError({
        code: "INVALID_PATH",
        message: "Invalid public media key.",
        status: 400,
        requestId,
      });
    }

    const item = await storage.getObject({ key });
    if (!item || item.isPrivate) {
      return mobileError({
        code: "OBJECT_NOT_FOUND",
        message: "Media asset not found.",
        status: 404,
        requestId,
      });
    }

    return new Response(item.buffer, {
      status: 200,
      headers: {
        "Content-Type": item.contentType || "image/jpeg",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Request-Id": requestId,
      },
    });
  } catch (error) {
    console.error("[mobile-media-public]", error);
    return mobileError({
      code: "INTERNAL_ERROR",
      message: "Failed to retrieve media.",
      status: 500,
      requestId,
    });
  }
}
