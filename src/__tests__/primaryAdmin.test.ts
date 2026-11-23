// src/__tests__/primaryAdmin.test.ts
//
// Comprehensive automated test suite for Phase 2: Primary Admin Backend Implementation.
// Covers Data Model & Index, Admin Creation, Promotion, Deletion, API & Permissions,
// Response Projections, and Migration Logic.

import { Request, Response } from "express";
import mongoose from "mongoose";
import { User, StaffProfile, AppSetting } from "../models/mongoose";
import {
  createAdminUser,
  setPrimaryAdmin,
  deleteUser,
  getAllUsers,
} from "../controllers/admin.controller";
import { signup } from "../controllers/auth.controller";
import { profileData } from "../controllers/profileAdmin.controller";
import { getSuperAdminSummary, getAdminUser } from "../controllers/superAdmin.controller";
import { adminMiddleware } from "../middleware/admin.middleware";
import { inspectPrimaryAdminState, runMigration } from "../scripts/migratePrimaryAdmin";

jest.mock("../utils/auditLog", () => ({
  createAuditLog: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../config/tokens", () => ({
  generateToken: jest.fn().mockResolvedValue({ accessToken: "mock-token", refreshToken: "mock-refresh" }),
  clearCookie: jest.fn(),
  verifyRefreshToken: jest.fn(),
}));

// Mock helpers for Express Request/Response
const createMockReq = (overrides: Partial<Request> = {}): Request => {
  const defaultUserId = new mongoose.Types.ObjectId().toString();
  return {
    params: {},
    query: {},
    body: {},
    user: { id: defaultUserId, email: "actor@example.com", role: "ADMIN" },
    headers: {},
    socket: {} as any,
    ...overrides,
  } as unknown as Request;
};

const createMockRes = (): {
  res: Response;
  status: jest.Mock;
  json: jest.Mock;
  getStatusCode: () => number;
  getJSON: () => any;
} => {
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

  const res = {
    status: statusMock,
    json: jsonMock,
    cookie: jest.fn(),
    clearCookie: jest.fn(),
    statusCode: 200,
  } as unknown as Response;

  return {
    res,
    status: statusMock,
    json: jsonMock,
    getStatusCode: () => statusCode,
    getJSON: () => jsonBody,
  };
};

const getCreatedDoc = (spy: jest.SpyInstance, callIndex = 0) => {
  const arg = spy.mock.calls[callIndex]?.[0];
  return Array.isArray(arg) ? arg[0] : arg;
};

