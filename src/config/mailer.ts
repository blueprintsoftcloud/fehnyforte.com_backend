// src/config/mailer.ts
// OTP generation + MSG91 template-payload builders for every transactional email
// this app sends. These no longer render HTML directly (that now lives as
// templates inside MSG91's dashboard) — each function below just returns the
// { templateId, variables } shape that services/email.service.ts's sendEmail()
// expects, ready to spread straight into a sendEmail({ to, ...xEmailPayload(...) })
// call. Keep each function's `variables` keys in sync with the {{placeholders}}
// used in the matching MSG91_TEMPLATE_* dashboard template (see config/env.ts).
// Every template also has {{COMPANY_NAME}} available for free — email.service.ts's
// sendEmail() injects it on every send (see the resolvedFromName merge there), so
// don't redeclare it in any of the payloads below.

import crypto from "crypto";
import { env } from "./env";

export const OTP_LENGTH = 6;
export const OTP_EXPIRY_MINUTES = 5;

export const generateOtpCode = (): string => {
  const min = Math.pow(10, OTP_LENGTH - 1);
  const max = Math.pow(10, OTP_LENGTH) - 1;
  return crypto.randomInt(min, max).toString();
};

// ── OTP — shared by signup verification, login, password reset, and email-change ──
// Template needs: {{OTP}}, {{EXPIRY_MINUTES}}, {{PURPOSE}} (a short phrase like
// "verify your account" / "log in" / "reset your password" describing what the
// code is for, since one template covers all four flows).
export const otpEmailPayload = (otp: string, purpose: string) => ({
  templateId: env.MSG91_TEMPLATE_OTP,
  variables: {
    OTP: otp,
    EXPIRY_MINUTES: String(OTP_EXPIRY_MINUTES),
    PURPOSE: purpose,
  },
});

// ── Order confirmation — shared by online, POD, and admin-placed orders ──
// Template needs: {{ORDER_ID}}, {{CUSTOMER_NAME}}, {{TOTAL_AMOUNT}},
// {{PAYMENT_METHOD_LABEL}}, {{PAYMENT_STATUS_MESSAGE}}.
export const orderConfirmationEmailPayload = (
  orderShortId: string,
  customerName: string,
  totalAmount: string,
  paymentMethod: "ONLINE" | "POD",
) => ({
  templateId: env.MSG91_TEMPLATE_ORDER_CONFIRMATION,
  variables: {
    ORDER_ID: orderShortId,
    CUSTOMER_NAME: customerName,
    TOTAL_AMOUNT: totalAmount,
    PAYMENT_METHOD_LABEL: paymentMethod === "POD" ? "Pay on Delivery" : "Online Payment",
    PAYMENT_STATUS_MESSAGE: paymentMethod === "POD" ? "You will pay on delivery." : "Your payment has been received.",
  },
});

/**
 * Safely escapes dynamic text before interpolation into raw HTML strings.
 * Prevents HTML injection while avoiding double-escaping of existing entities.
 */
export const escapeHtml = (s: string | null | undefined): string => {
  if (!s) return "";
  return String(s)
    .replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[a-f\d]+);)/gi, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
};

