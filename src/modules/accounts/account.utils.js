/**
 * Shared financial calculation helpers for Lenstalk Accounts module.
 * Ensures consistent, non-duplicated math across Clients, Projects,
 * Account Logs, Due Tracker, and Dashboard summary cards.
 */

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function getGstRate(record) {
  if (!record?.gstEnabled) return 0;
  const r = parseFloat(record.gstRate);
  return Number.isFinite(r) && r >= 0 ? r : 18;
}

function getTdsRate(record) {
  if (!record?.tdsEnabled) return 0;
  const r = parseFloat(record.tdsRate);
  return Number.isFinite(r) && r >= 0 ? r : 0;
}

function calcGstAmount(record) {
  if (!record?.gstEnabled) return 0;
  const base = parseFloat(record.totalAmount) || 0;
  const rate = getGstRate(record);
  return round2(base * (rate / 100));
}

function calcTdsAmount(record) {
  if (!record?.tdsEnabled) return 0;
  const base = parseFloat(record.totalAmount) || 0;
  const rate = getTdsRate(record);
  return round2(base * (rate / 100));
}

function calcNetReceivable(record) {
  const base = parseFloat(record?.totalAmount) || 0;
  return round2(base + calcGstAmount(record) - calcTdsAmount(record));
}

function calcTotalReceived(paymentEntries) {
  return round2((paymentEntries || []).reduce((sum, e) => sum + (parseFloat(e?.amount) || 0), 0));
}

function calcPending(record) {
  const net = calcNetReceivable(record);
  const received = calcTotalReceived(record?.paymentEntries);
  return Math.max(0, round2(net - received));
}

function autoPaymentStatus(record) {
  const base = parseFloat(record?.totalAmount);
  if (!base || isNaN(base)) return 'Not Started';
  const entries = record?.paymentEntries || [];
  if (entries.length === 0) return 'Not Started';
  const pending = calcPending(record);
  if (pending <= 0) return 'Fully Paid';
  return 'Partially Paid';
}

function generateAccountRef(prefix = 'AL') {
  const d = new Date();
  const dateCode = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const serial = String(Math.floor(Math.random() * 9000) + 1000);
  return `${prefix}-${dateCode}-${serial}`;
}

module.exports = {
  round2,
  getGstRate,
  getTdsRate,
  calcGstAmount,
  calcTdsAmount,
  calcNetReceivable,
  calcTotalReceived,
  calcPending,
  autoPaymentStatus,
  generateAccountRef,
};
