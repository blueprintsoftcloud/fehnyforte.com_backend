// src/services/email.service.ts
// Sends transactional email via MSG91's template-based Email API (see
// config/msg91Email.ts), in-process, fire-and-forget. Call sites `await` this
// function, but the await resolves near-instantly — the retry loop below runs
// in the background via `void withRetry(...)`, NOT inside the awaited call.
// This matters: several call sites (e.g. auth.controller.ts's OTP login) have
// no inner try/catch, so if this function actually blocked on retries, a
// slow/flaky MSG91 send would surface as a request timeout instead of a
// background retry.

import mongoose from "mongoose";
import { AppSetting, Order, OrderItem, User } from "../models/mongoose";
import { sendMsg91TemplateEmail, Msg91TemplateEmailData } from "../config/msg91Email";
import { withRetry } from "../utils/retry";
import { env } from "../config/env";
import logger from "../utils/logger";
import { getPrimaryAdminRecipient } from "../utils/notificationRecipients";
import { adminOrderNotificationEmailPayload } from "../config/mailer";

export type EmailJobData = Msg91TemplateEmailData;

export const sendEmail = async (data: EmailJobData): Promise<void> => {
  // One shared MSG91 account/domain/auth key sends every email, but the business
  // should still control what name they read as coming from (see the
  // MSG91_EMAIL_FROM_NAME AppSetting managed on the Company Settings page) —
  // falls back to the env default if it's never been set.
  let fromName: string | undefined;
  try {
    const setting = await AppSetting.findOne({ key: "MSG91_EMAIL_FROM_NAME" });
    fromName = setting?.value || undefined;
  } catch (err) {
    logger.warn("[email] failed to resolve sender name, using default", err);
  }

  // Also exposed to every template as {{COMPANY_NAME}} — MSG91's template review
  // rejects bodies with no sender/brand identification, and this is the same
  // business name already used for the envelope "from" display name.
  const resolvedFromName = data.fromName ?? fromName ?? env.MSG91_EMAIL_FROM_NAME;

  void withRetry(
    () =>
      sendMsg91TemplateEmail({
        ...data,
        fromName: resolvedFromName,
        variables: { COMPANY_NAME: resolvedFromName, ...data.variables },
      }),
    { attempts: 3, baseDelayMs: 5000, backoff: "exponential" },
  )
    .then(() => logger.info(`[email] sent → ${data.to}`))
    .catch((err) => logger.error(`[email] all attempts failed for ${data.to}`, err));
};

/**
 * Sends a transactional order notification email to the current Primary Admin
 * whenever a customer successfully places or confirms an order.
 *
 * Requirements:
 * - Only the designated Primary Admin (role === "ADMIN", isPrimaryAdmin === true) receives this email.
 * - Ordinary Admins and Super Admins do not receive this email.
 * - Missing Primary Admin or invalid email logs a structured warning and returns cleanly.
 * - Missing MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION logs a structured warning and returns cleanly.
 * - Order processing or payment completion is never blocked or rolled back by an email failure.
 */