// ── Order status update ──
// Template needs: {{ORDER_ID}}, {{CUSTOMER_NAME}}, {{STATUS_LABEL}},
// {{STATUS_COLOR}}, {{STATUS_MESSAGE}}, {{SHIPPING_BLOCK_HTML}}.
//
// MSG91's basic template editor doesn't support conditional blocks ({{#if}} showed
// up as literal text, not evaluated) — so instead of asking the template to decide
// whether to show shipping details, the decision and the whole rendered HTML block
// are built HERE, in code we can actually verify, and handed over as one variable.
// The template just drops {{SHIPPING_BLOCK_HTML}} in place with no wrapper of its
// own; it's an empty string when there's nothing to show, so nothing renders.
export const orderStatusEmailPayload = (
  orderShortId: string,
  status: string,
  customerName: string,
  shippingInfo?: { partnerName?: string; trackingId?: string; trackingLink?: string; note?: string },
) => {
  const statusConfig: Record<string, { label: string; color: string; message: string }> = {
    PROCESSING: { label: "Processing", color: "#6366f1", message: "Your order is being processed. We'll update you soon." },
    CONFIRMED:  { label: "Confirmed",  color: "#10b981", message: "Great news! Your order has been confirmed and will be prepared shortly." },
    SHIPPED:    { label: "Shipped",    color: "#3b82f6", message: "Your order is on its way! Expect delivery soon." },
    DELIVERED:  { label: "Delivered",  color: "#22c55e", message: "Your order has been delivered. We hope you love it!" },
    CANCELLED:  { label: "Cancelled",  color: "#ef4444", message: "Your order has been cancelled. If you have any questions, please contact support." },
    RETURNED:   { label: "Returned to Origin", color: "#9333ea", message: "Your order could not be delivered by the courier and has been returned to origin. If you need assistance or a refund, please contact support." },
  };

  const cfg = statusConfig[status] ?? {
    label: status,
    color: "#6b7280",
    message: "Your order status has been updated.",
  };

  // Manual/self-delivery orders may have neither a courier nor a tracking ID —
  // render nothing rather than an empty/broken-looking box.
  const hasShippingContent = Boolean(shippingInfo?.partnerName || shippingInfo?.trackingId || shippingInfo?.note);
  const showShipping = status === "SHIPPED" && Boolean(shippingInfo) && hasShippingContent;

  const shippingBlockHtml = showShipping
    ? `<div style="margin:24px 0;padding:16px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;">
        <p style="margin:0 0 8px;font-size:13px;color:#1e40af;text-transform:uppercase;letter-spacing:1px;font-weight:600;">Shipment Details</p>
        ${shippingInfo?.partnerName ? `<p style="margin:4px 0;font-size:14px;color:#1f2937;"><strong>Courier:</strong> ${escapeHtml(shippingInfo.partnerName)}</p>` : ""}
        ${shippingInfo?.trackingId ? `<p style="margin:4px 0;font-size:14px;color:#1f2937;"><strong>Tracking ID:</strong> ${escapeHtml(shippingInfo.trackingId)}</p>` : ""}
        ${shippingInfo?.note ? `<p style="margin:4px 0;font-size:14px;color:#1f2937;"><strong>Note:</strong> ${escapeHtml(shippingInfo.note)}</p>` : ""}
        ${shippingInfo?.trackingLink ? `<a href="${escapeHtml(shippingInfo.trackingLink)}" style="display:inline-block;margin-top:12px;padding:10px 18px;background:#3b82f6;color:#fff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;">Track Your Package</a>` : ""}
      </div>`
    : "";

  return {
    templateId: env.MSG91_TEMPLATE_ORDER_STATUS,
    variables: {
      ORDER_ID: orderShortId,
      CUSTOMER_NAME: customerName,
      STATUS_LABEL: cfg.label,
      STATUS_COLOR: cfg.color,
      STATUS_MESSAGE: cfg.message,
      SHIPPING_BLOCK_HTML: shippingBlockHtml,
    },
  };
};

// ── System health alert (ops-only, sent to env.EMAIL_USER) ──
// Template needs: {{ALERT_SUBJECT}}, {{ALERT_MESSAGE}}.
export const healthAlertEmailPayload = (subject: string, message: string) => ({
  templateId: env.MSG91_TEMPLATE_HEALTH_ALERT,
  variables: {
    ALERT_SUBJECT: subject,
    ALERT_MESSAGE: message,
  },
});

export interface AdminOrderNotificationItem {
  name: string;
  variantName?: string | null;
  quantity: number;
  price: number;
}

export interface AdminOrderNotificationEmailData {
  orderId: string;
  orderCreatedAt?: Date | string;
  customer: {
    name?: string;
    email?: string;
    phone?: string;
  };
  items: AdminOrderNotificationItem[];
  financials: {
    subtotal: number;
    discount: number;
    shippingFee: number;
    tax?: number;
    totalAmount: number;
    currency?: string;
  };
  shippingAddress?: {
    fullAddress?: string;
    city?: string;
    state?: string;
    zipCode?: string;
    country?: string;
  };
  payment: {
    method: string;
    status: string;
    reference?: string | null;
  };
  primaryAdminName?: string;
}

