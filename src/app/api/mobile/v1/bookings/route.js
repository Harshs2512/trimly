import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";
import { getMobileSession } from "@/lib/mobileAuth";
import { bookingCreateSchema } from "@/lib/validations";
import { enforceMobileRateLimit } from "@/lib/rateLimit";
import { enforceDeviceAttestation } from "@/lib/attestation";
import {
  canonicalBarberId,
  expirePendingBookings,
  getReservationKeys,
  getService,
  hasBookingConflict,
  legacyBarberIdentifiers,
  resolveBarber,
  validateBookingWindow,
  zonedDateTimeToUtc,
} from "@/lib/booking";
import { updateBarberWaitingTime } from "@/lib/waitingTime";
import { createNotification } from "@/lib/notifications";
import { checkIdempotency, saveIdempotency } from "@/lib/idempotency";
import {
  enforceAppVersion,
  getMobileClientIp,
  getRequestId,
  mobileError,
  mobileSuccess,
  serializeBooking,
} from "@/lib/mobileResponse";

export async function POST(request) {
  const versionError = enforceAppVersion(request);
  if (versionError) return versionError;

  const requestId = getRequestId(request);
  try {
    const auth = await getMobileSession(request);
    if (!auth.session) {
      return auth.error;
    }

    const userId = auth.session.user.id;
    const ip = getMobileClientIp(request);

    // Optional device attestation hook (feature flagged)
    const attestationError = await enforceDeviceAttestation(request, { action: "booking_create", requestId });
    if (attestationError) return attestationError;

    // Rate limiting for booking creation: per-user and per-IP
    const userRateLimitError = await enforceMobileRateLimit(
      `mobile:booking:create:user:${userId}`,
      15,
      15 * 60 * 1000,
      { requestId, message: "Too many booking attempts. Please wait a few minutes before trying again." }
    );
    if (userRateLimitError) return userRateLimitError;

    const ipRateLimitError = await enforceMobileRateLimit(
      `mobile:booking:create:ip:${ip}`,
      30,
      15 * 60 * 1000,
      { requestId, message: "Too many booking attempts from this network. Please wait a few minutes." }
    );
    if (ipRateLimitError) return ipRateLimitError;

    const db = await getDb();

    // Idempotency check
    const idempotencyKey = request.headers.get("idempotency-key");
    const rawBody = await request.text();
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return mobileError({
        code: "INVALID_JSON",
        message: "Invalid JSON request body.",
        status: 400,
        requestId,
      });
    }

    if (idempotencyKey) {
      const idemp = await checkIdempotency(db, {
        key: idempotencyKey,
        userId,
        bodyString: rawBody,
      });

      if (idemp.error) {
        return mobileError({
          code: idemp.error.code,
          message: idemp.error.message,
          status: idemp.mismatch ? 422 : 400,
          requestId,
        });
      }

      if (idemp.cached) {
        return new Response(JSON.stringify(idemp.responseBody), {
          status: idemp.statusCode,
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": requestId,
            "X-Idempotent-Replay": "true",
          },
        });
      }
    }

    const validation = bookingCreateSchema.safeParse(body);
    if (!validation.success) {
      return mobileError({
        code: "VALIDATION_ERROR",
        message: "Validation failed.",
        details: validation.error.flatten(),
        status: 400,
        requestId,
      });
    }

    const barber = await resolveBarber(db, validation.data.barberId);
    if (!barber || barber.deletedAt || barber.verificationStatus !== "verified") {
      return mobileError({
        code: "BARBER_NOT_FOUND",
        message: "Barber profile is not available for booking.",
        status: 404,
        requestId,
      });
    }

    const service = getService(barber, {
      serviceId: validation.data.serviceId,
      serviceName: validation.data.service,
    });
    if (!service) {
      return mobileError({
        code: "SERVICE_NOT_OFFERED",
        message: "Selected service is not offered by this barber.",
        status: 400,
        requestId,
      });
    }

    await expirePendingBookings(db, { barberId: { $in: legacyBarberIdentifiers(barber) } });

    const start = new Date(validation.data.timeSlot);
    const duration = service.duration;
    const end = new Date(start.getTime() + duration * 60000);
    const windowValidation = validateBookingWindow(barber, start, duration);
    if (!windowValidation.ok) {
      return mobileError({
        code: "INVALID_BOOKING_WINDOW",
        message: windowValidation.error,
        status: windowValidation.status,
        requestId,
      });
    }

    const conflict = await hasBookingConflict(db, {
      barber,
      userId,
      start,
      end,
    });
    if (conflict.conflict) {
      return mobileError({
        code: conflict.type === "user" ? "USER_CONFLICT" : "SLOT_TAKEN",
        message:
          conflict.type === "user"
            ? "You already have another appointment during this time."
            : "This time slot is no longer available.",
        status: 409,
        requestId,
      });
    }

    const barberId = canonicalBarberId(barber);
    const reservationKeys = getReservationKeys(start, end);
    const newBooking = {
      userId,
      customerName: auth.session.user.name || "Customer",
      barberId,
      barberName: barber.name,
      barberShopName: barber.shopName,
      serviceId: service.id || null,
      service: service.name,
      price: service.price,
      duration,
      timeSlot: start.toISOString(),
      endTime: end.toISOString(),
      reservationKeys,
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const insertResult = await db.collection("bookings").insertOne(newBooking);
    newBooking._id = insertResult.insertedId;

    await updateBarberWaitingTime(db, barberId);

    if (barber.userId) {
      await createNotification(db, {
        userId: barber.userId,
        type: "booking_created",
        message: `New booking request for ${service.name}.`,
        bookingId: insertResult.insertedId.toString(),
      });
    }

    const responseData = {
      booking: serializeBooking(newBooking),
      message: "Booking request sent. Awaiting barber confirmation.",
    };

    const successEnvelope = {
      data: responseData,
      requestId,
    };

    if (idempotencyKey) {
      const crypto = await import("crypto");
      const bodyHash = crypto.createHash("sha256").update(rawBody).digest("hex");
      await saveIdempotency(db, {
        key: idempotencyKey,
        userId,
        bodyHash,
        statusCode: 201,
        responseBody: successEnvelope,
      });
    }

    return mobileSuccess(responseData, {
      status: 201,
      requestId,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return mobileError({
        code: "SLOT_TAKEN",
        message: "This time slot was just taken by another booking. Please choose a different time.",
        status: 409,
        requestId,
      });
    }
    console.error("[mobile-bookings-create]", error);
    return mobileError({
      code: "INTERNAL_ERROR",
      message: "An error occurred while creating your booking.",
      status: 500,
      requestId,
    });
  }
}

