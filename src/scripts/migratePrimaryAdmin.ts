// src/scripts/migratePrimaryAdmin.ts
//
// Safe, idempotent migration script for Primary Admin data and index enforcement.
//
// Dry-run is the default. To execute changes, pass `--apply`.
// If multiple Admin accounts exist and no Primary Admin is designated (or multiple exist),
// an explicit `--admin-id=<ADMIN_ID>` must be provided.
//
// Usage:
//   npx tsx src/scripts/migratePrimaryAdmin.ts                      (dry-run inspection)
//   npx tsx src/scripts/migratePrimaryAdmin.ts --apply              (apply changes)
//   npx tsx src/scripts/migratePrimaryAdmin.ts --apply --admin-id=... (apply with chosen Admin)

import "dotenv/config";
import mongoose from "mongoose";
import { disconnectDB } from "../config/database";
import { User, AppSetting } from "../models/mongoose";

export const connectMigrationDB = async (): Promise<void> => {
  const url = process.env.MONGO_URL;
  if (!url) {
    throw new Error("MONGO_URL environment variable is required");
  }

  // Explicitly disable Mongoose automatic index and collection creation
  // to ensure that dry-run mode and model registration remain 100% read-only.
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);

  await mongoose.connect(url, {
    autoIndex: false,
    autoCreate: false,
  });
};

interface MigrationInspection {
  totalAdmins: number;
  adminAccounts: Array<{ id: string; username: string; email?: string; phone: string; isPrimaryAdmin?: boolean }>;
  existingPrimaryAdmins: Array<{ id: string; username: string; email?: string }>;
  invalidNonAdminPrimaries: Array<{ id: string; username: string; role: string }>;
  missingFieldCount: number;
  indexStatus: {
    exists: boolean;
    name: string;
    isCompatible: boolean;
    details?: any;
  };
  appSettingIndexStatus: {
    exists: boolean;
    name: string;
    isUnique: boolean;
    isCompatible: boolean;
    details?: any;
  };
  duplicateAppSettingKeys: Array<{ key: string; count: number }>;
  coordinationRecordStatus: {
    exists: boolean;
    initialized: boolean;
  };
  proposedPrimaryAdmin: { id: string; username: string; email?: string; reason: string } | null;
  conflictDetected: boolean;
  conflictMessage?: string;
}

const INDEX_NAME = "uniq_primary_admin_only";
const EXPECTED_INDEX_KEY = { isPrimaryAdmin: 1 };
const EXPECTED_PARTIAL_FILTER = { role: "ADMIN", isPrimaryAdmin: true };

function parseArgs(): { isApply: boolean; selectedAdminId?: string } {
  const args = process.argv.slice(2);
  let isApply = false;
  let selectedAdminId: string | undefined;

  for (const arg of args) {
    if (arg === "--apply") {
      isApply = true;
    } else if (arg.startsWith("--admin-id=")) {
      selectedAdminId = arg.split("=")[1]?.trim();
    } else if (arg === "--admin-id") {
      const nextIndex = args.indexOf(arg) + 1;
      if (nextIndex < args.length) {
        selectedAdminId = args[nextIndex]?.trim();
      }
    }
  }

  return { isApply, selectedAdminId };
}