// ── Primary Admin Order Notification — sent whenever a customer places an order ──
// Template needs:
// {{ORDER_ID}}, {{SHORT_ORDER_ID}}, {{ORDER_DATE}},
// {{CUSTOMER_NAME}}, {{CUSTOMER_EMAIL}}, {{CUSTOMER_PHONE}},
// {{ITEMS_COUNT}}, {{ITEMS_SUMMARY}}, {{ITEMS_HTML}},
// {{SUBTOTAL}}, {{DISCOUNT}}, {{SHIPPING_FEE}}, {{TAX_AMOUNT}}, {{TOTAL_AMOUNT}}, {{CURRENCY}},
// {{PAYMENT_METHOD}}, {{PAYMENT_STATUS}}, {{PAYMENT_REFERENCE}},
// {{SHIPPING_ADDRESS}}, {{SHIPPING_CITY}}, {{SHIPPING_STATE}}, {{SHIPPING_PINCODE}}, {{SHIPPING_COUNTRY}},
// {{PRIMARY_ADMIN_NAME}}
export const adminOrderNotificationEmailPayload = (data: AdminOrderNotificationEmailData) => {
  const shortId = data.orderId.slice(-6);
  const currency = data.financials.currency || "INR";

  let formattedDate = "N/A";
  if (data.orderCreatedAt) {
    try {
      formattedDate = new Date(data.orderCreatedAt).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        dateStyle: "medium",
        timeStyle: "short",
      });
    } catch {
      formattedDate = String(data.orderCreatedAt);
    }
  }

  const items = data.items || [];
  const itemsCount = items.reduce((sum, item) => sum + (item.quantity || 1), 0);

  // Plain-text summary for basic template engines
  const itemsSummary = items.length > 0
    ? items
        .map((item) => {
          const variantStr = item.variantName ? ` (${item.variantName})` : "";
          const unitPrice = Number(item.price || 0).toFixed(2);
          const lineTotal = (Number(item.quantity || 1) * Number(item.price || 0)).toFixed(2);
          return `• ${item.name}${variantStr} x ${item.quantity} @ ₹${unitPrice} = ₹${lineTotal}`;
        })
        .join("\n")
    : "No items listed";

  // Pre-rendered HTML table for MSG91 templates that support HTML variables
  const itemsHtml = items.length > 0
    ? `<table style="width:100%; border-collapse:collapse; margin:14px 0; font-size:13px; color:#1e293b; font-family:sans-serif;">
        <thead>
          <tr style="border-bottom:2px solid #e2e8f0; text-align:left; background:#f8fafc;">
            <th style="padding:8px 6px; font-weight:700; color:#334155;">Product</th>
            <th style="padding:8px 6px; font-weight:700; text-align:center; color:#334155;">Qty</th>
            <th style="padding:8px 6px; font-weight:700; text-align:right; color:#334155;">Unit Price</th>
            <th style="padding:8px 6px; font-weight:700; text-align:right; color:#334155;">Total</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map((item) => {
              const unitPrice = Number(item.price || 0).toFixed(2);
              const lineTotal = (Number(item.quantity || 1) * Number(item.price || 0)).toFixed(2);
              return `<tr style="border-bottom:1px solid #f1f5f9;">
                <td style="padding:8px 6px;">
                  <div style="font-weight:600; color:#0f172a;">${escapeHtml(item.name)}</div>
                  ${item.variantName ? `<div style="font-size:11px; color:#64748b; margin-top:2px;">Option: ${escapeHtml(item.variantName)}</div>` : ""}
                </td>
                <td style="padding:8px 6px; text-align:center; color:#334155;">${item.quantity}</td>
                <td style="padding:8px 6px; text-align:right; color:#334155;">₹${unitPrice}</td>
                <td style="padding:8px 6px; text-align:right; font-weight:600; color:#0f172a;">₹${lineTotal}</td>
              </tr>`;
            })
            .join("")}
        </tbody>
      </table>`
    : `<p style="color:#64748b; font-style:italic; margin:12px 0;">No items listed</p>`;

  const shippingAddr = data.shippingAddress;
  const shippingAddressText = shippingAddr?.fullAddress
    ? escapeHtml(shippingAddr.fullAddress)
    : "N/A";

  return {
    templateId: env.MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION,
    variables: {
      ORDER_ID: data.orderId,
      SHORT_ORDER_ID: shortId,
      ORDER_DATE: formattedDate,
      CUSTOMER_NAME: escapeHtml(data.customer.name || "Customer"),
      CUSTOMER_EMAIL: data.customer.email || "N/A",
      CUSTOMER_PHONE: data.customer.phone || "N/A",
      ITEMS_COUNT: String(itemsCount),
      ITEMS_SUMMARY: itemsSummary,
      ITEMS_HTML: itemsHtml,
      SUBTOTAL: Number(data.financials.subtotal || 0).toFixed(2),
      DISCOUNT: Number(data.financials.discount || 0).toFixed(2),
      SHIPPING_FEE: Number(data.financials.shippingFee || 0).toFixed(2),
      TAX_AMOUNT: Number(data.financials.tax || 0).toFixed(2),
      TAX: Number(data.financials.tax || 0).toFixed(2),
      TOTAL_AMOUNT: Number(data.financials.totalAmount || 0).toFixed(2),
      CURRENCY: currency,
      PAYMENT_METHOD: data.payment.method,
      PAYMENT_STATUS: data.payment.status,
      PAYMENT_REFERENCE: data.payment.reference || "N/A",
      TRANSACTION_ID: data.payment.reference || "N/A",
      SHIPPING_ADDRESS: shippingAddressText,
      DELIVERY_ADDRESS: shippingAddressText,
      SHIPPING_CITY: escapeHtml(shippingAddr?.city || "N/A"),
      SHIPPING_STATE: escapeHtml(shippingAddr?.state || "N/A"),
      SHIPPING_PINCODE: escapeHtml(shippingAddr?.zipCode || "N/A"),
      SHIPPING_COUNTRY: escapeHtml(shippingAddr?.country || "India"),
      PRIMARY_ADMIN_NAME: escapeHtml(data.primaryAdminName || "Primary Admin"),
      STORE_NAME: env.MSG91_EMAIL_FROM_NAME || "Fehny",
    },
  };
};
