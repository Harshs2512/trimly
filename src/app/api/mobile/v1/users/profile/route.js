import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";
import { getMobileSession } from "@/lib/mobileAuth";
import { profileUpdateSchema } from "@/lib/validations";
import {
  enforceAppVersion,
  getRequestId,
  mobileError,
  mobileSuccess,
  serializeUserProfile,
} from "@/lib/mobileResponse";

export async function GET(request) {
  const versionError = enforceAppVersion(request);
  if (versionError) return versionError;

  const requestId = getRequestId(request);
  try {
    const auth = await getMobileSession(request);
    if (!auth.session) {
      return mobileError({
        code: auth.error.code,
        message: auth.error.message,
        status: auth.error.status,
        requestId,
      });
    }

    const db = await getDb();
    const query = ObjectId.isValid(auth.session.user.id)
      ? { _id: new ObjectId(auth.session.user.id) }
      : { _id: auth.session.user.id };

    const user = await db.collection("users").findOne(query);
    if (!user) {
      return mobileError({
        code: "USER_NOT_FOUND",
        message: "User not found.",
        status: 404,
        requestId,
      });
    }

    return mobileSuccess(serializeUserProfile(user), { requestId });
  } catch (error) {
    console.error("[mobile-user-profile-get]", error);
    return mobileError({
      code: "INTERNAL_ERROR",
      message: "Failed to fetch profile.",
      status: 500,
      requestId,
    });
  }
}

export async function PATCH(request) {
  return handleUpdate(request);
}

export async function PUT(request) {
  return handleUpdate(request);
}

async function handleUpdate(request) {
  const versionError = enforceAppVersion(request);
  if (versionError) return versionError;

  const requestId = getRequestId(request);
  try {
    const auth = await getMobileSession(request);
    if (!auth.session) {
      return mobileError({
        code: auth.error.code,
        message: auth.error.message,
        status: auth.error.status,
        requestId,
      });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return mobileError({
        code: "INVALID_JSON",
        message: "Invalid JSON request body.",
        status: 400,
        requestId,
      });
    }

    const validation = profileUpdateSchema.safeParse(body);
    if (!validation.success) {
      return mobileError({
        code: "VALIDATION_ERROR",
        message: "Validation failed.",
        details: validation.error.flatten(),
        status: 400,
        requestId,
      });
    }

    // Protect against mass-assignment and avoid wiping omitted fields
    const updateDoc = {
      updatedAt: new Date(),
    };
    if (validation.data.name !== undefined) {
      updateDoc.name = validation.data.name;
    }

    const db = await getDb();
    const userIdStr = auth.session.user.id;
    const query = ObjectId.isValid(userIdStr)
      ? { _id: new ObjectId(userIdStr), active: { $ne: false } }
      : { _id: userIdStr, active: { $ne: false } };

    if (validation.data.phone !== undefined) {
      const trimmedPhone = validation.data.phone.trim();
      if (!trimmedPhone) {
        updateDoc.phone = null;
        updateDoc.phoneVerified = false;
      } else {
        const { normalizePhone } = await import("@/lib/phoneAuth");
        const normalizedPhone = normalizePhone(trimmedPhone);
        const existingPhoneOwner = await db.collection("users").findOne({
          phone: normalizedPhone,
          _id: { $ne: ObjectId.isValid(userIdStr) ? new ObjectId(userIdStr) : userIdStr },
          active: { $ne: false },
        });
        if (existingPhoneOwner) {
          return mobileError({
            code: "PHONE_ALREADY_IN_USE",
            message: "This phone number is already linked to another account.",
            status: 409,
            requestId,
          });
        }
        const current = await db.collection("users").findOne(query, { projection: { phone: 1 } });
        updateDoc.phone = normalizedPhone;
        if (current?.phone !== normalizedPhone) {
          updateDoc.phoneVerified = false;
        }
      }
    }

    const updateRes = await db.collection("users").updateOne(query, { $set: updateDoc });
    if (!updateRes.matchedCount) {
      return mobileError({
        code: "USER_NOT_FOUND",
        message: "User not found or account deactivated.",
        status: 404,
        requestId,
      });
    }

    const updated = await db.collection("users").findOne(query);
    return mobileSuccess(
      {
        user: serializeUserProfile(updated),
        message: "Profile updated successfully.",
      },
      { requestId }
    );
  } catch (error) {
    console.error("[mobile-user-profile-update]", error);
    return mobileError({
      code: "INTERNAL_ERROR",
      message: "Failed to update profile.",
      status: 500,
      requestId,
    });
  }
}