export async function inspectPrimaryAdminState(selectedAdminId?: string): Promise<MigrationInspection> {
  // 1. Fetch all ADMIN accounts
  const adminDocs = await User.find({ role: "ADMIN" }).sort({ createdAt: 1 }).lean();
  const totalAdmins = adminDocs.length;

  const adminAccounts = adminDocs.map((u) => ({
    id: u._id.toString(),
    username: u.username,
    email: u.email,
    phone: u.phone,
    isPrimaryAdmin: (u as any).isPrimaryAdmin,
  }));

  const existingPrimaryAdmins = adminAccounts
    .filter((u) => u.isPrimaryAdmin === true)
    .map((u) => ({ id: u.id, username: u.username, email: u.email }));

  const missingFieldCount = adminAccounts.filter((u) => u.isPrimaryAdmin === undefined).length;

  // 2. Check for invalid non-admin accounts that erroneously have isPrimaryAdmin: true
  const invalidDocs = await User.find({ role: { $ne: "ADMIN" }, isPrimaryAdmin: true }).lean();
  const invalidNonAdminPrimaries = invalidDocs.map((u) => ({
    id: u._id.toString(),
    username: u.username,
    role: u.role,
  }));

  // 3. Inspect existing indexes on users collection
  const indexes = await User.collection.indexes();
  const targetIndex = indexes.find((idx) => idx.name === INDEX_NAME);

  const indexStatus: MigrationInspection["indexStatus"] = {
    exists: false,
    name: INDEX_NAME,
    isCompatible: true,
  };

  if (targetIndex) {
    indexStatus.exists = true;
    indexStatus.details = targetIndex;

    const keyMatches = targetIndex.key && targetIndex.key.isPrimaryAdmin === 1 && Object.keys(targetIndex.key).length === 1;
    const uniqueMatches = targetIndex.unique === true;
    const filter = targetIndex.partialFilterExpression;
    const filterMatches = filter && filter.role === "ADMIN" && filter.isPrimaryAdmin === true;

    indexStatus.isCompatible = Boolean(keyMatches && uniqueMatches && filterMatches);
  }

  // 4. Inspect AppSetting unique index, duplicate keys, and coordination record status
  const appSettingIndexes = await AppSetting.collection.indexes().catch(() => []);
  const appSettingTargetIndex = appSettingIndexes.find(
    (idx: any) => idx.key && idx.key.key === 1 && Object.keys(idx.key).length === 1
  );

  const appSettingIndexStatus: MigrationInspection["appSettingIndexStatus"] = {
    exists: Boolean(appSettingTargetIndex),
    name: appSettingTargetIndex?.name || "key_1",
    isUnique: Boolean(appSettingTargetIndex?.unique === true),
    isCompatible: true,
  };

  if (appSettingTargetIndex) {
    appSettingIndexStatus.details = appSettingTargetIndex;
    const isUnique = appSettingTargetIndex.unique === true;
    const hasConflictingFilter = Boolean(appSettingTargetIndex.partialFilterExpression);
    appSettingIndexStatus.isCompatible = isUnique && !hasConflictingFilter;
  }

  // Detect any duplicate keys in AppSetting collection that would prevent unique index creation
  const duplicateKeysAggregation = await AppSetting.aggregate([
    { $group: { _id: "$key", count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
  ]).catch(() => []);

  const duplicateAppSettingKeys: Array<{ key: string; count: number }> = (duplicateKeysAggregation || []).map((d: any) => ({
    key: String(d._id),
    count: Number(d.count),
  }));

  const coordinationDoc = await AppSetting.findOne({ key: "PRIMARY_ADMIN_COORDINATION" }).lean();
  const coordinationRecordStatus = {
    exists: Boolean(coordinationDoc),
    initialized: Boolean(coordinationDoc),
  };

  // 5. Determine proposed Primary Admin and detect any conflicts
  let proposedPrimaryAdmin: MigrationInspection["proposedPrimaryAdmin"] = null;
  let conflictDetected = false;
  let conflictMessage: string | undefined;

  // Invalid non-admin primaries are non-blocking anomalies that --apply repairs automatically by clearing the flag.

  if (indexStatus.exists && !indexStatus.isCompatible) {
    conflictDetected = true;
    conflictMessage = (conflictMessage ? `${conflictMessage} ` : "") +
      `Index "${INDEX_NAME}" exists but has an incompatible definition. Manual inspection required.`;
  }

  if (appSettingIndexStatus.exists && !appSettingIndexStatus.isCompatible) {
    conflictDetected = true;
    conflictMessage = (conflictMessage ? `${conflictMessage} ` : "") +
      `Index "${appSettingIndexStatus.name}" on AppSetting exists but is not unique or has incompatible options. In accordance with safety rules, existing indexes are not automatically dropped. Manual inspection required.`;
  }

  if (duplicateAppSettingKeys.length > 0) {
    conflictDetected = true;
    const dupList = duplicateAppSettingKeys.map((d) => `"${d.key}" (${d.count} docs)`).join(", ");
    conflictMessage = (conflictMessage ? `${conflictMessage} ` : "") +
      `Duplicate AppSetting keys detected: [${dupList}]. Unique index cannot be created until duplicates are manually resolved.`;
  }

  if (selectedAdminId) {
    const selected = adminAccounts.find((a) => a.id === selectedAdminId);
    if (!selected) {
      conflictDetected = true;
      conflictMessage = (conflictMessage ? `${conflictMessage} ` : "") +
        `Supplied --admin-id="${selectedAdminId}" is not a valid eligible ADMIN account.`;
    } else {
      proposedPrimaryAdmin = {
        id: selected.id,
        username: selected.username,
        email: selected.email,
        reason: "Explicitly selected via --admin-id option.",
      };
    }
  } else {
    if (totalAdmins === 0) {
      proposedPrimaryAdmin = null;
    } else if (existingPrimaryAdmins.length === 1) {
      proposedPrimaryAdmin = {
        ...existingPrimaryAdmins[0],
        reason: "Preserving existing single Primary Admin.",
      };
    } else if (existingPrimaryAdmins.length > 1) {
      conflictDetected = true;
      conflictMessage = (conflictMessage ? `${conflictMessage} ` : "") +
        `Multiple Primary Admins detected (${existingPrimaryAdmins.length}). Operator must specify --admin-id=<ID> to resolve.`;
    } else if (totalAdmins === 1) {
      proposedPrimaryAdmin = {
        id: adminAccounts[0].id,
        username: adminAccounts[0].username,
        email: adminAccounts[0].email,
        reason: "Only one ADMIN exists; automatically eligible for Primary Admin designation.",
      };
    } else {
      // Multiple admins exist and none is Primary Admin
      conflictDetected = true;
      conflictMessage = (conflictMessage ? `${conflictMessage} ` : "") +
        `Multiple ADMIN accounts exist (${totalAdmins}) and none is Primary Admin. Operator must specify --admin-id=<ID> to select Primary Admin.`;
    }
  }

  return {
    totalAdmins,
    adminAccounts,
    existingPrimaryAdmins,
    invalidNonAdminPrimaries,
    missingFieldCount,
    indexStatus,
    appSettingIndexStatus,
    duplicateAppSettingKeys,
    coordinationRecordStatus,
    proposedPrimaryAdmin,
    conflictDetected,
    conflictMessage,
  };
}

export async function runMigration(isApply: boolean, selectedAdminId?: string): Promise<void> {
  const inspection = await inspectPrimaryAdminState(selectedAdminId);

  console.log("\n=======================================================");
  console.log("      PRIMARY ADMIN MIGRATION & INDEX INSPECTION       ");
  console.log("=======================================================");
  console.log(`Execution Mode           : ${isApply ? "🚀 APPLY (Modifications will be made)" : "🔍 DRY RUN (Read-Only)"}`);
  console.log(`Total ADMIN Accounts     : ${inspection.totalAdmins}`);
  console.log(`Existing Primary Admins  : ${inspection.existingPrimaryAdmins.length}`);
  console.log(`Admins Missing Field     : ${inspection.missingFieldCount}`);
  console.log(`Invalid Non-Admin Primaries: ${inspection.invalidNonAdminPrimaries.length}${inspection.invalidNonAdminPrimaries.length > 0 ? " ⚠️ (will be cleared to false on apply)" : ""}`);
  console.log(`Coordination Initialized : ${inspection.coordinationRecordStatus.initialized ? "✅ YES" : "⚠️ NO (will initialize on apply)"}`);
  if (inspection.duplicateAppSettingKeys.length > 0) {
    console.log(`Duplicate AppSetting Keys: ❌ DETECTED (${inspection.duplicateAppSettingKeys.length} duplicate keys found)`);
  } else {
    console.log(`Duplicate AppSetting Keys: ✅ NONE (0 duplicate keys)`);
  }
  if (!inspection.appSettingIndexStatus.exists) {
    console.log(`AppSetting Key Index     : ⚠️ MISSING (will create on apply)`);
  } else if (!inspection.appSettingIndexStatus.isCompatible) {
    console.log(`AppSetting Key Index     : ❌ INCOMPATIBLE (exists but not unique / incompatible options)`);
  } else {
    console.log(`AppSetting Key Index     : ✅ COMPATIBLE & UNIQUE (name: "${inspection.appSettingIndexStatus.name}")`);
  }
  console.log(`Index "${INDEX_NAME}" Exists: ${inspection.indexStatus.exists ? "YES" : "NO"}`);
  if (inspection.indexStatus.exists) {
    console.log(`Index Compatibility      : ${inspection.indexStatus.isCompatible ? "✅ COMPATIBLE" : "❌ INCOMPATIBLE"}`);
  }

  if (inspection.invalidNonAdminPrimaries.length > 0) {
    console.log("\nInvalid Non-Admin Account(s) with isPrimaryAdmin=true (repair target):");
    for (const inv of inspection.invalidNonAdminPrimaries) {
      console.log(`  - ${inv.username} (role: ${inv.role}) [ID: ${inv.id}] -> will be reset to isPrimaryAdmin: false`);
    }
  }

  if (inspection.existingPrimaryAdmins.length > 0) {
    console.log("\nCurrent Primary Admin(s):");
    for (const p of inspection.existingPrimaryAdmins) {
      console.log(`  - ${p.username} (${p.email || "no email"}) [ID: ${p.id}]`);
    }
  }

  if (inspection.proposedPrimaryAdmin) {
    console.log(`\nProposed Primary Admin   : ${inspection.proposedPrimaryAdmin.username} [ID: ${inspection.proposedPrimaryAdmin.id}]`);
    console.log(`Selection Reason         : ${inspection.proposedPrimaryAdmin.reason}`);
  } else {
    console.log("\nProposed Primary Admin   : None (0 Admins exist)");
  }

  if (inspection.conflictDetected) {
    console.log("\n⚠️  CONFLICT / ATTENTION REQUIRED:");
    console.log(`   ${inspection.conflictMessage}`);
  }

  if (!isApply) {
    console.log("\n-------------------------------------------------------");
    console.log("DRY RUN COMPLETE — No changes were made to the database.");
    if (inspection.conflictDetected) {
      console.log("To resolve conflicts, please fix the data or provide --admin-id=<ADMIN_ID> before applying.");
    } else {
      console.log("To apply these changes, rerun with the --apply flag.");
    }
    console.log("=======================================================\n");
    return;
  }

  // APPLY MODE
  if (inspection.conflictDetected) {
    console.error("\n❌ MIGRATION ABORTED: Cannot apply migration while conflicts or ambiguities exist.");
    console.error(`   Reason: ${inspection.conflictMessage}`);
    process.exitCode = 1;
    return;
  }

  console.log("\n▶ Applying Primary Admin designation and index updates...");

  // Phase A: Atomic Document Updates inside MongoDB Session Transaction
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // 1. Ensure coordination record is initialized
      await AppSetting.findOneAndUpdate(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        {
          $setOnInsert: {
            key: "PRIMARY_ADMIN_COORDINATION",
            value: { initializedAt: new Date(), status: "INITIALIZED" },
          },
        },
        { upsert: true, session }
      );

      // 2. Clear invalid non-admin accounts that erroneously had isPrimaryAdmin: true
      if (inspection.invalidNonAdminPrimaries.length > 0) {
        await User.updateMany(
          { role: { $ne: "ADMIN" }, isPrimaryAdmin: true },
          { $set: { isPrimaryAdmin: false } },
          { session }
        );
        console.log("  - Cleared invalid isPrimaryAdmin flags from non-admin accounts.");
      }

      // 3. Reset all Admin accounts to isPrimaryAdmin: false to eliminate any competing primaries
      await User.updateMany(
        { role: "ADMIN" },
        { $set: { isPrimaryAdmin: false } },
        { session }
      );

      // 4. Designate proposed Primary Admin
      if (inspection.proposedPrimaryAdmin) {
        await User.findByIdAndUpdate(
          inspection.proposedPrimaryAdmin.id,
          { $set: { isPrimaryAdmin: true } },
          { session }
        );
        console.log(`  ✅ Designated Primary Admin: ${inspection.proposedPrimaryAdmin.username} [ID: ${inspection.proposedPrimaryAdmin.id}]`);
      } else {
        console.log("  - No Admin accounts exist; collection left with no Primary Admin.");
      }
    });
    console.log("  ✅ Transactional document updates committed successfully.");
  } catch (txErr: any) {
    if (txErr?.message?.includes("replica set") || txErr?.codeName === "IllegalOperation") {
      console.warn("  ⚠️  MongoDB replica set not detected. Applying document updates non-transactionally.");
      await AppSetting.findOneAndUpdate(
        { key: "PRIMARY_ADMIN_COORDINATION" },
        {
          $setOnInsert: {
            key: "PRIMARY_ADMIN_COORDINATION",
            value: { initializedAt: new Date(), status: "INITIALIZED" },
          },
        },
        { upsert: true }
      );
      if (inspection.invalidNonAdminPrimaries.length > 0) {
        await User.updateMany(
          { role: { $ne: "ADMIN" }, isPrimaryAdmin: true },
          { $set: { isPrimaryAdmin: false } }
        );
      }
      await User.updateMany(
        { role: "ADMIN" },
        { $set: { isPrimaryAdmin: false } }
      );
      if (inspection.proposedPrimaryAdmin) {
        await User.findByIdAndUpdate(
          inspection.proposedPrimaryAdmin.id,
          { $set: { isPrimaryAdmin: true } }
        );
      }
    } else {
      throw txErr;
    }
  } finally {
    await session.endSession();
  }

  // Phase B: Index Enforcement (DDL operations outside transaction)
  // 1. Ensure AppSetting key unique index exists
  if (!inspection.appSettingIndexStatus.exists) {
    console.log("  ▶ Creating unique index on AppSetting { key: 1 }...");
    await AppSetting.collection.createIndex({ key: 1 }, { unique: true, name: "key_1" });
    console.log("  ✅ AppSetting unique index 'key_1' created.");
  } else {
    console.log(`  ✅ AppSetting unique index "${inspection.appSettingIndexStatus.name}" already exists and is unique.`);
  }

  // 2. Ensure User unique partial index exists
  if (!inspection.indexStatus.exists) {
    console.log(`  ▶ Creating unique partial index "${INDEX_NAME}" on users collection...`);
    await User.collection.createIndex(
      EXPECTED_INDEX_KEY,
      {
        name: INDEX_NAME,
        unique: true,
        partialFilterExpression: EXPECTED_PARTIAL_FILTER,
      }
    );
    console.log(`  ✅ Index "${INDEX_NAME}" created successfully.`);
  } else {
    console.log(`  ✅ Index "${INDEX_NAME}" already exists and is compatible.`);
  }

  console.log("\n=======================================================");
  console.log("🎉 MIGRATION SUCCESSFULLY COMPLETED!");
  console.log("=======================================================\n");
}

async function main() {
  const { isApply, selectedAdminId } = parseArgs();
  try {
    await connectMigrationDB();
    await runMigration(isApply, selectedAdminId);
  } catch (err) {
    console.error("Migration script failed with error:", err);
    process.exitCode = 1;
  } finally {
    await disconnectDB();
  }
}

if (require.main === module || (typeof process !== "undefined" && process.argv[1]?.endsWith("migratePrimaryAdmin.ts"))) {
  void main();
}
