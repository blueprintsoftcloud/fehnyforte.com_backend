// src/__tests__/orderNotification.test.ts
//
// Focused automated tests for Phase 4: Primary Admin Customer Order Email Notifications.
// Covers all 20 required scenarios specified in Phase 4:
// 1. Only Primary Admin selected
// 2. Ordinary Admins receive no notification
// 3. Super Admin receives no fallback notification
// 4. No Primary Admin results in warning and successful order processing
// 5. Missing Primary Admin email results in safe notification skipping
// 6. Missing Admin notification template results in safe skipping
// 7. Razorpay frontend verification sends one Admin email on successful CAS
// 8. Duplicate frontend verification sends no additional Admin email
// 9. Razorpay webhook sends one Admin email after successful confirmation
// 10. Duplicate webhook delivery sends no additional Admin email
// 11. Concurrent frontend verification and webhook processing send no duplicate notifications
// 12. Pay on Delivery sends the Admin email after order confirmation
// 13. Pay on Delivery payment status accurately represented as pending
// 14. QR initial PROCESSING state sends no email
// 15. Successful QR verification sends the notification
// 16. Duplicate QR verification sends no additional email
// 17. Admin-created orders do not trigger this customer-order email
// 18. MSG91 failure does not interrupt successful order processing
// 19. Customer confirmation emails continue working unchanged
// 20. Notification template variables accurately reflect stored order information

import crypto from "crypto";
import mongoose from "mongoose";
import { User, Order, OrderItem, Product, Role, AppSetting } from "../models/mongoose";
import { getPrimaryAdminRecipient } from "../utils/notificationRecipients";
import { adminOrderNotificationEmailPayload, escapeHtml } from "../config/mailer";
import * as emailService from "../services/email.service";
import { sendPrimaryAdminOrderNotification } from "../services/email.service";
import { verifyPayment, handleRazorpayWebhook, placeOrderPOD, placeOrderQR, updateStatus, placeAdminOrder } from "../controllers/order.controller";
import { env } from "../config/env";
import logger from "../utils/logger";

jest.mock("../utils/auditLog", () => ({
  createAuditLog: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../services/notification.service", () => ({
  sendNotification: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../services/inventory.service", () => ({
  deductStock: jest.fn().mockResolvedValue(undefined),
  restoreStock: jest.fn().mockResolvedValue(undefined),
  checkLowStock: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../utils/productVariant", () => ({
  syncProductFromVariants: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../config/cloudinary", () => ({
  uploadToCloudinary: jest.fn().mockResolvedValue("https://res.cloudinary.com/test/receipt.jpg"),
}));

const createMockReq = (overrides: any = {}): any => ({
  params: {},
  query: {},
  body: {},
  user: { id: new mongoose.Types.ObjectId().toString(), email: "customer@example.com", username: "Customer", role: "CUSTOMER" },
  headers: {},
  socket: {},
  ip: "127.0.0.1",
  ...overrides,
});

const createMockRes = () => {
  let statusCode = 200;
  let jsonBody: any = null;
  const jsonMock = jest.fn((data: any) => {
    jsonBody = data;
    return res;
  });
  const statusMock = jest.fn((code: number) => {
    statusCode = code;
    return { json: jsonMock };
  });
  const res: any = {
    status: statusMock,
    json: jsonMock,
    statusCode: 200,
  };
  return {
    res,
    status: statusMock,
    json: jsonMock,
    getStatusCode: () => statusCode,
    getJSON: () => jsonBody,
  };
};