export const sendPrimaryAdminOrderNotification = async (
  orderOrId: string | mongoose.Types.ObjectId | any,
): Promise<void> => {
  try {
    let order: any;
    let orderIdStr: string;

    if (typeof orderOrId === "string" || orderOrId instanceof mongoose.Types.ObjectId) {
      orderIdStr = orderOrId.toString();
      order = await Order.findById(orderOrId).lean();
    } else if (orderOrId && typeof orderOrId === "object") {
      order = orderOrId;
      orderIdStr = String(order.id || order._id || "unknown");
    } else {
      logger.warn("[admin-order-notification] Invalid order parameter passed to sendPrimaryAdminOrderNotification");
      return;
    }

    if (!order) {
      logger.warn("[admin-order-notification] Order not found for admin notification", { orderId: orderIdStr });
      return;
    }

    const primaryAdmin = await getPrimaryAdminRecipient(orderIdStr);
    if (!primaryAdmin) {
      // Structured warning already logged by getPrimaryAdminRecipient
      return;
    }

    if (!env.MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION) {
      logger.warn(
        "[admin-order-notification] MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION is not configured. Skipping admin order email.",
        { orderId: orderIdStr, adminEmail: primaryAdmin.email },
      );
      return;
    }

    // Resolve items (with product and variant details)
    let itemsList: any[] = [];
    if (Array.isArray(order.items) && order.items.length > 0) {
      itemsList = order.items;
    } else {
      try {
        itemsList = await OrderItem.find({ orderId: order._id || order.id })
          .populate("productId", "name title price")
          .populate("variantId", "name title attributes")
          .lean();
      } catch (itemErr) {
        logger.warn("[admin-order-notification] Could not populate order items, continuing with empty items list", itemErr);
      }
    }

    const mappedItems = itemsList.map((it: any) => {
      const prod = it.product || it.productId || {};
      const prodName = typeof prod === "string" ? prod : (prod.name || prod.title || "Product");
      const v = it.variant || it.variantId;
      let variantName: string | null = null;
      if (v && typeof v === "object") {
        variantName = v.name || v.title || null;
        if (!variantName && v.attributes && typeof v.attributes === "object") {
          variantName = Object.entries(v.attributes).map(([k, val]) => `${k}: ${val}`).join(", ");
        }
      } else if (typeof v === "string") {
        variantName = v;
      }
      return {
        name: prodName,
        variantName,
        quantity: Number(it.quantity || 1),
        price: Number(it.price || 0),
      };
    });

    // Resolve customer details
    let customerDoc: any = order.user;
    if (!customerDoc && order.userId) {
      try {
        customerDoc = await User.findById(order.userId).select("username email phone").lean();
      } catch {}
    }

    const addr = order.shippingAddress || {};
    const customerName =
      addr.name ||
      addr.fullName ||
      customerDoc?.username ||
      "Customer";
    const customerEmail =
      addr.email ||
      customerDoc?.email ||
      "N/A";
    const customerPhone =
      addr.phone ||
      customerDoc?.phone ||
      "N/A";

    let paymentMethodLabel = order.paymentMethod || "N/A";
    if (order.paymentMethod === "ONLINE") paymentMethodLabel = "Online Payment (Razorpay)";
    else if (order.paymentMethod === "POD") paymentMethodLabel = "Pay on Delivery (Cash)";
    else if (order.paymentMethod === "QR") paymentMethodLabel = "QR Payment (UPI)";

    const paymentReference =
      order.razorpayPaymentId ||
      order.transactionId ||
      order.razorpayOrderId ||
      "N/A";

    const payload = adminOrderNotificationEmailPayload({
      orderId: orderIdStr,
      orderCreatedAt: order.createdAt,
      customer: {
        name: customerName,
        email: customerEmail,
        phone: customerPhone,
      },
      items: mappedItems,
      financials: {
        subtotal: Number(order.totalAmount || 0),
        discount: Number(order.discountAmount || 0),
        shippingFee: Number(order.shippingCharge || 0),
        tax: Number(order.taxAmount || 0),
        totalAmount: Number(order.finalAmount || 0),
        currency: "INR",
      },
      shippingAddress: {
        fullAddress: addr.fullAddress || addr.address || "N/A",
        city: addr.city || "N/A",
        state: addr.state || "N/A",
        zipCode: addr.zipCode || addr.pincode || "N/A",
        country: addr.country || "India",
      },
      payment: {
        method: paymentMethodLabel,
        status: order.paymentStatus || "PENDING",
        reference: paymentReference,
      },
      primaryAdminName: primaryAdmin.username,
    });

    await sendEmail({
      to: primaryAdmin.email,
      toName: primaryAdmin.username,
      ...payload,
    });

    logger.info(`[admin-order-notification] Primary Admin order notification dispatched for order #${orderIdStr.slice(-6)} to ${primaryAdmin.email}`);
  } catch (err: any) {
    logger.error("[admin-order-notification] Unexpected error dispatching Primary Admin order notification", {
      orderId: String(orderOrId?.id || orderOrId?._id || orderOrId),
      error: err?.message,
    });
  }
};
