// src/utils/notificationRecipients.ts
// Shared recipient-resolution helpers for fan-out notifications.
// Extracted from order.controller.ts so background workers (e.g. the low-stock
// inventory check) can resolve recipients without importing from a controller.

import { Role, User } from "../models/mongoose";
import logger from "./logger";

export interface PrimaryAdminRecipient {
  id: string;
  username: string;
  email: string;
}

/**
 * Returns the single designated Primary Admin recipient for customer order notifications.
 * Strictly restricted to role === "ADMIN" and isPrimaryAdmin === true.
 * Never falls back to Super Admin, ordinary Admins, Staff, Customer, or EMAIL_USER.
 * If no eligible Primary Admin exists or the account has no valid email address,
 * logs a structured warning and returns null without interrupting order processing.
 */
export const getPrimaryAdminRecipient = async (
  orderId?: string,
): Promise<PrimaryAdminRecipient | null> => {
  const primaryAdmin = await User.findOne({
    role: Role.ADMIN,
    isPrimaryAdmin: true,
  })
    .select("_id username email")
    .lean();

  if (!primaryAdmin) {
    logger.warn(
      "[admin-order-notification] No designated Primary Admin found. Skipping admin order email.",
      {
        orderId,
        reason: "NO_PRIMARY_ADMIN",
      },
    );
    return null;
  }

  const email = (primaryAdmin.email || "").trim();
  if (!email || !email.includes("@")) {
    logger.warn(
      `[admin-order-notification] Primary Admin account (${primaryAdmin._id}) has no valid email address. Skipping admin order email.`,
      {
        orderId,
        adminId: primaryAdmin._id.toString(),
        adminUsername: primaryAdmin.username,
        reason: "INVALID_EMAIL",
      },
    );
    return null;
  }

  return {
    id: primaryAdmin._id.toString(),
    username: primaryAdmin.username || "Primary Admin",
    email,
  };
};

/** Returns all SUPER_ADMIN user IDs — platform operators, not tenant admins. */
export const getSuperAdminRecipients = async (): Promise<string[]> => {
  const users = await User.find({ role: Role.SUPER_ADMIN }).select("_id").lean();
  return users.map((u) => u._id.toString());
};

/** Returns all ADMIN + SUPER_ADMIN user IDs. */
export const getAdminRecipients = async (): Promise<string[]> => {
  const users = await prisma.user.findMany({
    where: { role: { in: [Role.ADMIN, Role.SUPER_ADMIN] } },
    select: { id: true },
  });
  return users.map((u: any) => u.id);
};

/** Returns ADMIN + SUPER_ADMIN IDs plus active STAFF with the given permission. */
export const getAdminAndStaffRecipients = async (staffPermission: string): Promise<string[]> => {
  const [admins, staff] = await Promise.all([
    prisma.user.findMany({
      where: { role: { in: [Role.ADMIN, Role.SUPER_ADMIN] } },
      select: { id: true },
    }),
    prisma.staffProfile.findMany({
      where: { permissions: { has: staffPermission }, isActive: true },
      select: { userId: true },
    }),
  ]);
  const all = [...admins.map((u: any) => u.id), ...staff.map((s: any) => s.userId)];
  return Array.from(new Set(all.filter(Boolean)));
};