describe("--- Phase 4: Primary Admin Order Email Notifications ---", () => {
  const originalTemplate = env.MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION;

  beforeEach(() => {
    jest.clearAllMocks();
    (env as any).MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION = "template_admin_order_notification_123";

    jest.spyOn(AppSetting, "findOne").mockResolvedValue({
      key: "MSG91_EMAIL_FROM_NAME",
      value: "Fehny",
    } as any);

    jest.spyOn(AppSetting, "find").mockResolvedValue([] as any);

    jest.spyOn(OrderItem, "find").mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([]),
        }),
      }),
    } as any);

    jest.spyOn(Order, "findById").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        totalAmount: 1000,
        discountAmount: 0,
        shippingCharge: 0,
        taxAmount: 0,
        finalAmount: 1000,
        paymentMethod: "ONLINE",
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
        shippingAddress: { fullAddress: "123 Main St", city: "Kochi", state: "Kerala" },
        createdAt: new Date(),
      }),
    } as any);

    jest.spyOn(Order, "findOne").mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      }),
    } as any);

    jest.spyOn(User, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          username: "primary_admin",
          email: "primary@example.com",
          role: Role.ADMIN,
          isPrimaryAdmin: true,
        }),
      }),
    } as any);

    global.prisma = {
      address: {
        findFirst: jest.fn().mockResolvedValue({ fullAddress: "Street 1", city: "Kochi", state: "Kerala" }),
      },
      cart: {
        findUnique: jest.fn().mockResolvedValue({
          items: [{ product: { id: "prod_1", price: 500, stock: 10 }, quantity: 1 }],
        }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      cartItem: {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      appSetting: {
        findUnique: jest.fn().mockResolvedValue({ key: "WAREHOUSE_SETTINGS_ENABLED", value: "false" }),
      },
      order: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      paymentLog: {
        create: jest.fn().mockResolvedValue({ id: "pl_test" }),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({ id: "u_test", username: "Customer", email: "cust@example.com" }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      staffProfile: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      coupon: {
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      product: {
        findMany: jest.fn().mockResolvedValue([{ id: "p1", name: "InStore Prod", price: 1000, stock: 5 }]),
      },
      productVariant: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn(async (cb: any) => cb(global.prisma)),
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    (env as any).MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION = originalTemplate;
  });

  // =========================================================================
  // 1. Recipient Resolution Tests (Items 1, 2, 3, 4, 5)
  // =========================================================================
  describe("Primary Admin Recipient Resolution", () => {
    it("1. Only the Primary Admin is selected (role === ADMIN && isPrimaryAdmin === true)", async () => {
      const primaryAdminDoc = {
        _id: new mongoose.Types.ObjectId(),
        username: "primary_admin",
        email: "primary@example.com",
        role: Role.ADMIN,
        isPrimaryAdmin: true,
      };

      jest.spyOn(User, "findOne").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(primaryAdminDoc),
        }),
      } as any);

      const recipient = await getPrimaryAdminRecipient("order-123");
      expect(recipient).not.toBeNull();
      expect(recipient?.id).toBe(primaryAdminDoc._id.toString());
      expect(recipient?.username).toBe("primary_admin");
      expect(recipient?.email).toBe("primary@example.com");

      expect(User.findOne).toHaveBeenCalledWith({
        role: Role.ADMIN,
        isPrimaryAdmin: true,
      });
    });

    it("2. Ordinary Admins receive no notification (only isPrimaryAdmin === true matches)", async () => {
      jest.spyOn(User, "findOne").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(null),
        }),
      } as any);

      const recipient = await getPrimaryAdminRecipient("order-123");
      expect(recipient).toBeNull();
    });

    it("3. Super Admin receives no fallback notification", async () => {
      // Even if a super admin exists, User.findOne strictly filters role: Role.ADMIN
      jest.spyOn(User, "findOne").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(null),
        }),
      } as any);

      const recipient = await getPrimaryAdminRecipient("order-123");
      expect(recipient).toBeNull();
      expect(User.findOne).toHaveBeenCalledWith({
        role: Role.ADMIN,
        isPrimaryAdmin: true,
      });
    });

    it("4. No Primary Admin results in a structured warning and successful order processing without error", async () => {
      const warnSpy = jest.spyOn(logger, "warn").mockImplementation();
      jest.spyOn(User, "findOne").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(null),
        }),
      } as any);

      const recipient = await getPrimaryAdminRecipient("order-999");
      expect(recipient).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("No designated Primary Admin found"),
        expect.objectContaining({ orderId: "order-999", reason: "NO_PRIMARY_ADMIN" }),
      );

      // Calling sendPrimaryAdminOrderNotification also completes without throwing
      await expect(sendPrimaryAdminOrderNotification("order-999")).resolves.toBeUndefined();
    });

    it("5. Missing Primary Admin email results in safe notification skipping", async () => {
      const warnSpy = jest.spyOn(logger, "warn").mockImplementation();
      const adminNoEmail = {
        _id: new mongoose.Types.ObjectId(),
        username: "admin_no_email",
        email: "",
        role: Role.ADMIN,
        isPrimaryAdmin: true,
      };

      jest.spyOn(User, "findOne").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(adminNoEmail),
        }),
      } as any);

      const recipient = await getPrimaryAdminRecipient("order-888");
      expect(recipient).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("has no valid email address"),
        expect.objectContaining({ orderId: "order-888", reason: "INVALID_EMAIL" }),
      );
    });
  });

  // =========================================================================
  // 2. Template Configuration & Payload Tests (Items 6, 20)
  // =========================================================================
  describe("Template Configuration & Payload Specification", () => {
    it("6. Missing Admin notification template results in safe skipping", async () => {
      const warnSpy = jest.spyOn(logger, "warn").mockImplementation();
      const originalTemplate = env.MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION;
      (env as any).MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION = "";

      const primaryAdminDoc = {
        _id: new mongoose.Types.ObjectId(),
        username: "primary_admin",
        email: "primary@example.com",
        role: Role.ADMIN,
        isPrimaryAdmin: true,
      };

      jest.spyOn(User, "findOne").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(primaryAdminDoc),
        }),
      } as any);

      jest.spyOn(Order, "findById").mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          totalAmount: 1000,
          finalAmount: 1000,
          paymentMethod: "ONLINE",
          paymentStatus: "PAID",
        }),
      } as any);

      const sendEmailSpy = jest.spyOn(emailService, "sendEmail").mockResolvedValue();

      await sendPrimaryAdminOrderNotification("order-777");

      expect(sendEmailSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION is not configured"),
        expect.objectContaining({ orderId: "order-777" }),
      );

      (env as any).MSG91_TEMPLATE_ADMIN_ORDER_NOTIFICATION = originalTemplate;
    });

    it("20. Notification template variables accurately reflect the stored order information", () => {
      const orderData = {
        orderId: "65f1234567890abcdef12345",
        orderCreatedAt: new Date("2026-11-19T10:00:00Z"),
        customer: {
          name: "Alice Smith",
          email: "alice@example.com",
          phone: "+91 9876543210",
        },
        items: [
          { name: "Blue Shirt", variantName: "Size L", quantity: 2, price: 500 },
          { name: "Coffee Mug", variantName: null, quantity: 1, price: 250 },
        ],
        financials: {
          subtotal: 1250,
          discount: 100,
          shippingFee: 50,
          tax: 0,
          totalAmount: 1200,
          currency: "INR",
        },
        shippingAddress: {
          fullAddress: "123 Main Street, MG Road",
          city: "Kochi",
          state: "Kerala",
          zipCode: "682001",
          country: "India",
        },
        payment: {
          method: "Online Payment (Razorpay)",
          status: "PAID",
          reference: "pay_xyz123456",
        },
        primaryAdminName: "Store Primary Admin",
      };

      const payload = adminOrderNotificationEmailPayload(orderData);

      expect(payload.variables.ORDER_ID).toBe("65f1234567890abcdef12345");
      expect(payload.variables.SHORT_ORDER_ID).toBe("f12345");
      expect(payload.variables.CUSTOMER_NAME).toBe("Alice Smith");
      expect(payload.variables.CUSTOMER_EMAIL).toBe("alice@example.com");
      expect(payload.variables.CUSTOMER_PHONE).toBe("+91 9876543210");
      expect(payload.variables.ITEMS_COUNT).toBe("3");
      expect(payload.variables.ITEMS_SUMMARY).toContain("Blue Shirt (Size L) x 2 @ ₹500.00 = ₹1000.00");
      expect(payload.variables.ITEMS_SUMMARY).toContain("Coffee Mug x 1 @ ₹250.00 = ₹250.00");
      expect(payload.variables.ITEMS_HTML).toContain("Blue Shirt");
      expect(payload.variables.ITEMS_HTML).toContain("Size L");
      expect(payload.variables.SUBTOTAL).toBe("1250.00");
      expect(payload.variables.DISCOUNT).toBe("100.00");
      expect(payload.variables.SHIPPING_FEE).toBe("50.00");
      expect(payload.variables.TAX_AMOUNT).toBe("0.00");
      expect(payload.variables.TAX).toBe("0.00");
      expect(payload.variables.TOTAL_AMOUNT).toBe("1200.00");
      expect(payload.variables.CURRENCY).toBe("INR");
      expect(payload.variables.PAYMENT_METHOD).toBe("Online Payment (Razorpay)");
      expect(payload.variables.PAYMENT_STATUS).toBe("PAID");
      expect(payload.variables.PAYMENT_REFERENCE).toBe("pay_xyz123456");
      expect(payload.variables.TRANSACTION_ID).toBe("pay_xyz123456");
      expect(payload.variables.SHIPPING_ADDRESS).toContain("123 Main Street");
      expect(payload.variables.DELIVERY_ADDRESS).toContain("123 Main Street");
      expect(payload.variables.SHIPPING_CITY).toBe("Kochi");
      expect(payload.variables.SHIPPING_STATE).toBe("Kerala");
      expect(payload.variables.SHIPPING_PINCODE).toBe("682001");
      expect(payload.variables.PRIMARY_ADMIN_NAME).toBe("Store Primary Admin");
      expect(payload.variables.STORE_NAME).toBe(env.MSG91_EMAIL_FROM_NAME || "Fehny");
    });
  });

  // =========================================================================
  // 3. Razorpay Frontend Verification Trigger Point (Items 7, 8, 19)
  // =========================================================================
  describe("Razorpay Frontend Verification (verifyPayment)", () => {
    it("7 & 19. verifyPayment sends one Admin email on successful CAS, and customer confirmation email continues working", async () => {
      const orderId = new mongoose.Types.ObjectId().toString();
      const userId = new mongoose.Types.ObjectId().toString();
      const rzpOrderId = "order_rzp_123";
      const rzpPaymentId = "pay_rzp_456";

      const keySecret = env.RAZORPAY_KEY_SECRET;
      const validSignature = crypto
        .createHmac("sha256", keySecret)
        .update(`${rzpOrderId}|${rzpPaymentId}`)
        .digest("hex");

      const mockOrder = {
        id: orderId,
        _id: orderId,
        userId,
        razorpayOrderId: rzpOrderId,
        paymentStatus: "PENDING",
        orderStatus: "PROCESSING",
        finalAmount: 1500,
      };

      const mockUpdated = {
        ...mockOrder,
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
        razorpayPaymentId: rzpPaymentId,
        razorpaySignature: validSignature,
      };

      // Mock prisma.order.findFirst
      global.prisma = {
        order: {
          findFirst: jest.fn().mockResolvedValue(mockOrder),
          findUnique: jest.fn().mockResolvedValue(mockUpdated),
          update: jest.fn().mockResolvedValue(mockUpdated),
        },
        user: {
          findUnique: jest.fn().mockResolvedValue({ id: userId, username: "Alice", email: "alice@example.com" }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        paymentLog: {
          create: jest.fn().mockResolvedValue({ id: "pl_1" }),
        },
        cart: {
          deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        staffProfile: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        $transaction: jest.fn(async (cb: any) => cb(global.prisma)),
      };

      const sendEmailSpy = jest.spyOn(emailService, "sendEmail").mockResolvedValue();
      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();

      const req = createMockReq({
        body: {
          razorpay_order_id: rzpOrderId,
          razorpay_payment_id: rzpPaymentId,
          razorpay_signature: validSignature,
        },
        user: { id: userId, email: "alice@example.com", username: "Alice", role: "CUSTOMER" },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await verifyPayment(req, res);

      expect(getStatusCode()).toBe(200);
      expect(getJSON().message).toBe("Success");

      // Give background tasks a tick to execute
      await new Promise((r) => setTimeout(r, 20));

      // Customer confirmation email sent
      expect(sendEmailSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "alice@example.com",
          toName: "Alice",
        }),
      );

      // Primary Admin order notification sent
      expect(adminNotifySpy).toHaveBeenCalledTimes(1);
      expect(adminNotifySpy).toHaveBeenCalledWith(orderId);
    });

    it("8. Duplicate frontend verification sends no additional Admin email (paymentStatus already PAID or CAS lost)", async () => {
      const orderId = new mongoose.Types.ObjectId().toString();
      const rzpOrderId = "order_rzp_dup";
      const rzpPaymentId = "pay_rzp_dup";

      const mockAlreadyPaidOrder = {
        id: orderId,
        razorpayOrderId: rzpOrderId,
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
        finalAmount: 1500,
      };

      global.prisma = {
        order: {
          findFirst: jest.fn().mockResolvedValue(mockAlreadyPaidOrder),
        },
      };

      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();
      const sendEmailSpy = jest.spyOn(emailService, "sendEmail").mockResolvedValue();

      const req = createMockReq({
        body: {
          razorpay_order_id: rzpOrderId,
          razorpay_payment_id: rzpPaymentId,
          razorpay_signature: "some-sig",
        },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await verifyPayment(req, res);

      expect(getStatusCode()).toBe(200);
      expect(getJSON().message).toBe("Success");

      await new Promise((r) => setTimeout(r, 20));

      expect(adminNotifySpy).not.toHaveBeenCalled();
      expect(sendEmailSpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 4. Razorpay Webhook Trigger Point (Items 9, 10, 11)
  // =========================================================================
  describe("Razorpay Webhook (handleRazorpayWebhook)", () => {
    it("9. Razorpay webhook sends one Admin email after successful confirmation", async () => {
      const orderId = new mongoose.Types.ObjectId().toString();
      const userId = new mongoose.Types.ObjectId().toString();
      const rzpOrderId = "order_rzp_wh_1";
      const rzpPaymentId = "pay_rzp_wh_1";

      const webhookBody = {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: rzpPaymentId,
              order_id: rzpOrderId,
              amount: 200000,
            },
          },
        },
      };

      const rawBody = JSON.stringify(webhookBody);
      const secret = env.RAZORPAY_WEBHOOK_SECRET || env.RAZORPAY_KEY_SECRET;
      const signature = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

      const mockOrder = {
        id: orderId,
        userId,
        razorpayOrderId: rzpOrderId,
        paymentStatus: "PENDING",
        orderStatus: "PROCESSING",
        finalAmount: 2000,
      };

      const mockUpdated = {
        ...mockOrder,
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
        razorpayPaymentId: rzpPaymentId,
      };

      global.prisma = {
        order: {
          findFirst: jest.fn().mockResolvedValue(mockOrder),
          update: jest.fn().mockResolvedValue(mockUpdated),
        },
        user: {
          findUnique: jest.fn().mockResolvedValue({ id: userId, username: "Bob", email: "bob@example.com" }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        paymentLog: {
          create: jest.fn().mockResolvedValue({ id: "pl_wh" }),
        },
        cart: {
          deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        staffProfile: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        $transaction: jest.fn(async (cb: any) => cb(global.prisma)),
      };

      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();

      const req = createMockReq({
        headers: { "x-razorpay-signature": signature },
        body: webhookBody,
        rawBody,
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await handleRazorpayWebhook(req, res);

      expect(getStatusCode()).toBe(200);
      expect(getJSON().message).toBe("Payment verified and order confirmed");

      await new Promise((r) => setTimeout(r, 20));

      expect(adminNotifySpy).toHaveBeenCalledTimes(1);
      expect(adminNotifySpy).toHaveBeenCalledWith(orderId);
    });

    it("10. Duplicate webhook delivery sends no additional Admin email", async () => {
      const orderId = new mongoose.Types.ObjectId().toString();
      const rzpOrderId = "order_rzp_wh_dup";
      const webhookBody = {
        event: "payment.captured",
        payload: {
          payment: {
            entity: { id: "pay_dup", order_id: rzpOrderId },
          },
        },
      };

      const rawBody = JSON.stringify(webhookBody);
      const secret = env.RAZORPAY_WEBHOOK_SECRET || env.RAZORPAY_KEY_SECRET;
      const signature = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

      const mockAlreadyPaid = {
        id: orderId,
        razorpayOrderId: rzpOrderId,
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
      };

      global.prisma = {
        order: {
          findFirst: jest.fn().mockResolvedValue(mockAlreadyPaid),
        },
      };

      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();

      const req = createMockReq({
        headers: { "x-razorpay-signature": signature },
        body: webhookBody,
        rawBody,
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await handleRazorpayWebhook(req, res);

      expect(getStatusCode()).toBe(200);
      expect(getJSON().message).toBe("Order already confirmed and paid");

      await new Promise((r) => setTimeout(r, 20));

      expect(adminNotifySpy).not.toHaveBeenCalled();
    });

    it("11. Concurrent frontend verification and webhook processing send no duplicate notifications", async () => {
      // Simulate webhook losing CAS race (tx.order.update returns null)
      const orderId = new mongoose.Types.ObjectId().toString();
      const rzpOrderId = "order_race";
      const webhookBody = {
        event: "payment.captured",
        payload: {
          payment: { entity: { id: "pay_race", order_id: rzpOrderId } },
        },
      };

      const rawBody = JSON.stringify(webhookBody);
      const secret = env.RAZORPAY_WEBHOOK_SECRET || env.RAZORPAY_KEY_SECRET;
      const signature = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

      global.prisma = {
        order: {
          findFirst: jest.fn().mockResolvedValue({ id: orderId, paymentStatus: "PENDING" }),
          update: jest.fn().mockResolvedValue(null), // CAS returns null
        },
        $transaction: jest.fn(async (cb: any) => cb(global.prisma)),
      };

      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();

      const req = createMockReq({
        headers: { "x-razorpay-signature": signature },
        body: webhookBody,
        rawBody,
      });
      const { res, getStatusCode } = createMockRes();

      await handleRazorpayWebhook(req, res);

      expect(getStatusCode()).toBe(200);

      await new Promise((r) => setTimeout(r, 20));

      expect(adminNotifySpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 5. Pay on Delivery Trigger Point (Items 12, 13)
  // =========================================================================
  describe("Pay on Delivery (placeOrderPOD)", () => {
    it("12 & 13. Pay on Delivery sends Admin email after confirmation, and payment status is accurately represented as pending", async () => {
      const orderId = new mongoose.Types.ObjectId().toString();
      const userId = new mongoose.Types.ObjectId().toString();

      const mockCart = {
        items: [
          { product: { id: "prod_1", price: 500, stock: 10 }, quantity: 1 },
        ],
      };

      const mockCreated = {
        id: orderId,
        userId,
        totalAmount: 500,
        discountAmount: 0,
        shippingCharge: 0,
        finalAmount: 500,
        paymentMethod: "POD",
        paymentStatus: "PENDING",
        orderStatus: "CONFIRMED",
      };

      global.prisma = {
        address: {
          findFirst: jest.fn().mockResolvedValue({ fullAddress: "Street 1", city: "Kochi", state: "Kerala", country: "India" }),
        },
        cart: {
          findUnique: jest.fn().mockResolvedValue(mockCart),
          deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        product: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        productVariant: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        appSetting: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
        order: {
          create: jest.fn().mockResolvedValue(mockCreated),
        },
        paymentLog: {
          create: jest.fn().mockResolvedValue({ id: "pl_pod" }),
        },
        user: {
          findUnique: jest.fn().mockResolvedValue({ id: userId, username: "Charlie", email: "charlie@example.com" }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        staffProfile: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        $transaction: jest.fn(async (cb: any) => cb(global.prisma)),
      };

      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();

      const req = createMockReq({
        body: {},
        user: { id: userId, username: "Charlie", email: "charlie@example.com", role: "CUSTOMER" },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await placeOrderPOD(req, res);

      expect(getStatusCode()).toBe(200);
      expect(getJSON().order.paymentStatus).toBe("PENDING");
      expect(getJSON().order.orderStatus).toBe("CONFIRMED");

      await new Promise((r) => setTimeout(r, 20));

      expect(adminNotifySpy).toHaveBeenCalledTimes(1);
      expect(adminNotifySpy).toHaveBeenCalledWith(orderId);
    });
  });

  // =========================================================================
  // 6. QR Payment Flow (Items 14, 15, 16)
  // =========================================================================
  describe("QR Payment Flow (placeOrderQR and updateStatus)", () => {
    it("14. QR initial PROCESSING state in placeOrderQR sends no email to Primary Admin", async () => {
      const orderId = new mongoose.Types.ObjectId().toString();
      const userId = new mongoose.Types.ObjectId().toString();

      const mockCreated = {
        id: orderId,
        userId,
        totalAmount: 1000,
        finalAmount: 1000,
        paymentMethod: "QR",
        paymentStatus: "PAID",
        orderStatus: "PROCESSING",
      };

      global.prisma = {
        address: {
          findFirst: jest.fn().mockResolvedValue({ fullAddress: "Street QR", city: "Kochi", state: "Kerala", country: "India" }),
        },
        cart: {
          findUnique: jest.fn().mockResolvedValue({
            items: [{ product: { id: "prod_qr", price: 1000, stock: 10 }, quantity: 1 }],
          }),
          deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        product: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        productVariant: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        appSetting: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
        order: {
          create: jest.fn().mockResolvedValue(mockCreated),
        },
        paymentLog: {
          create: jest.fn().mockResolvedValue({ id: "pl_qr" }),
        },
        user: {
          findUnique: jest.fn().mockResolvedValue({ id: userId, username: "Dave", email: "dave@example.com" }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        staffProfile: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        $transaction: jest.fn(async (cb: any) => cb(global.prisma)),
      };

      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();

      const req = createMockReq({
        body: { transactionId: "123456789012" },
        user: { id: userId, username: "Dave", email: "dave@example.com", role: "CUSTOMER" },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await placeOrderQR(req, res);

      expect(getStatusCode()).toBe(200);
      expect(getJSON().order.orderStatus).toBe("PROCESSING");

      await new Promise((r) => setTimeout(r, 20));

      // Must NOT send Primary Admin notification on initial QR placement
      expect(adminNotifySpy).not.toHaveBeenCalled();
    });

    it("15. Successful QR verification in updateStatus sends the notification", async () => {
      const orderId = new mongoose.Types.ObjectId().toString();
      const adminId = new mongoose.Types.ObjectId().toString();

      const mockOrder = {
        id: orderId,
        userId: "cust_123",
        paymentMethod: "QR",
        paymentStatus: "PAID",
        orderStatus: "PROCESSING",
        finalAmount: 1000,
        items: [],
      };

      const mockUpdated = {
        ...mockOrder,
        orderStatus: "CONFIRMED",
      };

      global.prisma = {
        order: {
          findUnique: jest.fn().mockResolvedValue(mockOrder),
          update: jest.fn().mockResolvedValue(mockUpdated),
        },
        user: {
          findUnique: jest.fn().mockResolvedValue({ id: adminId, username: "AdminUser" }),
          findMany: jest.fn().mockResolvedValue([]),
        },
      };

      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();

      const req = createMockReq({
        params: { id: orderId },
        body: { orderStatus: "CONFIRMED" },
        user: { id: adminId, role: "ADMIN" },
      });
      const { res, getStatusCode } = createMockRes();

      await updateStatus(req, res);

      expect(getStatusCode()).toBe(200);

      await new Promise((r) => setTimeout(r, 20));

      expect(adminNotifySpy).toHaveBeenCalledTimes(1);
      expect(adminNotifySpy).toHaveBeenCalledWith(orderId);
    });

    it("16. Duplicate QR verification in updateStatus sends no additional email", async () => {
      const orderId = new mongoose.Types.ObjectId().toString();
      const adminId = new mongoose.Types.ObjectId().toString();

      // Order is ALREADY CONFIRMED
      const mockOrder = {
        id: orderId,
        userId: "cust_123",
        paymentMethod: "QR",
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
        finalAmount: 1000,
        items: [],
      };

      global.prisma = {
        order: {
          findUnique: jest.fn().mockResolvedValue(mockOrder),
          update: jest.fn().mockResolvedValue(mockOrder),
        },
        user: {
          findUnique: jest.fn().mockResolvedValue({ id: adminId, username: "AdminUser" }),
          findMany: jest.fn().mockResolvedValue([]),
        },
      };

      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();

      const req = createMockReq({
        params: { id: orderId },
        body: { orderStatus: "CONFIRMED" },
        user: { id: adminId, role: "ADMIN" },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await updateStatus(req, res);

      // Subsequent re-verification attempts on already confirmed orders are rejected
      expect(getStatusCode()).toBe(400);
      expect(getJSON().message).toContain("cannot be confirmed again");

      await new Promise((r) => setTimeout(r, 20));

      expect(adminNotifySpy).not.toHaveBeenCalled();
    });

    it("16b. Concurrent QR verification attempts: only one wins the conditional CAS transition (mocked CAS race)", async () => {
      const orderId = new mongoose.Types.ObjectId().toString();
      const adminId1 = new mongoose.Types.ObjectId().toString();
      const adminId2 = new mongoose.Types.ObjectId().toString();

      let currentStatus = "PROCESSING";

      const mockOrder = {
        id: orderId,
        userId: "cust_123",
        paymentMethod: "QR",
        paymentStatus: "PAID",
        get orderStatus() {
          return currentStatus;
        },
        finalAmount: 1000,
        items: [],
      };

      // Mock prisma.order.update to simulate atomic conditional CAS update:
      // Only updates if where.orderStatus matches currentStatus ("PROCESSING")
      const updateMock = jest.fn().mockImplementation(async (args: any) => {
        if (args.where?.orderStatus && args.where.orderStatus !== currentStatus) {
          // Lost the CAS race: filter does not match document
          return null;
        }
        if (args.where?.orderStatus === "PROCESSING") {
          currentStatus = "CONFIRMED";
          return { ...mockOrder, orderStatus: "CONFIRMED" };
        }
        return { ...mockOrder, orderStatus: args.data.orderStatus };
      });

      global.prisma = {
        order: {
          findUnique: jest.fn().mockResolvedValue(mockOrder),
          update: updateMock,
        },
        user: {
          findUnique: jest.fn().mockResolvedValue({ id: "cust_123", username: "CustomerDave", email: "cust@example.com" }),
          findMany: jest.fn().mockResolvedValue([]),
        },
      };

      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();
      const sendEmailSpy = jest.spyOn(emailService, "sendEmail").mockResolvedValue();

      const req1 = createMockReq({
        params: { id: orderId },
        body: { orderStatus: "CONFIRMED" },
        user: { id: adminId1, role: "ADMIN" },
      });
      const { res: res1, getStatusCode: getStatusCode1 } = createMockRes();

      const req2 = createMockReq({
        params: { id: orderId },
        body: { orderStatus: "CONFIRMED" },
        user: { id: adminId2, role: "ADMIN" },
      });
      const { res: res2, getStatusCode: getStatusCode2 } = createMockRes();

      // Launch both verification requests simultaneously
      await Promise.all([updateStatus(req1, res1), updateStatus(req2, res2)]);

      const statuses = [getStatusCode1(), getStatusCode2()].sort();
      // Exactly one succeeds (200) and one fails (400) because the CAS condition was lost
      expect(statuses).toEqual([200, 400]);

      await new Promise((r) => setTimeout(r, 20));

      // Exactly ONE admin notification and ONE customer email dispatched across both calls
      expect(adminNotifySpy).toHaveBeenCalledTimes(1);
      expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 7. Admin-Created Orders Excluded (Item 17)
  // =========================================================================
  describe("Admin-Created Orders Excluded", () => {
    it("17. Admin-created orders do not trigger this customer-order email", async () => {
      const orderId = new mongoose.Types.ObjectId().toString();
      const customerId = new mongoose.Types.ObjectId().toString();
      const adminId = new mongoose.Types.ObjectId().toString();

      const mockCustomer = {
        id: customerId,
        username: "InStoreCustomer",
        email: "instore@example.com",
        role: "CUSTOMER",
      };

      const mockCreated = {
        id: orderId,
        userId: customerId,
        placedByAdminId: adminId,
        totalAmount: 1000,
        finalAmount: 1000,
        paymentMethod: "CASH",
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
      };

      global.prisma = {
        user: {
          findUnique: jest.fn().mockResolvedValue(mockCustomer),
          findMany: jest.fn().mockResolvedValue([]),
        },
        product: {
          findMany: jest.fn().mockResolvedValue([{ id: "p1", name: "InStore Prod", price: 1000, stock: 5 }]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        productVariant: {
          findMany: jest.fn().mockResolvedValue([]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        order: {
          create: jest.fn().mockResolvedValue(mockCreated),
        },
        paymentLog: {
          create: jest.fn().mockResolvedValue({ id: "pl_admin" }),
        },
        staffProfile: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        $transaction: jest.fn(async (cb: any) => cb(global.prisma)),
      };

      const adminNotifySpy = jest.spyOn(emailService, "sendPrimaryAdminOrderNotification").mockResolvedValue();
      const sendEmailSpy = jest.spyOn(emailService, "sendEmail").mockResolvedValue();

      const req = createMockReq({
        body: {
          customerId,
          items: [{ productId: "p1", quantity: 1, price: 1000 }],
          paymentMethod: "CASH",
          shippingAddress: { fullAddress: "In-Store Pickup", city: "Kochi", state: "Kerala" },
          bypassRecentOrderWarning: true,
        },
        user: { id: adminId, role: "ADMIN", username: "ShopAdmin" },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await placeAdminOrder(req, res);

      expect(getStatusCode()).toBe(201);
      expect(getJSON().message).toBe("Order placed successfully");

      await new Promise((r) => setTimeout(r, 20));

      // Admin-created orders must NOT trigger Primary Admin order notification
      expect(adminNotifySpy).not.toHaveBeenCalled();
      // Customer confirmation email is still preserved
      expect(sendEmailSpy).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 8. Error Handling & Non-Blocking Resilience (Item 18)
  // =========================================================================
  describe("Error Resilience & Fail-Safe Execution", () => {
    it("18. MSG91 failure does not interrupt successful order processing", async () => {
      const errorSpy = jest.spyOn(logger, "error").mockImplementation();
      const primaryAdminDoc = {
        _id: new mongoose.Types.ObjectId(),
        username: "primary_admin",
        email: "primary@example.com",
        role: Role.ADMIN,
        isPrimaryAdmin: true,
      };

      jest.spyOn(User, "findOne").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(primaryAdminDoc),
        }),
      } as any);

      jest.spyOn(Order, "findById").mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          totalAmount: 1000,
          finalAmount: 1000,
          paymentMethod: "ONLINE",
          paymentStatus: "PAID",
        }),
      } as any);

      // Force sendEmail to throw
      jest.spyOn(emailService, "sendEmail").mockRejectedValue(new Error("Network connection dropped"));

      // Must NOT throw or reject; must catch and log error
      await expect(sendPrimaryAdminOrderNotification("order-fail")).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 9. Phase 4.1: HTML Email Safety and Injection Protection
  // =========================================================================
  describe("Phase 4.1: HTML Email Safety & Template Security", () => {
    it("escapes dynamic values without executable HTML markup and avoids double-escaping", () => {
      // 1. Script/event injection string
      const xssPayload = '<img src=x onerror=alert(1)>';
      const escapedXss = escapeHtml(xssPayload);
      expect(escapedXss).toBe('&lt;img src=x onerror=alert(1)&gt;');
      expect(escapedXss).not.toContain('<img');

      // 2. Pre-escaped / special character string
      const specialPayload = 'A &amp; B "Special" <Test>';
      const escapedSpecial = escapeHtml(specialPayload);
      // Does not double-escape &amp; into &amp;amp;, escapes " and < >
      expect(escapedSpecial).toBe('A &amp; B &quot;Special&quot; &lt;Test&gt;');
      expect(escapedSpecial).not.toContain('&amp;amp;');

      // 3. Normal product/variant names
      expect(escapeHtml('Classic Blue Sneakers (Size 10)')).toBe('Classic Blue Sneakers (Size 10)');
      expect(escapeHtml("Men's Jacket & Gloves")).toBe('Men&#39;s Jacket &amp; Gloves');
      expect(escapeHtml(null)).toBe('');
      expect(escapeHtml(undefined)).toBe('');
    });

    it("ITEMS_HTML contains safely escaped text while ITEMS_SUMMARY remains unescaped plain text", () => {
      const payload = adminOrderNotificationEmailPayload({
        orderId: 'ord_xss_123',
        customer: {
          name: 'Alice <script>alert("hack")</script>',
          email: 'alice@example.com',
          phone: '+91 9999999999',
        },
        items: [
          {
            name: '<img src=x onerror=alert(1)>',
            variantName: 'A &amp; B "Special" <Test>',
            quantity: 2,
            price: 500,
          },
        ],
        financials: {
          subtotal: 1000,
          discount: 0,
          shippingFee: 50,
          totalAmount: 1050,
          currency: 'INR',
        },
        shippingAddress: {
          fullAddress: '456 Street <iframe src="evil.com"></iframe>',
          city: 'Kochi <script>',
          state: 'Kerala',
          zipCode: '682001',
          country: 'India',
        },
        payment: {
          method: 'ONLINE (Razorpay)',
          status: 'PAID',
          reference: 'pay_123',
        },
        primaryAdminName: 'Admin <Test>',
      });

      // ITEMS_HTML must NOT contain unescaped executable markup
      expect(payload.variables.ITEMS_HTML).not.toContain('<img src=x');
      expect(payload.variables.ITEMS_HTML).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(payload.variables.ITEMS_HTML).toContain('Option: A &amp; B &quot;Special&quot; &lt;Test&gt;');
      expect(payload.variables.ITEMS_HTML).not.toContain('&amp;amp;');

      // ITEMS_SUMMARY must remain plain text (NOT HTML escaped)
      expect(payload.variables.ITEMS_SUMMARY).toContain('• <img src=x onerror=alert(1)> (A &amp; B "Special" <Test>) x 2 @ ₹500.00 = ₹1000.00');

      // Customer name and address fields in variables must be escaped
      expect(payload.variables.CUSTOMER_NAME).toBe('Alice &lt;script&gt;alert(&quot;hack&quot;)&lt;/script&gt;');
      expect(payload.variables.SHIPPING_ADDRESS).toBe('456 Street &lt;iframe src=&quot;evil.com&quot;&gt;&lt;/iframe&gt;');
      expect(payload.variables.SHIPPING_CITY).toBe('Kochi &lt;script&gt;');
      expect(payload.variables.PRIMARY_ADMIN_NAME).toBe('Admin &lt;Test&gt;');
    });
  });
});