export async function GET(request) {
  const versionError = enforceAppVersion(request);
  if (versionError) return versionError;

  const requestId = getRequestId(request);
  try {
    const auth = await getMobileSession(request);
    if (!auth.session) {
      return auth.error;
    }

    const { searchParams } = new URL(request.url);
    const status = searchParams.get("status")?.trim();
    const date = searchParams.get("date")?.trim();
    const roleParam = searchParams.get("role") || searchParams.get("as");
    const cursor = searchParams.get("cursor");
    const limit = Math.min(Math.max(parseInt(searchParams.get("limit") || "20", 10), 1), 50);

    const db = await getDb();
    const query = {};

    if (auth.session.user.role === "barber" && roleParam !== "customer") {
      const barber = await db
        .collection("barbers")
        .findOne({ userId: auth.session.user.id, deletedAt: { $exists: false } });
      if (!barber) {
        return mobileSuccess({ items: [], nextCursor: null, count: 0 }, { requestId });
      }
      query.barberId = { $in: legacyBarberIdentifiers(barber) };
    } else {
      const currentUserId = auth.session.user.id;
      const userQueries = [currentUserId];
      if (ObjectId.isValid(currentUserId)) {
        userQueries.push(new ObjectId(currentUserId));
      }
      query.userId = { $in: userQueries };
    }

    if (status) {
      const nowISO = new Date().toISOString();
      if (status === "upcoming") {
        query.$or = [
          { status: "pending" },
          { status: "confirmed", timeSlot: { $gte: nowISO } },
        ];
      } else if (status === "past") {
        query.$or = [
          { status: { $in: ["completed", "cancelled", "declined", "expired", "no_show", "no-show"] } },
          { status: "confirmed", timeSlot: { $lt: nowISO } },
        ];
      } else {
        query.status = status;
      }
    }

    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const [y, m, d] = date.split("-").map(Number);
      const dayStart = zonedDateTimeToUtc(date, "00:00", "Asia/Kolkata");
      const nextDateStr = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
      const dayEnd = zonedDateTimeToUtc(nextDateStr, "00:00", "Asia/Kolkata");
      query.timeSlot = {
        ...(query.timeSlot && typeof query.timeSlot === "object" ? query.timeSlot : {}),
        $gte: dayStart.toISOString(),
        $lt: dayEnd.toISOString(),
      };
    }

    if (cursor && ObjectId.isValid(cursor)) {
      query._id = { $lt: new ObjectId(cursor) };
    }

    const bookings = await db
      .collection("bookings")
      .find(query)
      .sort({ _id: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = bookings.length > limit;
    const rawList = hasMore ? bookings.slice(0, limit) : bookings;
    const barberIds = [...new Set(rawList.map((b) => b.barberId).filter(Boolean).map(String))];
    const objectBarberIds = barberIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
    const barbers = barberIds.length
      ? await db
          .collection("barbers")
          .find(
            {
              $or: [
                ...(objectBarberIds.length ? [{ _id: { $in: objectBarberIds } }] : []),
                { userId: { $in: barberIds } },
              ],
            },
            { projection: { name: 1, shopName: 1, avatar: 1, address: 1, userId: 1 } }
          )
          .toArray()
      : [];

    const barberMap = new Map();
    for (const b of barbers) {
      barberMap.set(b._id.toString(), b);
      if (b.userId) barberMap.set(String(b.userId), b);
    }

    const bookingIds = rawList.map((b) => b._id.toString());
    const existingReviews = bookingIds.length
      ? await db
          .collection("reviews")
          .find({ bookingId: { $in: bookingIds }, deletedAt: { $exists: false } }, { projection: { bookingId: 1 } })
          .toArray()
      : [];
    const reviewedSet = new Set(existingReviews.map((r) => String(r.bookingId)));

    const items = rawList.map((booking) => {
      const bInfo = barberMap.get(String(booking.barberId));
      const enriched = {
        ...booking,
        barberName: booking.barberName || bInfo?.name || bInfo?.shopName || "Barber",
        barberShopName: booking.barberShopName || bInfo?.shopName,
        barberAvatar: booking.barberAvatar || bInfo?.avatar || null,
        barberAddress: booking.barberAddress || bInfo?.address,
        hasReview: reviewedSet.has(booking._id.toString()),
      };
      return serializeBooking(enriched);
    });
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].id : null;

    return mobileSuccess(
      {
        items,
        nextCursor,
        count: items.length,
      },
      { requestId }
    );
  } catch (error) {
    console.error("[mobile-bookings-list]", error);
    return mobileError({
      code: "INTERNAL_ERROR",
      message: "Failed to fetch bookings.",
      status: 500,
      requestId,
    });
  }
}
