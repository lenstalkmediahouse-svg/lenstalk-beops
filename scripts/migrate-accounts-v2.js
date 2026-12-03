/**
 * Lenstalk OS — Safe, Idempotent Accounts v2 Migration
 * ---------------------------------------------------------------------------
 * Upgrades existing Accounts records to support:
 *   Client (lenstalk_account_clients_v1) -> Multiple Projects (lenstalk_account_logs_v1)
 *   -> Multiple Transactions (paymentEntries IN + lenstalk_account_slips_v1 OUT)
 *
 * SAFETY GUARANTEES:
 *  - NEVER deletes, drops, or resets any collection or document.
 *  - NEVER modifies existing _id, refNumber, totalAmount, paymentEntries,
 *    pendingAmount, categories, grandTotal, or client/company text fields.
 *  - Only adds missing linking/tax metadata fields ($set on missing fields).
 *  - Idempotent: safe to run multiple times.
 *
 * Usage:
 *   node scripts/migrate-accounts-v2.js --dry-run
 *   node scripts/migrate-accounts-v2.js
 *   node scripts/migrate-accounts-v2.js --uri=mongodb://localhost:27017/lenstalk_os_migration_test
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const mongoose = require('mongoose');
const config = require('../src/config');

const DRY_RUN = process.argv.includes('--dry-run');
const uriArg = process.argv.find(a => a.startsWith('--uri='));
const MONGO_URI = uriArg ? uriArg.slice('--uri='.length) : (config.mongoUri || config.databaseUrl);

function normalizeKey(str) {
  return String(str || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function resolveIdentity(doc) {
  const rawClient = String(doc.clientName || '').trim();
  const rawCompany = String(doc.companyName || '').trim();
  const usableCompany = rawCompany && rawCompany.toLowerCase() !== 'lenstalk media' ? rawCompany : '';

  const clientName = rawClient || usableCompany || 'Unnamed Client';
  const companyName = usableCompany || rawClient || '';
  return {
    key: normalizeKey(clientName),
    clientName,
    companyName,
  };
}

async function runMigration() {
  if (!MONGO_URI) {
    throw new Error('Missing MongoDB connection URI.');
  }

  await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 8000 });
  const db = mongoose.connection.db;
  console.log(`[Migrate Accounts v2] Connected to DB: ${db.databaseName} | dryRun=${DRY_RUN}`);

  const logsCol = db.collection('lenstalk_account_logs_v1');
  const slipsCol = db.collection('lenstalk_account_slips_v1');
  const clientsCol = db.collection('lenstalk_account_clients_v1');
  const opsClientsCol = db.collection('clients');

  const [logs, slips, existingAccClients, opsClients] = await Promise.all([
    logsCol.find({}).toArray(),
    slipsCol.find({}).toArray(),
    clientsCol.find({}).toArray(),
    opsClientsCol.find({}).toArray(),
  ]);

  const opsByKey = new Map();
  opsClients.forEach(c => {
    const k = normalizeKey(c.name || c.clientName);
    if (k && !opsByKey.has(k)) opsByKey.set(k, c);
  });

  const accClientsByKey = new Map();
  const accClientsById = new Map();
  existingAccClients.forEach(c => {
    const k = c.normalizedKey || normalizeKey(c.clientName || c.companyName);
    if (k) accClientsByKey.set(k, c);
    accClientsById.set(String(c._id), c);
  });

  let clientsCreated = 0;
  let logsUpdated = 0;
  let slipsUpdated = 0;

  // Helper: find or create client record in lenstalk_account_clients_v1
  const ensureClient = async (identity) => {
    let existing = accClientsByKey.get(identity.key);
    if (existing) return existing;

    const opsMatch = opsByKey.get(identity.key) || opsByKey.get(normalizeKey(identity.companyName));
    const now = new Date();
    const newDoc = {
      _id: new mongoose.Types.ObjectId(),
      clientName: identity.clientName,
      companyName: identity.companyName,
      normalizedKey: identity.key,
      contactPerson: opsMatch?.pocName || '',
      phone: opsMatch?.pocMobile || '',
      email: opsMatch?.pocEmail || '',
      gstin: '',
      address: '',
      notes: '',
      opsClientId: opsMatch?._id || null,
      isArchived: false,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    if (!DRY_RUN) {
      await clientsCol.insertOne(newDoc);
    }
    accClientsByKey.set(identity.key, newDoc);
    accClientsById.set(String(newDoc._id), newDoc);
    clientsCreated++;
    return newDoc;
  };

  // Track logId -> accountClientId so linked slips inherit the exact same client
  const logIdToClientId = new Map();
  // Map linkedLogId -> active slips so missing project-level accountClearance can be safely seeded
  const slipsByLogId = new Map();
  slips.forEach(s => {
    if (s.linkedLogId && !s.isArchived) {
      const k = String(s.linkedLogId);
      if (!slipsByLogId.has(k)) slipsByLogId.set(k, []);
      slipsByLogId.get(k).push(s);
    }
  });
  let clearanceSeeded = 0;

  // Pass 1: Account Logs (Projects)
  for (const log of logs) {
    const setFields = {};
    let clientId = log.accountClientId ? String(log.accountClientId) : '';

    if (!clientId || !accClientsById.has(clientId)) {
      const identity = resolveIdentity(log);
      const accClient = await ensureClient(identity);
      clientId = String(accClient._id);
      setFields.accountClientId = accClient._id;
    }

    logIdToClientId.set(String(log._id), new mongoose.Types.ObjectId(clientId));

    // Add missing tax & project-level clearance fields without overwriting existing values
    if (log.gstRate === undefined) {
      setFields.gstRate = log.gstEnabled ? 18 : 0;
    }
    if (log.tdsEnabled === undefined) {
      setFields.tdsEnabled = false;
    }
    if (log.tdsRate === undefined) {
      setFields.tdsRate = 0;
    }
    if (log.tdsAmount === undefined) {
      setFields.tdsAmount = 0;
    }
    if (log.accountClearance === undefined) {
      const linkedSlips = slipsByLogId.get(String(log._id)) || [];
      const clearedFromSlip = linkedSlips.length > 0 && linkedSlips.every(s => s.financialClearance === 'Yes');
      setFields.accountClearance = clearedFromSlip ? 'Yes' : 'No';
      if (clearedFromSlip) clearanceSeeded++;
    }

    if (Object.keys(setFields).length > 0) {
      if (!DRY_RUN) {
        await logsCol.updateOne({ _id: log._id }, { $set: setFields });
      }
      logsUpdated++;
    }
  }

  // Pass 2: Account Slips (Outgoing Expenses)
  for (const slip of slips) {
    let clientIdObj = slip.accountClientId && accClientsById.has(String(slip.accountClientId))
      ? slip.accountClientId
      : null;

    if (!clientIdObj && slip.linkedLogId && logIdToClientId.has(String(slip.linkedLogId))) {
      clientIdObj = logIdToClientId.get(String(slip.linkedLogId));
    }

    if (!clientIdObj) {
      const identity = resolveIdentity(slip);
      const accClient = await ensureClient(identity);
      clientIdObj = accClient._id;
    }

    const cidStr = String(clientIdObj);
    if (!slip.accountClientId || String(slip.accountClientId) !== cidStr) {
      if (!DRY_RUN) {
        await slipsCol.updateOne({ _id: slip._id }, { $set: { accountClientId: clientIdObj } });
      }
      slipsUpdated++;
    }
  }

  // Ensure helpful non-destructive indexes on lenstalk_account_clients_v1
  if (!DRY_RUN) {
    await clientsCol.createIndex({ normalizedKey: 1 });
    await clientsCol.createIndex({ isArchived: 1 });
    await logsCol.createIndex({ accountClientId: 1 });
    await slipsCol.createIndex({ accountClientId: 1 });
  }

  const summary = {
    database: db.databaseName,
    dryRun: DRY_RUN,
    existingLogs: logs.length,
    existingSlips: slips.length,
    existingClientsBefore: existingAccClients.length,
    clientsCreated,
    logsUpdated,
    slipsUpdated,
    clearanceSeeded,
    totalClientsAfter: accClientsById.size,
  };

  console.log('[Migrate Accounts v2] Summary:', JSON.stringify(summary, null, 2));
  await mongoose.disconnect();
  return summary;
}

if (require.main === module) {
  runMigration().catch(err => {
    console.error('[Migrate Accounts v2] Failed:', err);
    process.exit(1);
  });
}

module.exports = { runMigration };