describe("--- Primary Admin Backend Implementation Tests ---", () => {
  let defaultMockSession: any;

  beforeEach(() => {
    defaultMockSession = {
      withTransaction: jest.fn(async (fn: any) => {
        return await fn();
      }),
      endSession: jest.fn(),
    };
    jest.spyOn(mongoose, "startSession").mockResolvedValue(defaultMockSession as any);
    jest.spyOn(AppSetting, "findOneAndUpdate").mockResolvedValue({
      key: "PRIMARY_ADMIN_COORDINATION",
      value: { sequence: 1 },
    } as any);
    jest.spyOn(AppSetting, "aggregate").mockResolvedValue([] as any);
    jest.spyOn(AppSetting, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        key: "PRIMARY_ADMIN_COORDINATION",
        value: { initializedAt: new Date(), status: "INITIALIZED" },
      }),
    } as any);
    jest.spyOn(AppSetting.collection, "indexes").mockResolvedValue([
      { key: { key: 1 }, unique: true, name: "key_1" },
    ] as any);
    jest.spyOn(AppSetting.collection, "createIndex").mockResolvedValue("key_1" as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // =========================================================================
  // 1. DATA MODEL AND INDEX SCHEMA VERIFICATION
  // =========================================================================
  describe("1. Data Model and Index Schema", () => {
    it("should have isPrimaryAdmin field on UserSchema with default value false", () => {
      const isPrimaryAdminPath: any = User.schema.path("isPrimaryAdmin");
      expect(isPrimaryAdminPath).toBeDefined();
      expect(isPrimaryAdminPath.instance).toBe("Boolean");
      expect(isPrimaryAdminPath.defaultValue).toBe(false);
    });

    it("should define the unique partial index 'uniq_primary_admin_only' with role ADMIN filter", () => {
      const indexes = User.schema.indexes();
      const primaryAdminIndex = indexes.find(
        ([fields, options]) => options?.name === "uniq_primary_admin_only" || fields.isPrimaryAdmin === 1
      );

      expect(primaryAdminIndex).toBeDefined();
      const [fields, options] = primaryAdminIndex!;

      expect(fields).toEqual({ isPrimaryAdmin: 1 });
      expect(options?.unique).toBe(true);
      expect(options?.name).toBe("uniq_primary_admin_only");
      expect(options?.partialFilterExpression).toEqual({
        role: "ADMIN",
        isPrimaryAdmin: true,
      });
    });

    it("index specification permits multiple ordinary Admins and non-Admins with isPrimaryAdmin=false", () => {
      const indexes = User.schema.indexes();
      const [, options] = indexes.find(([f, o]) => o?.name === "uniq_primary_admin_only")!;
      const filter = options?.partialFilterExpression as any;

      // Documents with isPrimaryAdmin: false do not match the partial filter
      const docAdminFalse = { role: "ADMIN", isPrimaryAdmin: false };
      const docCustomerTrue = { role: "CUSTOMER", isPrimaryAdmin: true };

      const matchesFilter = (doc: any) => doc.role === filter.role && doc.isPrimaryAdmin === filter.isPrimaryAdmin;

      expect(matchesFilter(docAdminFalse)).toBe(false);
      expect(matchesFilter(docCustomerTrue)).toBe(false);
      expect(matchesFilter({ role: "ADMIN", isPrimaryAdmin: true })).toBe(true);
    });
  });

  // =========================================================================
  // 2. AUTOMATIC PRIMARY ADMIN ASSIGNMENT DURING ADMIN CREATION
  // =========================================================================
  describe("2. Automatic Primary Admin Assignment", () => {
    describe("createAdminUser", () => {
      it("should assign isPrimaryAdmin=true when creating the first ADMIN account", async () => {
        jest.spyOn(User, "findOne").mockResolvedValue(null as any);
        jest.spyOn(User, "countDocuments").mockResolvedValue(0);
        const createSpy = jest.spyOn(User, "create").mockResolvedValue({
          id: "new-admin-1",
          username: "FirstAdmin",
          email: "first@example.com",
          role: "ADMIN",
          isPrimaryAdmin: true,
        } as any);

        const req = createMockReq({
          body: {
            username: "FirstAdmin",
            email: "first@example.com",
            phone: "9876543210",
            password: "Password@123",
            role: "ADMIN",
          },
        });
        const { res, getJSON, getStatusCode } = createMockRes();

        await createAdminUser(req, res);

        expect(getStatusCode()).toBe(200);
        expect(getCreatedDoc(createSpy)).toMatchObject({
          role: "ADMIN",
          isPrimaryAdmin: true,
        });
        expect(getJSON().message).toContain("User created successfully with role: ADMIN");
      });

      it("should assign isPrimaryAdmin=false when creating a second or subsequent ADMIN account", async () => {
        jest.spyOn(User, "findOne").mockResolvedValue(null as any);
        jest.spyOn(User, "countDocuments").mockResolvedValue(1); // 1 admin already exists
        const createSpy = jest.spyOn(User, "create").mockResolvedValue({
          id: "new-admin-2",
          username: "SecondAdmin",
          email: "second@example.com",
          role: "ADMIN",
          isPrimaryAdmin: false,
        } as any);

        const req = createMockReq({
          body: {
            username: "SecondAdmin",
            email: "second@example.com",
            phone: "9876543211",
            password: "Password@123",
            role: "ADMIN",
          },
        });
        const { res, getStatusCode } = createMockRes();

        await createAdminUser(req, res);

        expect(getStatusCode()).toBe(200);
        expect(getCreatedDoc(createSpy)).toMatchObject({
          role: "ADMIN",
          isPrimaryAdmin: false,
        });
      });

      it("should assign isPrimaryAdmin=false when creating CUSTOMER or non-ADMIN role even if 0 admins exist", async () => {
        jest.spyOn(User, "findOne").mockResolvedValue(null as any);
        jest.spyOn(User, "countDocuments").mockResolvedValue(0);
        const createSpy = jest.spyOn(User, "create").mockResolvedValue({} as any);

        const req = createMockReq({
          body: {
            username: "CustomerUser",
            email: "customer@example.com",
            phone: "9876543212",
            password: "Password@123",
            role: "CUSTOMER",
          },
        });
        const { res } = createMockRes();

        await createAdminUser(req, res);

        expect(createSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            role: "CUSTOMER",
            isPrimaryAdmin: false,
          })
        );
      });

      it("should assign isPrimaryAdmin=true if all previous admins were deleted (count=0)", async () => {
        jest.spyOn(User, "findOne").mockResolvedValue(null as any);
        // Simulating that previous admins were deleted, so count is now 0 again
        jest.spyOn(User, "countDocuments").mockResolvedValue(0);
        const createSpy = jest.spyOn(User, "create").mockResolvedValue({} as any);

        const req = createMockReq({
          body: {
            username: "NewSoleAdmin",
            email: "newsole@example.com",
            phone: "9876543213",
            password: "Password@123",
            role: "ADMIN",
          },
        });
        const { res } = createMockRes();

        await createAdminUser(req, res);

        expect(getCreatedDoc(createSpy)).toMatchObject({
          role: "ADMIN",
          isPrimaryAdmin: true,
        });
      });

      it("should handle concurrent first-Admin creation race condition by falling back to ordinary Admin", async () => {
        jest.spyOn(User, "findOne").mockResolvedValue(null as any);
        jest.spyOn(User, "countDocuments").mockResolvedValue(0);

        // Simulate MongoDB E11000 duplicate key error on uniq_primary_admin_only index for the 1st attempt
        const mongoDuplicateKeyError = new Error("E11000 duplicate key error collection: test.users index: uniq_primary_admin_only dup key: { isPrimaryAdmin: true }");
        (mongoDuplicateKeyError as any).code = 11000;
        (mongoDuplicateKeyError as any).name = "MongoServerError";
        (mongoDuplicateKeyError as any).keyPattern = { isPrimaryAdmin: 1 };

        const createSpy = jest.spyOn(User, "create");
        createSpy.mockRejectedValueOnce(mongoDuplicateKeyError);
        createSpy.mockResolvedValueOnce({
          id: "concurrent-admin-2",
          username: "ConcurrentAdmin",
          email: "concurrent@example.com",
          role: "ADMIN",
          isPrimaryAdmin: false,
        } as any);

        const req = createMockReq({
          body: {
            username: "ConcurrentAdmin",
            email: "concurrent@example.com",
            phone: "9876543214",
            password: "Password@123",
            role: "ADMIN",
          },
        });
        const { res, getStatusCode, getJSON } = createMockRes();

        await createAdminUser(req, res);

        expect(getStatusCode()).toBe(200);
        // Verify second attempt was invoked with isPrimaryAdmin: false
        expect(createSpy).toHaveBeenCalledTimes(2);
        expect(getCreatedDoc(createSpy, 0)).toMatchObject({ isPrimaryAdmin: true });
        expect(getCreatedDoc(createSpy, 1)).toMatchObject({ isPrimaryAdmin: false });
        expect(getJSON().message).toContain("User created successfully with role: ADMIN");
      });

      it("should not swallow unrelated duplicate-key errors like email conflicts", async () => {
        jest.spyOn(User, "findOne").mockResolvedValue(null as any);
        jest.spyOn(User, "countDocuments").mockResolvedValue(0);

        const emailConflictError = new Error("E11000 duplicate key error collection: test.users index: email_1 dup key: { email: 'dup@example.com' }");
        (emailConflictError as any).code = 11000;
        (emailConflictError as any).name = "MongoServerError";
        (emailConflictError as any).keyPattern = { email: 1 };

        jest.spyOn(User, "create").mockRejectedValue(emailConflictError);

        const req = createMockReq({
          body: {
            username: "DupEmailAdmin",
            email: "dup@example.com",
            phone: "9876543215",
            password: "Password@123",
            role: "ADMIN",
          },
        });
        const { res, getStatusCode } = createMockRes();

        await createAdminUser(req, res);

        expect(getStatusCode()).toBe(500);
      });
    });

    describe("Initial signup in auth.controller.ts", () => {
      it("should designate initial signup as Primary Admin when no admin exists", async () => {
        const validId = new mongoose.Types.ObjectId().toString();
        jest.spyOn(User, "findOne").mockResolvedValue(null as any);
        jest.spyOn(User, "findByIdAndUpdate").mockResolvedValue({} as any);
        const createSpy = jest.spyOn(User, "create").mockResolvedValue({
          id: validId,
          _id: new mongoose.Types.ObjectId(validId),
          username: "SignupAdmin",
          email: "signup@example.com",
          role: "ADMIN",
          isPrimaryAdmin: true,
        } as any);

        const req = createMockReq({
          body: {
            username: "SignupAdmin",
            email: "signup@example.com",
            phone: "9876543220",
            password: "Password@123",
          },
        });
        const { res, getStatusCode, getJSON } = createMockRes();

        await signup(req, res);

        expect(getStatusCode()).toBe(201);
        expect(getCreatedDoc(createSpy)).toMatchObject({
          role: "ADMIN",
          isPrimaryAdmin: true,
        });
        expect(getJSON().message).toContain("Admin User created successfully");
      });

      it("should make subsequent signups CUSTOMER with isPrimaryAdmin=false when an admin exists", async () => {
        const validId = new mongoose.Types.ObjectId().toString();
        jest.spyOn(User, "findOne").mockImplementation(((query: any) => {
          if (query?.role === "ADMIN") return Promise.resolve({ id: "existing-admin" } as any);
          return Promise.resolve(null as any);
        }) as any);
        jest.spyOn(User, "findByIdAndUpdate").mockResolvedValue({} as any);

        const createSpy = jest.spyOn(User, "create").mockResolvedValue({
          id: validId,
          _id: new mongoose.Types.ObjectId(validId),
          username: "SignupCust",
          email: "cust@example.com",
          role: "CUSTOMER",
          isPrimaryAdmin: false,
        } as any);

        const req = createMockReq({
          body: {
            username: "SignupCust",
            email: "cust@example.com",
            phone: "9876543221",
            password: "Password@123",
          },
        });
        const { res, getStatusCode, getJSON } = createMockRes();

        await signup(req, res);

        expect(getStatusCode()).toBe(201);
        expect(getCreatedDoc(createSpy)).toMatchObject({
          role: "CUSTOMER",
          isPrimaryAdmin: false,
        });
        expect(getJSON().message).toContain("User created successfully");
      });
    });
  });

  // =========================================================================
  // 3. PRIMARY ADMIN PROMOTION API
  // =========================================================================
  describe("3. Primary Admin Promotion API (PATCH /api/admin/users/:id/primary)", () => {
    it("should return 404 when target user does not exist", async () => {
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue(null),
      } as any);

      const req = createMockReq({ params: { id: "non-existent-id" } });
      const { res, getStatusCode, getJSON } = createMockRes();

      await setPrimaryAdmin(req, res);

      expect(getStatusCode()).toBe(404);
      expect(getJSON().message).toBe("User not found.");
    });

    it("should reject promotion if target user is CUSTOMER", async () => {
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: "cust-1",
          role: "CUSTOMER",
          isPrimaryAdmin: false,
        }),
      } as any);

      const req = createMockReq({ params: { id: "cust-1" } });
      const { res, getStatusCode, getJSON } = createMockRes();

      await setPrimaryAdmin(req, res);

      expect(getStatusCode()).toBe(400);
      expect(getJSON().message).toContain("Only eligible Admin accounts can be designated as Primary Admin");
    });

    it("should reject promotion if target user is STAFF", async () => {
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: "staff-1",
          role: "STAFF",
          isPrimaryAdmin: false,
        }),
      } as any);

      const req = createMockReq({ params: { id: "staff-1" } });
      const { res, getStatusCode, getJSON } = createMockRes();

      await setPrimaryAdmin(req, res);

      expect(getStatusCode()).toBe(400);
      expect(getJSON().message).toContain("Only eligible Admin accounts can be designated as Primary Admin");
    });

    it("should reject promotion if target user is SUPER_ADMIN", async () => {
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: "super-1",
          role: "SUPER_ADMIN",
          isPrimaryAdmin: false,
        }),
      } as any);

      const req = createMockReq({ params: { id: "super-1" } });
      const { res, getStatusCode, getJSON } = createMockRes();

      await setPrimaryAdmin(req, res);

      expect(getStatusCode()).toBe(400);
      expect(getJSON().message).toContain("Only eligible Admin accounts can be designated as Primary Admin");
    });

    it("should return idempotent 200 if target user is already Primary Admin", async () => {
      const alreadyPrimaryAdmin = {
        id: "admin-1",
        username: "CurrentPrimary",
        role: "ADMIN",
        isPrimaryAdmin: true,
      };
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue(alreadyPrimaryAdmin),
      } as any);

      const startSessionSpy = jest.spyOn(mongoose, "startSession");

      const req = createMockReq({ params: { id: "admin-1" } });
      const { res, getStatusCode, getJSON } = createMockRes();

      await setPrimaryAdmin(req, res);

      expect(getStatusCode()).toBe(200);
      expect(getJSON().message).toBe("User is already designated as Primary Admin.");
      expect(getJSON().user.id).toBe("admin-1");
      // Must not initiate a session or transaction for a no-op
      expect(startSessionSpy).not.toHaveBeenCalled();
    });

    it("should transfer Primary Admin designation inside a transaction safely", async () => {
      const targetAdmin = {
        id: "admin-2",
        username: "NewPrimary",
        email: "newprimary@example.com",
        phone: "9876543230",
        role: "ADMIN",
        isPrimaryAdmin: false,
      };

      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue(targetAdmin),
      } as any);

      const updateManySpy = jest.spyOn(User, "updateMany").mockResolvedValue({} as any);
      const findOneAndUpdateSpy = jest.spyOn(User, "findOneAndUpdate").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          ...targetAdmin,
          isPrimaryAdmin: true,
        }),
      } as any);

      const mockSession = {
        withTransaction: jest.fn(async (fn: any) => {
          await fn();
        }),
        endSession: jest.fn(),
      };
      jest.spyOn(mongoose, "startSession").mockResolvedValue(mockSession as any);

      const req = createMockReq({ params: { id: "admin-2" } });
      const { res, getStatusCode, getJSON } = createMockRes();

      await setPrimaryAdmin(req, res);

      expect(getStatusCode()).toBe(200);
      expect(mockSession.withTransaction).toHaveBeenCalled();
      expect(updateManySpy).toHaveBeenCalledWith(
        { isPrimaryAdmin: true },
        { $set: { isPrimaryAdmin: false } },
        { session: mockSession }
      );
      expect(findOneAndUpdateSpy).toHaveBeenCalledWith(
        { _id: "admin-2", role: "ADMIN" },
        { $set: { isPrimaryAdmin: true } },
        { session: mockSession, new: true }
      );
      expect(mockSession.endSession).toHaveBeenCalled();
      expect(getJSON().message).toBe("Primary Admin designated successfully.");
      expect(getJSON().user.isPrimaryAdmin).toBe(true);
    });

    it("should return 409 Conflict if a concurrent promotion transaction conflict or duplicate key occurs", async () => {
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: "admin-3",
          role: "ADMIN",
          isPrimaryAdmin: false,
        }),
      } as any);

      const conflictErr = new Error("WriteConflict in transaction");
      (conflictErr as any).code = 11000;
      (conflictErr as any).name = "MongoServerError";

      const mockSession = {
        withTransaction: jest.fn().mockRejectedValue(conflictErr),
        endSession: jest.fn(),
      };
      jest.spyOn(mongoose, "startSession").mockResolvedValue(mockSession as any);

      const req = createMockReq({ params: { id: "admin-3" } });
      const { res, getStatusCode, getJSON } = createMockRes();

      await setPrimaryAdmin(req, res);

      expect(getStatusCode()).toBe(409);
      expect(getJSON().message).toContain("Conflict occurred during Primary Admin designation");
    });
  });

  // =========================================================================
  // 4. PRIMARY ADMIN DELETION PROTECTION
  // =========================================================================
  describe("4. Primary Admin Deletion Protection (DELETE /api/admin/users/:id)", () => {
    it("should allow deleting a non-primary Admin", async () => {
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: "admin-secondary",
          role: "ADMIN",
          isPrimaryAdmin: false,
        }),
      } as any);

      const secondaryAdminId = new mongoose.Types.ObjectId().toString();
      const callerAdminId = new mongoose.Types.ObjectId().toString();
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: secondaryAdminId,
          role: "ADMIN",
          isPrimaryAdmin: false,
        }),
      } as any);

      jest.spyOn(StaffProfile, "find").mockResolvedValue([]);
      jest.spyOn(StaffProfile, "deleteMany").mockResolvedValue({} as any);
      jest.spyOn(User, "deleteMany").mockResolvedValue({} as any);
      const deleteSpy = jest.spyOn(User, "findByIdAndDelete").mockResolvedValue({} as any);

      const req = createMockReq({
        params: { id: secondaryAdminId },
        user: { id: callerAdminId, email: "caller@example.com", role: "ADMIN" },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await deleteUser(req, res);

      expect(getStatusCode()).toBe(200);
      expect(deleteSpy).toHaveBeenCalledWith(secondaryAdminId, expect.anything());
      expect(getJSON().message).toBe("User deleted successfully.");
    });

    it("should block deleting Primary Admin when other Admin accounts exist", async () => {
      const primaryAdminId = new mongoose.Types.ObjectId().toString();
      const callerSuperId = new mongoose.Types.ObjectId().toString();
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: primaryAdminId,
          role: "ADMIN",
          isPrimaryAdmin: true,
        }),
      } as any);

      // Other admin accounts exist
      jest.spyOn(User, "countDocuments").mockResolvedValue(2);

      const staffDeleteSpy = jest.spyOn(StaffProfile, "deleteMany");
      const userDeleteSpy = jest.spyOn(User, "findByIdAndDelete");

      const req = createMockReq({
        params: { id: primaryAdminId },
        user: { id: callerSuperId, email: "super@example.com", role: "SUPER_ADMIN" },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await deleteUser(req, res);

      expect(getStatusCode()).toBe(400);
      expect(getJSON().message).toBe(
        "Cannot delete the Primary Admin while other Admin accounts exist. Please designate another Admin as Primary Admin before deleting this account."
      );
      // Ensure no cascading or account deletions occurred
      expect(staffDeleteSpy).not.toHaveBeenCalled();
      expect(userDeleteSpy).not.toHaveBeenCalled();
    });

    it("should allow deleting Primary Admin if it is the LAST remaining Admin", async () => {
      const lastAdminId = new mongoose.Types.ObjectId().toString();
      const callerSuperId = new mongoose.Types.ObjectId().toString();
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: lastAdminId,
          role: "ADMIN",
          isPrimaryAdmin: true,
        }),
      } as any);

      // No other admins exist (count = 0)
      jest.spyOn(User, "countDocuments").mockResolvedValue(0);

      jest.spyOn(StaffProfile, "find").mockResolvedValue([]);
      jest.spyOn(StaffProfile, "deleteMany").mockResolvedValue({} as any);
      jest.spyOn(User, "deleteMany").mockResolvedValue({} as any);
      const deleteSpy = jest.spyOn(User, "findByIdAndDelete").mockResolvedValue({} as any);

      const req = createMockReq({
        params: { id: lastAdminId },
        user: { id: callerSuperId, email: "super@example.com", role: "SUPER_ADMIN" },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await deleteUser(req, res);

      expect(getStatusCode()).toBe(200);
      expect(deleteSpy).toHaveBeenCalledWith(lastAdminId, expect.anything());
      expect(getJSON().message).toBe("User deleted successfully.");
    });

    it("should preserve self-deletion block for any account", async () => {
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: "admin-actor-1",
          role: "ADMIN",
          isPrimaryAdmin: false,
        }),
      } as any);

      const req = createMockReq({
        params: { id: "admin-actor-1" },
        user: { id: "admin-actor-1", email: "actor@example.com", role: "ADMIN" },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await deleteUser(req, res);

      expect(getStatusCode()).toBe(400);
      expect(getJSON().message).toBe("You cannot delete your own account.");
    });

    it("should preserve SUPER_ADMIN deletion protection", async () => {
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: "super-admin-target",
          role: "SUPER_ADMIN",
          isPrimaryAdmin: false,
        }),
      } as any);

      const req = createMockReq({
        params: { id: "super-admin-target" },
        user: { id: "caller-admin-1", email: "caller@example.com", role: "ADMIN" },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await deleteUser(req, res);

      expect(getStatusCode()).toBe(403);
      expect(getJSON().message).toBe("Cannot delete a Super Admin account.");
    });
  });

  // =========================================================================
  // 5. API PERMISSIONS AND AUTHORIZATION
  // =========================================================================
  describe("5. API Permissions and Authorization", () => {
    it("adminMiddleware allows ADMIN user", () => {
      const req = createMockReq({ user: { id: "a1", email: "a1@test.com", role: "ADMIN" } });
      const { res } = createMockRes();
      const next = jest.fn();

      adminMiddleware(req, res, next);
      expect(next).toHaveBeenCalled();
    });

    it("adminMiddleware allows SUPER_ADMIN user", () => {
      const req = createMockReq({ user: { id: "s1", email: "s1@test.com", role: "SUPER_ADMIN" } });
      const { res } = createMockRes();
      const next = jest.fn();

      adminMiddleware(req, res, next);
      expect(next).toHaveBeenCalled();
    });

    it("adminMiddleware forbids STAFF user with 403", () => {
      const req = createMockReq({ user: { id: "st1", email: "st1@test.com", role: "STAFF" } });
      const { res, getStatusCode, getJSON } = createMockRes();
      const next = jest.fn();

      adminMiddleware(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(getStatusCode()).toBe(403);
      expect(getJSON().message).toContain("Access denied");
    });

    it("adminMiddleware forbids CUSTOMER user with 403", () => {
      const req = createMockReq({ user: { id: "c1", email: "c1@test.com", role: "CUSTOMER" } });
      const { res, getStatusCode, getJSON } = createMockRes();
      const next = jest.fn();

      adminMiddleware(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(getStatusCode()).toBe(403);
      expect(getJSON().message).toContain("Access denied");
    });
  });

  // =========================================================================
  // 6. API RESPONSE PROJECTIONS
  // =========================================================================
  describe("6. API Response Projections", () => {
    it("getAllUsers should select isPrimaryAdmin in projection", async () => {
      const selectSpy = jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({
          skip: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([
              {
                id: "adm-1",
                username: "Adm1",
                email: "adm1@test.com",
                role: "ADMIN",
                isPrimaryAdmin: true,
                createdAt: new Date(),
              },
            ]),
          }),
        }),
      });

      jest.spyOn(User, "find").mockReturnValue({ select: selectSpy } as any);
      jest.spyOn(User, "countDocuments").mockResolvedValue(1);

      const req = createMockReq({ query: { role: "ADMIN" } });
      const { res, getStatusCode, getJSON } = createMockRes();

      await getAllUsers(req, res);

      expect(getStatusCode()).toBe(200);
      expect(selectSpy).toHaveBeenCalledWith("id username email phone role isPrimaryAdmin createdAt");
      expect(getJSON().users[0].isPrimaryAdmin).toBe(true);
    });

    it("profileData should select isPrimaryAdmin in projection", async () => {
      const findUniqueSpy = jest.fn().mockResolvedValue({
        id: "profile-adm-1",
        username: "ProfileAdm",
        email: "prof@test.com",
        role: "ADMIN",
        avatar: "avatar.png",
        phone: "9876543299",
        isPrimaryAdmin: true,
      });

      (globalThis as any).prisma = {
        user: { findUnique: findUniqueSpy },
      };

      const req = createMockReq({ user: { id: "profile-adm-1", email: "prof@test.com", role: "ADMIN" } });
      const { res, getStatusCode, getJSON } = createMockRes();

      await profileData(req, res);

      expect(getStatusCode()).toBe(200);
      expect(findUniqueSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ isPrimaryAdmin: true }),
        })
      );
      expect(getJSON().adminData.isPrimaryAdmin).toBe(true);
    });

    it("getAdminUser in superAdmin.controller.ts should query where: { role: 'ADMIN', isPrimaryAdmin: true }", async () => {
      const findFirstSpy = jest.fn().mockResolvedValue({
        id: "primary-admin-for-super",
        username: "SuperViewAdmin",
        email: "superview@test.com",
        role: "ADMIN",
        isPrimaryAdmin: true,
        phone: "9876543290",
        isVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        _count: { orders: 5 },
      });

      (globalThis as any).prisma = {
        user: { findFirst: findFirstSpy },
      };

      const req = createMockReq();
      const { res, getStatusCode, getJSON } = createMockRes();

      await getAdminUser(req, res);

      expect(getStatusCode()).toBe(200);
      expect(findFirstSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { role: "ADMIN", isPrimaryAdmin: true },
          select: expect.objectContaining({ isPrimaryAdmin: true }),
        })
      );
      expect(getJSON().isPrimaryAdmin).toBe(true);
    });

    it("getSuperAdminSummary in superAdmin.controller.ts should query where: { role: 'ADMIN', isPrimaryAdmin: true }", async () => {
      const findFirstSpy = jest.fn().mockResolvedValue({
        id: "primary-admin-for-summary",
        username: "SummaryAdmin",
        email: "summary@test.com",
        phone: "9876543291",
        createdAt: new Date(),
        isVerified: true,
        isPrimaryAdmin: true,
      });

      (globalThis as any).prisma = {
        user: { count: jest.fn().mockResolvedValue(0), findFirst: findFirstSpy },
        order: {
          count: jest.fn().mockResolvedValue(0),
          aggregate: jest.fn().mockResolvedValue({ _sum: { finalAmount: 0 } }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        product: { count: jest.fn().mockResolvedValue(0) },
      };

      const req = createMockReq();
      const { res, getStatusCode, getJSON } = createMockRes();

      await getSuperAdminSummary(req, res);

      expect(getStatusCode()).toBe(200);
      expect(findFirstSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { role: "ADMIN", isPrimaryAdmin: true },
          select: expect.objectContaining({ isPrimaryAdmin: true }),
        })
      );
      expect(getJSON().adminUser.isPrimaryAdmin).toBe(true);
    });
  });

  // =========================================================================
  // 7. MIGRATION SCRIPT LOGIC
  // =========================================================================
  describe("7. Migration Script Inspection & Logic (Dry-Run & Rules)", () => {
    it("rule 1: when 0 Admin accounts exist, proposedPrimaryAdmin is null and no conflict", async () => {
      jest.spyOn(User, "find").mockImplementation(() => ({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([]),
        }),
        lean: jest.fn().mockResolvedValue([]),
      } as any));

      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);

      const inspection = await inspectPrimaryAdminState();

      expect(inspection.totalAdmins).toBe(0);
      expect(inspection.proposedPrimaryAdmin).toBeNull();
      expect(inspection.conflictDetected).toBe(false);
    });

    it("rule 2: when 1 Admin exists and has no isPrimaryAdmin, proposes that Admin", async () => {
      jest.spyOn(User, "find").mockImplementation(((query: any) => {
        if (query?.role === "ADMIN") {
          return {
            sort: jest.fn().mockReturnValue({
              lean: jest.fn().mockResolvedValue([
                { _id: new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91234"), username: "SoleAdmin", email: "sole@test.com", phone: "123" },
              ]),
            }),
          };
        }
        return { lean: jest.fn().mockResolvedValue([]) };
      }) as any);

      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);

      const inspection = await inspectPrimaryAdminState();

      expect(inspection.totalAdmins).toBe(1);
      expect(inspection.proposedPrimaryAdmin?.username).toBe("SoleAdmin");
      expect(inspection.conflictDetected).toBe(false);
    });

    it("rule 3: when 1 Primary Admin already exists, preserves that designation", async () => {
      const existingId = new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91235");
      jest.spyOn(User, "find").mockImplementation(((query: any) => {
        if (query?.role === "ADMIN") {
          return {
            sort: jest.fn().mockReturnValue({
              lean: jest.fn().mockResolvedValue([
                { _id: existingId, username: "ExistingPrimary", email: "exist@test.com", phone: "123", isPrimaryAdmin: true },
                { _id: new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91236"), username: "AdminTwo", email: "two@test.com", phone: "124", isPrimaryAdmin: false },
              ]),
            }),
          };
        }
        return { lean: jest.fn().mockResolvedValue([]) };
      }) as any);

      jest.spyOn(User.collection, "indexes").mockResolvedValue([
        {
          name: "uniq_primary_admin_only",
          key: { isPrimaryAdmin: 1 },
          unique: true,
          partialFilterExpression: { role: "ADMIN", isPrimaryAdmin: true },
        },
      ] as any);

      const inspection = await inspectPrimaryAdminState();

      expect(inspection.totalAdmins).toBe(2);
      expect(inspection.existingPrimaryAdmins.length).toBe(1);
      expect(inspection.proposedPrimaryAdmin?.id).toBe(existingId.toString());
      expect(inspection.proposedPrimaryAdmin?.reason).toContain("Preserving existing single Primary Admin");
      expect(inspection.conflictDetected).toBe(false);
    });

    it("rule 4: when multiple Admins exist and none is Primary Admin, flags conflict requiring --admin-id", async () => {
      jest.spyOn(User, "find").mockImplementation(((query: any) => {
        if (query?.role === "ADMIN") {
          return {
            sort: jest.fn().mockReturnValue({
              lean: jest.fn().mockResolvedValue([
                { _id: new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91237"), username: "AdminA", phone: "1" },
                { _id: new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91238"), username: "AdminB", phone: "2" },
              ]),
            }),
          };
        }
        return { lean: jest.fn().mockResolvedValue([]) };
      }) as any);

      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);

      const inspection = await inspectPrimaryAdminState();

      expect(inspection.totalAdmins).toBe(2);
      expect(inspection.conflictDetected).toBe(true);
      expect(inspection.conflictMessage).toContain("Multiple ADMIN accounts exist (2) and none is Primary Admin");
    });

    it("rule 5: when multiple Primary Admins exist, flags conflict requiring --admin-id", async () => {
      jest.spyOn(User, "find").mockImplementation(((query: any) => {
        if (query?.role === "ADMIN") {
          return {
            sort: jest.fn().mockReturnValue({
              lean: jest.fn().mockResolvedValue([
                { _id: new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91239"), username: "PrimaryOne", phone: "1", isPrimaryAdmin: true },
                { _id: new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91240"), username: "PrimaryTwo", phone: "2", isPrimaryAdmin: true },
              ]),
            }),
          };
        }
        return { lean: jest.fn().mockResolvedValue([]) };
      }) as any);

      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);

      const inspection = await inspectPrimaryAdminState();

      expect(inspection.existingPrimaryAdmins.length).toBe(2);
      expect(inspection.conflictDetected).toBe(true);
      expect(inspection.conflictMessage).toContain("Multiple Primary Admins detected (2)");
    });

    it("rule 6: when explicit --admin-id is provided, designates that Admin if eligible, or aborts if invalid", async () => {
      const validAdminId = "64b8a2f1b4d2c80012a91241";
      jest.spyOn(User, "find").mockImplementation(((query: any) => {
        if (query?.role === "ADMIN") {
          return {
            sort: jest.fn().mockReturnValue({
              lean: jest.fn().mockResolvedValue([
                { _id: new mongoose.Types.ObjectId(validAdminId), username: "SelectedAdmin", phone: "1" },
                { _id: new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91242"), username: "OtherAdmin", phone: "2" },
              ]),
            }),
          };
        }
        return { lean: jest.fn().mockResolvedValue([]) };
      }) as any);

      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);

      // Valid ID
      const validInspection = await inspectPrimaryAdminState(validAdminId);
      expect(validInspection.conflictDetected).toBe(false);
      expect(validInspection.proposedPrimaryAdmin?.id).toBe(validAdminId);

      // Invalid ID
      const invalidInspection = await inspectPrimaryAdminState("non-existent-id");
      expect(invalidInspection.conflictDetected).toBe(true);
      expect(invalidInspection.conflictMessage).toContain("not a valid eligible ADMIN account");
    });

    it("rule 7: when an index exists with incompatible definition, flags conflict", async () => {
      jest.spyOn(User, "find").mockImplementation(() => ({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        lean: jest.fn().mockResolvedValue([]),
      } as any));

      // Incompatible index definition (missing unique and partial filter)
      jest.spyOn(User.collection, "indexes").mockResolvedValue([
        {
          name: "uniq_primary_admin_only",
          key: { isPrimaryAdmin: 1 },
          unique: false,
        },
      ] as any);

      const inspection = await inspectPrimaryAdminState();

      expect(inspection.indexStatus.exists).toBe(true);
      expect(inspection.indexStatus.isCompatible).toBe(false);
      expect(inspection.conflictDetected).toBe(true);
      expect(inspection.conflictMessage).toContain("incompatible definition");
    });
  });

  // =========================================================================
  // 8. CONCURRENCY COORDINATION & RACE PREVENTION (PHASE 2.1)
  // =========================================================================
  describe("8. Concurrency Coordination & Race Prevention (Phase 2.1)", () => {
    it("coordinates Admin lifecycle mutations on shared coordination document", async () => {
      const lockSpy = jest.spyOn(AppSetting, "findOneAndUpdate");
      jest.spyOn(User, "findOne").mockResolvedValue(null as any);
      jest.spyOn(User, "countDocuments").mockResolvedValue(0);
      jest.spyOn(User, "create").mockResolvedValue({} as any);

      const req = createMockReq({
        body: {
          username: "CoordAdmin",
          email: "coord@example.com",
          phone: "9876543299",
          password: "Password@123",
          role: "ADMIN",
        },
      });
      const { res } = createMockRes();

      await createAdminUser(req, res);

      expect(lockSpy).toHaveBeenCalledWith(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        expect.objectContaining({ $set: expect.objectContaining({ value: expect.objectContaining({ action: "CREATE_ADMIN" }) }) }),
        expect.objectContaining({ upsert: false, session: expect.anything() })
      );
    });

    it("prevents race condition: Scenario A (delete finishes first, concurrent create sees 0 admins and becomes Primary)", async () => {
      // 1. Admin A is the sole Primary Admin and is deleted
      const adminAId = new mongoose.Types.ObjectId().toString();
      const superCallerId = new mongoose.Types.ObjectId().toString();

      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: adminAId,
          role: "ADMIN",
          isPrimaryAdmin: true,
        }),
      } as any);
      jest.spyOn(User, "countDocuments").mockResolvedValue(0); // 0 other admins
      jest.spyOn(StaffProfile, "find").mockResolvedValue([]);
      jest.spyOn(StaffProfile, "deleteMany").mockResolvedValue({} as any);
      jest.spyOn(User, "deleteMany").mockResolvedValue({} as any);
      const deleteSpy = jest.spyOn(User, "findByIdAndDelete").mockResolvedValue({} as any);

      const delReq = createMockReq({
        params: { id: adminAId },
        user: { id: superCallerId, email: "super@example.com", role: "SUPER_ADMIN" },
      });
      const { res: delRes, getStatusCode: getDelStatus } = createMockRes();
      await deleteUser(delReq, delRes);
      expect(getDelStatus()).toBe(200);
      expect(deleteSpy).toHaveBeenCalled();

      // 2. Concurrent createAdminUser runs after delete commits, sees count=0 and becomes Primary Admin
      jest.spyOn(User, "findOne").mockResolvedValue(null as any);
      jest.spyOn(User, "countDocuments").mockResolvedValue(0);
      const createSpy = jest.spyOn(User, "create").mockResolvedValue({} as any);

      const createReq = createMockReq({
        body: {
          username: "AdminB",
          email: "adminb@example.com",
          phone: "9876543298",
          password: "Password@123",
          role: "ADMIN",
        },
      });
      const { res: createRes, getStatusCode: getCreateStatus } = createMockRes();
      await createAdminUser(createReq, createRes);

      expect(getCreateStatus()).toBe(200);
      expect(getCreatedDoc(createSpy)).toMatchObject({
        role: "ADMIN",
        isPrimaryAdmin: true,
      });
    });

    it("prevents race condition: Scenario B (create finishes first, concurrent delete sees new admin and blocks deletion)", async () => {
      // 1. Concurrent createAdminUser runs first, creating Admin B with isPrimaryAdmin: false
      jest.spyOn(User, "findOne").mockResolvedValue(null as any);
      jest.spyOn(User, "countDocuments").mockImplementation(((query: any) => {
        if (query?.isPrimaryAdmin) return Promise.resolve(1); // Admin A is still Primary
        return Promise.resolve(1); // 1 admin already exists
      }) as any);
      const createSpy = jest.spyOn(User, "create").mockResolvedValue({} as any);

      const createReq = createMockReq({
        body: {
          username: "AdminB",
          email: "adminb@example.com",
          phone: "9876543297",
          password: "Password@123",
          role: "ADMIN",
        },
      });
      const { res: createRes, getStatusCode: getCreateStatus } = createMockRes();
      await createAdminUser(createReq, createRes);

      expect(getCreateStatus()).toBe(200);
      expect(getCreatedDoc(createSpy)).toMatchObject({
        role: "ADMIN",
        isPrimaryAdmin: false,
      });

      // 2. Concurrent deleteUser runs next, sees Admin B exists (otherAdminCount = 1) and blocks deletion
      const adminAId = new mongoose.Types.ObjectId().toString();
      const superCallerId = new mongoose.Types.ObjectId().toString();

      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: adminAId,
          role: "ADMIN",
          isPrimaryAdmin: true,
        }),
      } as any);
      jest.spyOn(User, "countDocuments").mockResolvedValue(1); // Admin B exists!
      const staffDeleteSpy = jest.spyOn(StaffProfile, "deleteMany");
      const userDeleteSpy = jest.spyOn(User, "findByIdAndDelete");

      const delReq = createMockReq({
        params: { id: adminAId },
        user: { id: superCallerId, email: "super@example.com", role: "SUPER_ADMIN" },
      });
      const { res: delRes, getStatusCode: getDelStatus, getJSON: getDelJSON } = createMockRes();
      await deleteUser(delReq, delRes);

      expect(getDelStatus()).toBe(400);
      expect(getDelJSON().message).toContain("Cannot delete the Primary Admin while other Admin accounts exist");
      // Admin A and staff cascade are NOT deleted
      expect(staffDeleteSpy).not.toHaveBeenCalled();
      expect(userDeleteSpy).not.toHaveBeenCalled();
    });

    it("guarantees staff cascade never executes when Primary Admin deletion is rejected", async () => {
      const primaryAdminId = new mongoose.Types.ObjectId().toString();
      const staffUser1 = new mongoose.Types.ObjectId();
      const staffUser2 = new mongoose.Types.ObjectId();

      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: primaryAdminId,
          role: "ADMIN",
          isPrimaryAdmin: true,
        }),
      } as any);

      // Other admin accounts exist
      jest.spyOn(User, "countDocuments").mockResolvedValue(1);

      const staffFindSpy = jest.spyOn(StaffProfile, "find").mockResolvedValue([
        { userId: staffUser1 } as any,
        { userId: staffUser2 } as any,
      ]);
      const staffProfileDeleteSpy = jest.spyOn(StaffProfile, "deleteMany");
      const userDeleteManySpy = jest.spyOn(User, "deleteMany");
      const adminDeleteSpy = jest.spyOn(User, "findByIdAndDelete");

      const req = createMockReq({
        params: { id: primaryAdminId },
        user: { id: "super-caller", email: "super@example.com", role: "SUPER_ADMIN" },
      });
      const { res, getStatusCode } = createMockRes();

      await deleteUser(req, res);

      expect(getStatusCode()).toBe(400);
      expect(staffFindSpy).not.toHaveBeenCalled();
      expect(staffProfileDeleteSpy).not.toHaveBeenCalled();
      expect(userDeleteManySpy).not.toHaveBeenCalled();
      expect(adminDeleteSpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 9. MIGRATION SAFETY & DRY-RUN GUARANTEE (PHASE 2.1)
  // =========================================================================
  describe("9. Migration Safety & Dry-Run Guarantee (Phase 2.1)", () => {
    it("dry-run mode performs zero database writes, zero collection creations, and zero index creations", async () => {
      jest.spyOn(User, "find").mockImplementation(() => ({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { _id: new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91250"), username: "DryAdmin", role: "ADMIN", isPrimaryAdmin: true },
          ]),
        }),
        lean: jest.fn().mockResolvedValue([]),
      } as any));
      jest.spyOn(User.collection, "indexes").mockResolvedValue([
        {
          name: "uniq_primary_admin_only",
          key: { isPrimaryAdmin: 1 },
          unique: true,
          partialFilterExpression: { role: "ADMIN", isPrimaryAdmin: true },
        },
      ] as any);

      const updateManySpy = jest.spyOn(User, "updateMany");
      const findByIdAndUpdateSpy = jest.spyOn(User, "findByIdAndUpdate");
      const createIndexSpy = jest.spyOn(User.collection, "createIndex");

      // Spy on console.log to keep test output clean
      const consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => {});

      await runMigration(false); // DRY RUN

      expect(updateManySpy).not.toHaveBeenCalled();
      expect(findByIdAndUpdateSpy).not.toHaveBeenCalled();
      expect(createIndexSpy).not.toHaveBeenCalled();

      consoleLogSpy.mockRestore();
    });

    it("handles invalid non-Admin Primary Admin flags safely and clears them on --apply", async () => {
      const invalidCustomerId = new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91251");
      const validAdminId = new mongoose.Types.ObjectId("64b8a2f1b4d2c80012a91252");

      jest.spyOn(User, "find").mockImplementation(((query: any) => {
        if (query?.role === "ADMIN") {
          return {
            sort: jest.fn().mockReturnValue({
              lean: jest.fn().mockResolvedValue([
                { _id: validAdminId, username: "ValidAdmin", role: "ADMIN", isPrimaryAdmin: true },
              ]),
            }),
          };
        }
        if (query?.role?.$ne === "ADMIN" && query?.isPrimaryAdmin === true) {
          return {
            lean: jest.fn().mockResolvedValue([
              { _id: invalidCustomerId, username: "InvalidCustomer", role: "CUSTOMER", isPrimaryAdmin: true },
            ]),
          };
        }
        return { lean: jest.fn().mockResolvedValue([]) };
      }) as any);

      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);

      // 1. Test inspection reports invalid non-admin accounts
      const inspection = await inspectPrimaryAdminState();
      expect(inspection.invalidNonAdminPrimaries.length).toBe(1);
      expect(inspection.invalidNonAdminPrimaries[0].username).toBe("InvalidCustomer");
      expect(inspection.invalidNonAdminPrimaries[0].role).toBe("CUSTOMER");

      // 2. Test apply mode clears invalid non-admin flags
      const updateManySpy = jest.spyOn(User, "updateMany").mockResolvedValue({} as any);
      jest.spyOn(User, "findByIdAndUpdate").mockResolvedValue({} as any);
      const createIndexSpy = jest.spyOn(User.collection, "createIndex").mockResolvedValue("uniq_primary_admin_only" as any);
      const consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => {});

      await runMigration(true); // APPLY

      // Expect step 1 to clear non-admin accounts with isPrimaryAdmin: true
      expect(updateManySpy).toHaveBeenCalledWith(
        { role: { $ne: "ADMIN" }, isPrimaryAdmin: true },
        { $set: { isPrimaryAdmin: false } },
        expect.objectContaining({ session: expect.anything() })
      );
      // Expect index creation
      expect(createIndexSpy).toHaveBeenCalledWith(
        { isPrimaryAdmin: 1 },
        expect.objectContaining({
          name: "uniq_primary_admin_only",
          unique: true,
          partialFilterExpression: { role: "ADMIN", isPrimaryAdmin: true },
        })
      );

      consoleLogSpy.mockRestore();
    });

    it("applying with --admin-id demotes all competing primaries and promotes the selected admin", async () => {
      const admin1Id = "64b8a2f1b4d2c80012a91253";
      const admin2Id = "64b8a2f1b4d2c80012a91254";

      jest.spyOn(User, "find").mockImplementation(((query: any) => {
        if (query?.role === "ADMIN") {
          return {
            sort: jest.fn().mockReturnValue({
              lean: jest.fn().mockResolvedValue([
                { _id: new mongoose.Types.ObjectId(admin1Id), username: "AdminOne", role: "ADMIN", isPrimaryAdmin: true },
                { _id: new mongoose.Types.ObjectId(admin2Id), username: "AdminTwo", role: "ADMIN", isPrimaryAdmin: true },
              ]),
            }),
          };
        }
        return { lean: jest.fn().mockResolvedValue([]) };
      }) as any);

      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);

      const updateManySpy = jest.spyOn(User, "updateMany").mockResolvedValue({} as any);
      const findByIdAndUpdateSpy = jest.spyOn(User, "findByIdAndUpdate").mockResolvedValue({} as any);
      const createIndexSpy = jest.spyOn(User.collection, "createIndex").mockResolvedValue("uniq_primary_admin_only" as any);
      const consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => {});

      await runMigration(true, admin2Id); // Apply with Admin 2 chosen

      // Verify all admins demoted to false first
      expect(updateManySpy).toHaveBeenCalledWith(
        { role: "ADMIN" },
        { $set: { isPrimaryAdmin: false } },
        expect.objectContaining({ session: expect.anything() })
      );
      // Verify chosen admin promoted to true
      expect(findByIdAndUpdateSpy).toHaveBeenCalledWith(
        admin2Id,
        { $set: { isPrimaryAdmin: true } },
        expect.objectContaining({ session: expect.anything() })
      );
      // Verify index created
      expect(createIndexSpy).toHaveBeenCalledWith(
        { isPrimaryAdmin: 1 },
        expect.objectContaining({ name: "uniq_primary_admin_only", unique: true })
      );

      consoleLogSpy.mockRestore();
    });
  });

  // =========================================================================
  // 10. APPSETTING COORDINATION RECORD & RESERVED KEY PROTECTION (PHASE 2.2)
  // =========================================================================
  describe("10. AppSetting Coordination Record & Reserved Key Protection", () => {
    it("should reject deleteOne when targeting PRIMARY_ADMIN_COORDINATION", async () => {
      await expect(
        AppSetting.deleteOne({ key: "PRIMARY_ADMIN_COORDINATION" })
      ).rejects.toThrow("RESERVED_SYSTEM_SETTING_CANNOT_BE_DELETED");
    });

    it("should reject deleteMany when targeting PRIMARY_ADMIN_COORDINATION in $in filter", async () => {
      await expect(
        AppSetting.deleteMany({ key: { $in: ["PRIMARY_ADMIN_COORDINATION", "ANOTHER_KEY"] } })
      ).rejects.toThrow("RESERVED_SYSTEM_SETTING_CANNOT_BE_DELETED");
    });

    it("should reject findOneAndDelete when targeting PRIMARY_ADMIN_COORDINATION", async () => {
      await expect(
        AppSetting.findOneAndDelete({ key: "PRIMARY_ADMIN_COORDINATION" })
      ).rejects.toThrow("RESERVED_SYSTEM_SETTING_CANNOT_BE_DELETED");
    });

    it("should have unique index on key in AppSettingSchema", () => {
      const indexes = AppSetting.schema.indexes();
      const keyIndex = indexes.find((idx: any) => idx[0] && idx[0].key === 1);
      expect(keyIndex).toBeDefined();
      expect(keyIndex?.[1]?.unique).toBe(true);
    });

    it("should allow deleting non-reserved keys through the pre-hook without error", (done) => {
      const hooks = (AppSetting.schema as any).s.hooks._pres.get("deleteOne");
      expect(hooks).toBeDefined();
      const hookFn = hooks[0].fn;
      const fakeQueryContext = {
        getFilter: () => ({ key: "UNRESERVED_KEY" }),
      };
      hookFn.call(fakeQueryContext, (err?: Error) => {
        expect(err).toBeUndefined();
        done();
      });
    });
  });

  // =========================================================================
  // 11. APPSETTING INDEX AND COORDINATION INITIALIZATION IN MIGRATION (PHASE 2.2)
  // =========================================================================
  describe("11. AppSetting Index and Coordination Record Initialization in Migration", () => {
    it("reports missing AppSetting unique key index during inspection when not present", async () => {
      jest.spyOn(User, "find").mockImplementation(() => ({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        lean: jest.fn().mockResolvedValue([]),
      } as any));
      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);
      jest.spyOn(AppSetting.collection, "indexes").mockResolvedValue([] as any);
      jest.spyOn(AppSetting, "findOne").mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      } as any);

      const inspection = await inspectPrimaryAdminState();

      expect(inspection.appSettingIndexStatus.exists).toBe(false);
      expect(inspection.appSettingIndexStatus.isUnique).toBe(false);
      expect(inspection.coordinationRecordStatus.exists).toBe(false);
      expect(inspection.coordinationRecordStatus.initialized).toBe(false);
    });

    it("creates AppSetting unique index and initializes coordination record during --apply", async () => {
      jest.spyOn(User, "find").mockImplementation(() => ({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        lean: jest.fn().mockResolvedValue([]),
      } as any));
      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);
      jest.spyOn(AppSetting.collection, "indexes").mockResolvedValue([] as any);
      jest.spyOn(AppSetting, "findOne").mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      } as any);

      const appSettingCreateIndexSpy = jest.spyOn(AppSetting.collection, "createIndex").mockResolvedValue("key_1" as any);
      const appSettingFindOneAndUpdateSpy = jest.spyOn(AppSetting, "findOneAndUpdate").mockResolvedValue({} as any);
      jest.spyOn(User.collection, "createIndex").mockResolvedValue("uniq_primary_admin_only" as any);
      jest.spyOn(User, "updateMany").mockResolvedValue({} as any);

      const consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => {});

      await runMigration(true);

      // Verify coordination record was initialized
      expect(appSettingFindOneAndUpdateSpy).toHaveBeenCalledWith(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        expect.objectContaining({
          $setOnInsert: expect.objectContaining({
            key: "PRIMARY_ADMIN_COORDINATION",
          }),
        }),
        expect.objectContaining({ upsert: true })
      );

      // Verify AppSetting unique index created
      expect(appSettingCreateIndexSpy).toHaveBeenCalledWith(
        { key: 1 },
        { unique: true, name: "key_1" }
      );

      consoleLogSpy.mockRestore();
    });

    it("flags conflict when duplicate AppSetting keys exist in database", async () => {
      jest.spyOn(User, "find").mockImplementation(() => ({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        lean: jest.fn().mockResolvedValue([]),
      } as any));
      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);
      jest.spyOn(AppSetting.collection, "indexes").mockResolvedValue([
        { key: { key: 1 }, unique: true, name: "key_1" },
      ] as any);
      jest.spyOn(AppSetting, "findOne").mockReturnValue({
        lean: jest.fn().mockResolvedValue({ key: "PRIMARY_ADMIN_COORDINATION", value: 1 }),
      } as any);
      jest.spyOn(AppSetting, "aggregate").mockResolvedValue([
        { _id: "DUPLICATE_KEY", count: 2 },
      ] as any);

      const inspection = await inspectPrimaryAdminState();

      expect(inspection.conflictDetected).toBe(true);
      expect(inspection.conflictMessage).toContain("Duplicate AppSetting keys detected");
      expect(inspection.conflictMessage).toContain("DUPLICATE_KEY");
      expect(inspection.duplicateAppSettingKeys.length).toBe(1);
    });

    it("flags conflict and aborts migration when an existing AppSetting key index is not unique", async () => {
      jest.spyOn(User, "find").mockImplementation(() => ({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        lean: jest.fn().mockResolvedValue([]),
      } as any));
      jest.spyOn(User.collection, "indexes").mockResolvedValue([] as any);
      // Existing index on key: 1 but unique is false
      jest.spyOn(AppSetting.collection, "indexes").mockResolvedValue([
        { key: { key: 1 }, unique: false, name: "key_1_nonunique" },
      ] as any);
      jest.spyOn(AppSetting, "findOne").mockReturnValue({
        lean: jest.fn().mockResolvedValue({ key: "PRIMARY_ADMIN_COORDINATION", value: 1 }),
      } as any);
      jest.spyOn(AppSetting, "aggregate").mockResolvedValue([] as any);

      const inspection = await inspectPrimaryAdminState();

      expect(inspection.appSettingIndexStatus.exists).toBe(true);
      expect(inspection.appSettingIndexStatus.isUnique).toBe(false);
      expect(inspection.appSettingIndexStatus.isCompatible).toBe(false);
      expect(inspection.conflictDetected).toBe(true);
      expect(inspection.conflictMessage).toContain("is not unique or has incompatible options");

      const createIndexSpy = jest.spyOn(AppSetting.collection, "createIndex");
      const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

      await runMigration(true);

      // Verify migration aborted and did NOT attempt to create/drop index
      expect(createIndexSpy).not.toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });
  });

  // =========================================================================
  // 12. RUNTIME COORDINATION UPSERT REMOVAL & MISSING-RECORD SAFETY (PHASE 2.2.1)
  // =========================================================================
  describe("12. Runtime Coordination Upsert Removal & Missing-Record Safety (Phase 2.2.1)", () => {
    it("createAdminUser uses upsert: false and aborts safely with 500 when coordination record is missing", async () => {
      jest.spyOn(User, "findOne").mockResolvedValue(null as any);
      // Simulate missing coordination record: findOneAndUpdate returns null
      const lockSpy = jest.spyOn(AppSetting, "findOneAndUpdate").mockResolvedValue(null);
      const userCreateSpy = jest.spyOn(User, "create");

      const req = createMockReq({
        body: {
          username: "MissingCoordAdmin",
          email: "missingcoord@example.com",
          phone: "9876543230",
          password: "Password@123",
          role: "ADMIN",
        },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await createAdminUser(req, res);

      expect(getStatusCode()).toBe(500);
      expect(getJSON().Error).toContain("Primary Admin coordination document is not initialized");
      expect(lockSpy).toHaveBeenCalledWith(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        expect.anything(),
        expect.objectContaining({ upsert: false, session: expect.anything() })
      );
      // Verify no user document was created
      expect(userCreateSpy).not.toHaveBeenCalled();
    });

    it("setPrimaryAdmin uses upsert: false and aborts safely with 500 when coordination record is missing", async () => {
      const targetId = new mongoose.Types.ObjectId().toString();
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: targetId,
          role: "ADMIN",
          isPrimaryAdmin: false,
        }),
      } as any);

      // Simulate missing coordination record
      const lockSpy = jest.spyOn(AppSetting, "findOneAndUpdate").mockResolvedValue(null);
      const updateManySpy = jest.spyOn(User, "updateMany");
      const findOneAndUpdateSpy = jest.spyOn(User, "findOneAndUpdate");

      const req = createMockReq({
        params: { id: targetId },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await setPrimaryAdmin(req, res);

      expect(getStatusCode()).toBe(500);
      expect(getJSON().message).toContain("Primary Admin coordination document is not initialized");
      expect(lockSpy).toHaveBeenCalledWith(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        expect.anything(),
        expect.objectContaining({ upsert: false, session: expect.anything() })
      );
      // Verify no admin accounts were modified
      expect(updateManySpy).not.toHaveBeenCalled();
      expect(findOneAndUpdateSpy).not.toHaveBeenCalled();
    });

    it("deleteUser uses upsert: false and aborts safely with 500 when coordination record is missing", async () => {
      const targetId = new mongoose.Types.ObjectId().toString();
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({
          id: targetId,
          role: "ADMIN",
          isPrimaryAdmin: false,
        }),
      } as any);

      // Simulate missing coordination record
      const lockSpy = jest.spyOn(AppSetting, "findOneAndUpdate").mockResolvedValue(null);
      const deleteUserSpy = jest.spyOn(User, "findByIdAndDelete");
      const deleteStaffSpy = jest.spyOn(StaffProfile, "deleteMany");

      const req = createMockReq({
        params: { id: targetId },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await deleteUser(req, res);

      expect(getStatusCode()).toBe(500);
      expect(getJSON().message).toContain("Primary Admin coordination document is not initialized");
      expect(lockSpy).toHaveBeenCalledWith(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        expect.anything(),
        expect.objectContaining({ upsert: false, session: expect.anything() })
      );
      // Verify no user or staff profiles were deleted
      expect(deleteUserSpy).not.toHaveBeenCalled();
      expect(deleteStaffSpy).not.toHaveBeenCalled();
    });

    it("signup uses upsert: false and aborts safely with 500 when coordination record is missing without fallback to customer", async () => {
      jest.spyOn(User, "findOne").mockResolvedValue(null as any);
      // Simulate missing coordination record
      const lockSpy = jest.spyOn(AppSetting, "findOneAndUpdate").mockResolvedValue(null);
      const userCreateSpy = jest.spyOn(User, "create");

      const req = createMockReq({
        body: {
          username: "MissingCoordSignup",
          email: "missingcoordsignup@example.com",
          phone: "9876543231",
          password: "Password@123",
        },
      });
      const { res, getStatusCode, getJSON } = createMockRes();

      await signup(req, res);

      expect(getStatusCode()).toBe(500);
      expect(getJSON().Error).toContain("Primary Admin coordination document is not initialized");
      expect(lockSpy).toHaveBeenCalledWith(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        expect.anything(),
        expect.objectContaining({ upsert: false, session: expect.anything() })
      );
      // Verify User.create was NOT called (no fallback to customer occurred)
      expect(userCreateSpy).not.toHaveBeenCalled();
    });

    it("confirms all runtime lifecycle operations use upsert: false on PRIMARY_ADMIN_COORDINATION", async () => {
      const validCoordDoc = { key: "PRIMARY_ADMIN_COORDINATION", value: {} };
      const lockSpy = jest.spyOn(AppSetting, "findOneAndUpdate").mockResolvedValue(validCoordDoc as any);

      // 1. createAdminUser
      jest.spyOn(User, "findOne").mockResolvedValue(null as any);
      jest.spyOn(User, "countDocuments").mockResolvedValue(0);
      jest.spyOn(User, "create").mockResolvedValue({} as any);

      const createReq = createMockReq({
        body: { username: "UAdmin", email: "uadmin@test.com", phone: "123", password: "pwd", role: "ADMIN" },
      });
      await createAdminUser(createReq, createMockRes().res);

      expect(lockSpy).toHaveBeenLastCalledWith(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        expect.anything(),
        expect.objectContaining({ upsert: false })
      );

      // 2. setPrimaryAdmin
      const adminId = new mongoose.Types.ObjectId().toString();
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({ id: adminId, role: "ADMIN", isPrimaryAdmin: false }),
      } as any);
      jest.spyOn(User, "updateMany").mockResolvedValue({} as any);
      jest.spyOn(User, "findOneAndUpdate").mockReturnValue({
        select: jest.fn().mockResolvedValue({ id: adminId, username: "UAdmin", role: "ADMIN", isPrimaryAdmin: true }),
      } as any);

      await setPrimaryAdmin(createMockReq({ params: { id: adminId } }), createMockRes().res);

      expect(lockSpy).toHaveBeenLastCalledWith(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        expect.anything(),
        expect.objectContaining({ upsert: false })
      );

      // 3. deleteUser
      jest.spyOn(User, "findById").mockReturnValue({
        select: jest.fn().mockResolvedValue({ id: adminId, role: "ADMIN", isPrimaryAdmin: false }),
      } as any);
      jest.spyOn(StaffProfile, "find").mockResolvedValue([]);
      jest.spyOn(StaffProfile, "deleteMany").mockResolvedValue({} as any);
      jest.spyOn(User, "findByIdAndDelete").mockResolvedValue({} as any);

      await deleteUser(createMockReq({ params: { id: adminId } }), createMockRes().res);

      expect(lockSpy).toHaveBeenLastCalledWith(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        expect.anything(),
        expect.objectContaining({ upsert: false })
      );

      // 4. signup
      jest.spyOn(User, "findOne").mockResolvedValue(null as any);
      jest.spyOn(User, "create").mockResolvedValue({ id: adminId, role: "ADMIN", isPrimaryAdmin: true } as any);

      await signup(createMockReq({ body: { username: "SignU", email: "signu@test.com", phone: "456", password: "pwd" } }), createMockRes().res);

      expect(lockSpy).toHaveBeenLastCalledWith(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        expect.anything(),
        expect.objectContaining({ upsert: false })
      );
    });
  });
});
