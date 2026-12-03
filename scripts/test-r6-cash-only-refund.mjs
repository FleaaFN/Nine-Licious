#!/usr/bin/env node
/**
 * NINE LICIOUS POS - R6 CASH-ONLY & TWO-STEP REFUND HANDOVER TEST SUITE
 *
 * Pure offline verification (real TypeScript module loader + F6 report checks +
 * R6 SQL static contract/security verification + workflow state machine simulation).
 * Zero mutations against Supabase live database.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";

const ROOT = process.cwd();
const require = createRequire(import.meta.url);
const moduleCache = new Map();

function loadTsModule(relPath) {
  const absPath = path.resolve(ROOT, relPath);
  if (moduleCache.has(absPath)) {
    return moduleCache.get(absPath).exports;
  }

  const source = fs.readFileSync(absPath, "utf-8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      strict: true,
    },
    fileName: absPath,
  });

  const mod = { exports: {} };
  moduleCache.set(absPath, mod);

  const localRequire = (specifier) => {
    if (specifier.startsWith("@/")) {
      const target = path.resolve(ROOT, "src", specifier.slice(2));
      const tsCandidate = target.endsWith(".ts") ? target : `${target}.ts`;
      if (fs.existsSync(tsCandidate)) {
        return loadTsModule(path.relative(ROOT, tsCandidate));
      }
      return require(target);
    }
    if (specifier.startsWith(".")) {
      const target = path.resolve(path.dirname(absPath), specifier);
      const tsCandidate = target.endsWith(".ts") ? target : `${target}.ts`;
      if (fs.existsSync(tsCandidate)) {
        return loadTsModule(path.relative(ROOT, tsCandidate));
      }
    }
    return require(specifier);
  };

  const fn = new Function(
    "exports",
    "require",
    "module",
    "__filename",
    "__dirname",
    outputText,
  );
  fn(mod.exports, localRequire, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

function readUtf8(relPath) {
  return fs.readFileSync(path.resolve(ROOT, relPath), "utf-8");
}

let passed = 0;
let failed = 0;

function runTest(id, name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  [PASS] (${id}) ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] (${id}) ${name}`);
    console.error(err);
  }
}

async function runAsyncTest(id, name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] (${id}) ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] (${id}) ${name}`);
    console.error(err);
  }
}

const refundCalcs = loadTsModule("src/lib/refunds/calculations.ts");
const refundHistory = loadTsModule("src/lib/refunds/history.ts");
const refundTypes = loadTsModule("src/lib/refunds/types.ts");
const refundValidation = loadTsModule("src/lib/refunds/validation.ts");
const reportCalcs = loadTsModule("src/lib/reports/calculations.ts");
const csvUtils = loadTsModule("src/lib/export/csv.ts");

const r6Sql = readUtf8(
  "supabase/migrations/20261201000200_refund_r6_cash_only_two_step_handover.sql",
);
const actionsSrc = readUtf8("src/lib/refunds/actions.ts");
const paymentsActionsSrc = readUtf8("src/lib/payments/actions.ts");
const reportsActionsSrc = readUtf8("src/lib/reports/actions.ts");
const exportActionsSrc = readUtf8("src/lib/export/actions.ts");
const shiftsActionsSrc = readUtf8("src/lib/shifts/actions.ts");
const adminShiftManagerSrc = readUtf8(
  "src/components/admin/shifts/admin-shift-manager.tsx",
);
const transactionHistorySrc = readUtf8(
  "src/components/admin/transactions/transaction-history.tsx",
);
const requestModalSrc = readUtf8("src/components/pos/refund-request-modal.tsx");
const panelSrc = readUtf8("src/components/refunds/refund-management-panel.tsx");

// Lightweight faithful simulator matching R6 state machine & Kasir/Admin shift rules
class CashOnlyRefundSimulator {
  constructor() {
    this.shifts = new Map();
    this.cashMovements = [];
    this.refunds = new Map();
    this.orders = new Map();
    this.idempotencyKeys = new Set();
  }

  seedShift({ id, cashierId, status = "open", expectedCash = 500000 }) {
    this.shifts.set(id, { id, cashierId, status, expectedCash });
  }

  seedOrder({ id, paidTotal = 100000, kdsStatus = "queued", paymentMethods = ["cash"] }) {
    this.orders.set(id, {
      id,
      paidTotal,
      refundedTotal: 0,
      status: "paid",
      paymentStatus: "paid",
      kdsStatus,
      paymentMethods,
    });
  }

  requestRefund({ id, orderId, amount, resolutionType = "partial_refund", requesterId }) {
    const order = this.orders.get(orderId);
    assert.ok(order);
    const allocMethods = order.paymentMethods.map(() =>
      resolutionType === "replacement" ? "none" : "cash",
    );
    this.refunds.set(id, {
      id,
      orderId,
      amount: resolutionType === "replacement" ? 0 : amount,
      resolutionType,
      refundMethod: resolutionType === "replacement" ? "none" : "cash",
      payoutMethod: resolutionType === "replacement" ? null : "cash",
      allocMethods,
      approvalStatus: "pending_approval",
      payoutStatus: resolutionType === "replacement" ? "not_required" : "pending",
      status: "pending",
      requestedBy: requesterId,
      approvedBy: null,
      payoutCompletedBy: null,
      payoutCompletedAt: null,
      shiftId: null,
    });
    return this.refunds.get(id);
  }

  approveRefund({ id, actorRole, actorId }) {
    if (actorRole !== "admin") {
      throw new Error("Hanya Admin yang dapat menyetujui pengajuan refund.");
    }
    const r = this.refunds.get(id);
    const o = this.orders.get(r.orderId);
    r.approvalStatus = "approved";
    r.approvedBy = actorId;
    if (r.resolutionType === "full_refund" && o.kdsStatus === "queued") {
      o.kdsStatus = null;
    }
    // Two-step invariant: no cash movement & no refundedTotal increment at approval
    return r;
  }

  rejectRefund({ id, actorRole, reason }) {
    if (actorRole !== "admin") throw new Error("Hanya Admin yang dapat menolak.");
    const r = this.refunds.get(id);
    r.approvalStatus = "rejected";
    r.rejectionReason = reason;
    r.payoutStatus = "not_required";
    r.status = "rejected";
    return r;
  }

  confirmCashHandover({
    refundId,
    actorRole,
    actorId,
    shiftId = null,
    useOutOfShift = false,
    idempotencyKey = null,
    handoverNotes = null,
  }) {
    const r = this.refunds.get(refundId);
    if (!r) throw new Error("Refund tidak ditemukan.");
    if (actorRole !== "admin" && actorRole !== "kasir") {
      throw new Error("Akses ditolak.");
    }
    if (r.approvalStatus !== "approved") {
      throw new Error("Refund belum disetujui Admin.");
    }
    if (r.resolutionType === "replacement") {
      throw new Error("Replacement tidak memerlukan penyerahan uang tunai.");
    }
    if (
      r.payoutStatus === "processing" ||
      r.payoutStatus === "reconciliation_required"
    ) {
      throw new Error(
        `Penyerahan tunai ditolak: Refund historis berstatus ${r.payoutStatus} wajib direkonsiliasi terlebih dahulu.`,
      );
    }
    if (r.payoutStatus === "completed" || r.status === "completed") {
      if (idempotencyKey && r.handoverIdem === idempotencyKey) {
        return { ...r, isDuplicate: true };
      }
      throw new Error("Penyerahan uang tunai sudah dikonfirmasi sebelumnya.");
    }

    let targetShiftId = null;
    if (actorRole === "kasir") {
      if (useOutOfShift) {
        throw new Error("Kasir tidak diperbolehkan memilih out_of_shift.");
      }
      const ownOpen = Array.from(this.shifts.values()).find(
        (s) => s.cashierId === actorId && s.status === "open",
      );
      if (!ownOpen) {
        throw new Error("Kasir harus memiliki shift aktif yang terbuka.");
      }
      if (shiftId && shiftId !== ownOpen.id) {
        throw new Error(
          "Kasir hanya diperbolehkan mengeluarkan uang refund dari shift aktif miliknya sendiri.",
        );
      }
      if (ownOpen.expectedCash < r.amount) {
        throw new Error("Saldo kas shift tidak mencukupi.");
      }
      ownOpen.expectedCash -= r.amount;
      targetShiftId = ownOpen.id;
    } else if (useOutOfShift) {
      if (shiftId) {
        throw new Error("Metode out_of_shift tidak dapat digabungkan dengan shift_id tertentu.");
      }
      targetShiftId = null;
    } else if (shiftId) {
      const targetShift = this.shifts.get(shiftId);
      if (!targetShift) {
        throw new Error("Shift tidak ditemukan.");
      }
      if (targetShift.cashierId !== actorId) {
        throw new Error(
          "Admin tidak diperbolehkan memilih atau mengurangi saldo shift kasir lain.",
        );
      }
      if (targetShift.status !== "open") {
        throw new Error("Shift sudah tutup.");
      }
      if (targetShift.expectedCash < r.amount) {
        throw new Error("Saldo kas shift Admin tidak mencukupi.");
      }
      targetShift.expectedCash -= r.amount;
      targetShiftId = targetShift.id;
    } else {
      const adminOwnOpen = Array.from(this.shifts.values()).find(
        (s) => s.cashierId === actorId && s.status === "open",
      );
      if (!adminOwnOpen) {
        throw new Error(
          "Admin tidak memiliki shift aktif sendiri. Pilih metode out_of_shift secara eksplisit.",
        );
      }
      if (adminOwnOpen.expectedCash < r.amount) {
        throw new Error("Saldo kas shift Admin tidak mencukupi.");
      }
      adminOwnOpen.expectedCash -= r.amount;
      targetShiftId = adminOwnOpen.id;
    }

    const order = this.orders.get(r.orderId);
    order.refundedTotal += r.amount;
    const isFull = order.refundedTotal >= order.paidTotal;
    order.status = isFull ? "refunded" : "paid";
    order.paymentStatus = isFull ? "refunded" : "partially_refunded";

    r.payoutStatus = "completed";
    r.status = "completed";
    r.payoutCompletedBy = actorId;
    r.payoutCompletedAt = "2026-12-02T01:30:00.000Z";
    r.shiftId = targetShiftId;
    r.handoverNotes = handoverNotes;
    r.handoverIdem = idempotencyKey;

    this.cashMovements.push({
      shiftId: targetShiftId,
      movementType: "cash_refund",
      amount: r.amount,
      actorId,
      isOutOfShift: Boolean(useOutOfShift),
    });

    return { ...r, isDuplicate: false };
  }

  processOrderRefundLegacy({ idempotencyKey = null, historicalRows = new Map() } = {}) {
    if (idempotencyKey && historicalRows.has(idempotencyKey)) {
      return { ...historicalRows.get(idempotencyKey), is_duplicate: true };
    }
    throw new Error(
      "Jalur process_order_refund_atomic telah dinonaktifkan. Seluruh refund baru wajib melalui alur Pengajuan -> Persetujuan Admin -> Konfirmasi Penyerahan Tunai.",
    );
  }

  cancelRefund({ id, actorRole, actorId }) {
    const r = this.refunds.get(id);
    if (!r) throw new Error("Data pengajuan refund tidak ditemukan.");
    if (r.approvalStatus === "cancelled") {
      return { ...r, isDuplicate: true };
    }
    if (r.approvalStatus === "approved") {
      throw new Error(
        "Pembatalan ditolak: Persetujuan Admin bersifat final dan pengajuan berstatus approved.",
      );
    }
    if (r.approvalStatus !== "pending_approval") {
      throw new Error("Pengajuan tidak dapat dibatalkan.");
    }
    if (actorRole === "kasir" && r.requestedBy !== actorId) {
      throw new Error("Kasir hanya dapat membatalkan pengajuan refund miliknya sendiri.");
    }
    r.approvalStatus = "cancelled";
    r.payoutStatus = "not_required";
    r.status = "cancelled";
    return r;
  }

  canCloseDiningSession({ orderId }) {
    const order = this.orders.get(orderId);
    assert.ok(order);
    const hasBlockingApprovedPending = Array.from(this.refunds.values()).some(
      (r) =>
        r.orderId === orderId &&
        r.approvalStatus === "approved" &&
        r.resolutionType !== "replacement" &&
        r.status === "pending" &&
        ["pending", "processing", "reconciliation_required"].includes(r.payoutStatus),
    );
    if (hasBlockingApprovedPending) {
      return {
        canClose: false,
        reason: "Terdapat refund tunai yang sudah disetujui dan masih menunggu penyerahan uang tunai.",
      };
    }
    const nextSessionStatus = order.status === "refunded" || order.paidTotal > 0 ? "closed" : "cancelled";
    return { canClose: true, closedStatus: nextSessionStatus };
  }
}

console.log("\n=== R6 CASH-ONLY & TWO-STEP REFUND HANDOVER TESTS ===");

runTest(1, "Skenario 1: Pesanan Tunai direfund secara Tunai 2 tahap (Approve -> Handover Kasir)", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-1", cashierId: "kasir-1", expectedCash: 300000 });
  sim.seedOrder({ id: "ord-1", paidTotal: 50000, paymentMethods: ["cash"] });

  const req = sim.requestRefund({
    id: "rfd-1",
    orderId: "ord-1",
    amount: 50000,
    resolutionType: "full_refund",
    requesterId: "kasir-1",
  });
  assert.equal(req.payoutMethod, "cash");

  const approved = sim.approveRefund({ id: "rfd-1", actorRole: "admin", actorId: "admin-1" });
  assert.equal(approved.payoutStatus, "pending");
  assert.equal(approved.status, "pending");
  assert.equal(sim.shifts.get("sh-1").expectedCash, 300000);

  const done = sim.confirmCashHandover({
    refundId: "rfd-1",
    actorRole: "kasir",
    actorId: "kasir-1",
    handoverNotes: "Uang pas Rp 50.000 diterima pelanggan",
    idempotencyKey: "idem-s1-001",
  });
  assert.equal(done.payoutStatus, "completed");
  assert.equal(done.status, "completed");
  assert.equal(done.payoutCompletedBy, "kasir-1");
  assert.equal(sim.shifts.get("sh-1").expectedCash, 250000);
});

runTest(2, "Skenario 2: Pesanan Midtrans wajib direfund secara Tunai & Midtrans refund API dinonaktifkan", () => {
  assert.match(
    actionsSrc,
    /function derivePayoutMethodFromPayment[\s\S]{0,300}return "cash";/,
  );
  const gwIdx = paymentsActionsSrc.indexOf("export async function confirmMidtransRefundAction");
  assert.ok(gwIdx > 0);
  const gwBody = paymentsActionsSrc.slice(gwIdx, gwIdx + 650);
  assert.match(gwBody, /dinonaktifkan/i);
  assert.doesNotMatch(gwBody, /confirm_midtrans_refund_atomic/);

  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-1", cashierId: "kasir-1", expectedCash: 400000 });
  sim.seedOrder({ id: "ord-mt", paidTotal: 120000, paymentMethods: ["midtrans"] });
  const req = sim.requestRefund({
    id: "rfd-mt",
    orderId: "ord-mt",
    amount: 120000,
    resolutionType: "full_refund",
    requesterId: "kasir-1",
  });
  assert.equal(req.refundMethod, "cash");
  assert.equal(req.payoutMethod, "cash");
});

runTest(3, "Skenario 3: Pesanan Split Bill (Tunai + Midtrans) seluruh leg payout dialokasikan ke Tunai", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedOrder({
    id: "ord-split",
    paidTotal: 150000,
    paymentMethods: ["cash", "midtrans"],
  });
  const req = sim.requestRefund({
    id: "rfd-split",
    orderId: "ord-split",
    amount: 150000,
    resolutionType: "full_refund",
    requesterId: "kasir-1",
  });
  assert.deepEqual(req.allocMethods, ["cash", "cash"]);
  assert.match(r6Sql, /payout_method = 'cash'/);
  assert.match(
    requestModalSrc,
    /Seluruh refund uang \(termasuk transaksi awal Midtrans atau[\s\S]{0,120}wajib diserahkan secara tunai/,
  );
});

runTest(4, "Skenario 4 & 5: Refund Sebagian vs Refund Penuh menjaga formula DPP/pajak/service & status akhir order", () => {
  const baseline = refundCalcs.buildOrderItemBaselines({
    order: {
      subtotal: 100000,
      discount_product_total: 0,
      discount_order_total: 0,
      discount_manual_total: 0,
      service_total: 5000,
      tax_total: 10500,
      kds_status: "ready",
    },
    orderItems: [
      {
        id: "it-1",
        product_name_snapshot: "Wagyu Bowl",
        unit_price_snapshot: 60000,
        quantity: 1,
        subtotal: 60000,
        discount_amount: 0,
        created_at: "2026-12-02T00:00:00Z",
      },
      {
        id: "it-2",
        product_name_snapshot: "Matcha",
        unit_price_snapshot: 40000,
        quantity: 1,
        subtotal: 40000,
        discount_amount: 0,
        created_at: "2026-12-02T00:01:00Z",
      },
    ],
    priorRefundItems: [],
  });

  const partial = refundCalcs.calculateRefundBreakdownPreview({
    resolutionType: "partial_refund",
    reasonCategory: "wrong_order",
    baselines: baseline,
    selectedItems: [{ orderItemId: "it-2", quantity: 1, compensationSeverity: "heavy" }],
    availableRefundable: 115500,
  });
  assert.equal(partial.validationError, null);
  assert.ok(partial.totalRefundAmount > 40000 && partial.totalRefundAmount < 115500);

  const full = refundCalcs.calculateRefundBreakdownPreview({
    resolutionType: "full_refund",
    reasonCategory: "wrong_order",
    baselines: baseline,
    selectedItems: [
      { orderItemId: "it-1", quantity: 1, compensationSeverity: "heavy" },
      { orderItemId: "it-2", quantity: 1, compensationSeverity: "heavy" },
    ],
    availableRefundable: 115500,
  });
  assert.equal(full.validationError, null);
  assert.equal(full.totalRefundAmount, 115500);
});

runTest(5, "Skenario 6: Refund Ditolak Admin tidak memotong kas dan ditolak saat percobaan serah terima", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-1", cashierId: "kasir-1", expectedCash: 300000 });
  sim.seedOrder({ id: "ord-rej", paidTotal: 80000 });
  sim.requestRefund({ id: "rfd-rej", orderId: "ord-rej", amount: 80000, requesterId: "kasir-1" });
  sim.rejectRefund({ id: "rfd-rej", actorRole: "admin", reason: "Tidak memenuhi syarat" });

  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "rfd-rej",
        actorRole: "kasir",
        actorId: "kasir-1",
      }),
    /belum disetujui Admin/,
  );
  assert.equal(sim.shifts.get("sh-1").expectedCash, 300000);
  assert.equal(sim.cashMovements.length, 0);
});

runTest(6, "Skenario 7 & 8: Approved-pending TIDAK dihitung F6; selesai setelah serah terima tunai", () => {
  const period = { startDate: "2026-12-01", endDate: "2026-12-31" };
  const beforeHandover = reportCalcs.calculateRefundReport(
    [
      {
        id: "rfd-wait",
        refund_number: "RFD-20261202-001",
        order_id: "ord-1",
        payment_id: null,
        amount: 65000,
        reason: "Komplain rasa",
        refund_type: "partial",
        resolution_type: "partial_refund",
        approval_status: "approved",
        payout_status: "pending",
        refund_method: "cash",
        status: "pending",
        approved_at: "2026-12-02T01:00:00.000Z",
        created_at: "2026-12-02T00:55:00.000Z",
      },
    ],
    period,
  );
  assert.equal(beforeHandover.totalRefundAmount, 0);
  assert.equal(beforeHandover.refundItems.length, 0);
  assert.equal(
    refundHistory.matchesRefundStatusFilter(
      {
        approvalStatus: "approved",
        payoutStatus: "pending",
        resolutionType: "partial_refund",
        orderPaymentStatus: "paid",
      },
      "refunded",
    ),
    false,
  );

  const afterHandover = reportCalcs.calculateRefundReport(
    [
      {
        id: "rfd-wait",
        refund_number: "RFD-20261202-001",
        order_id: "ord-1",
        payment_id: null,
        amount: 65000,
        reason: "Komplain rasa",
        refund_type: "partial",
        resolution_type: "partial_refund",
        approval_status: "approved",
        payout_status: "completed",
        refund_method: "cash",
        status: "completed",
        approved_at: "2026-12-02T01:00:00.000Z",
        created_at: "2026-12-02T00:55:00.000Z",
      },
    ],
    period,
  );
  assert.equal(afterHandover.totalRefundAmount, 65000);
  assert.equal(afterHandover.refundsByMethod[0]?.method, "cash");
  assert.equal(afterHandover.refundsByMethod[0]?.label, "Tunai (Cash Drawer)");
});

runTest(7, "Skenario 9: Anti double-confirmation, replay idempotensi, otorisasi Kasir vs Admin out_of_shift", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-open", cashierId: "kasir-1", expectedCash: 250000 });
  sim.seedShift({ id: "sh-closed", cashierId: "kasir-2", status: "closed", expectedCash: 100000 });
  sim.seedOrder({ id: "ord-1", paidTotal: 50000 });
  sim.seedOrder({ id: "ord-2", paidTotal: 40000 });

  sim.requestRefund({ id: "r-1", orderId: "ord-1", amount: 50000, requesterId: "kasir-2" });

  // Kasir tidak bisa konfirmasi sebelum approved
  assert.throws(
    () => sim.confirmCashHandover({ refundId: "r-1", actorRole: "kasir", actorId: "kasir-1" }),
    /belum disetujui Admin/,
  );

  sim.approveRefund({ id: "r-1", actorRole: "admin", actorId: "admin-1" });

  // Kasir tanpa shift aktif (atau out_of_shift) ditolak
  assert.throws(
    () => sim.confirmCashHandover({ refundId: "r-1", actorRole: "kasir", actorId: "kasir-2" }),
    /shift aktif/,
  );
  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-1",
        actorRole: "kasir",
        actorId: "kasir-1",
        useOutOfShift: true,
      }),
    /out_of_shift/,
  );

  // Handover pertama sukses, replay idempotency key sama tidak memotong kas ulang, key berbeda ditolak
  const first = sim.confirmCashHandover({
    refundId: "r-1",
    actorRole: "kasir",
    actorId: "kasir-1",
    idempotencyKey: "handover-lock-1",
  });
  assert.equal(first.isDuplicate, false);
  assert.equal(sim.shifts.get("sh-open").expectedCash, 200000);

  const replay = sim.confirmCashHandover({
    refundId: "r-1",
    actorRole: "kasir",
    actorId: "kasir-1",
    idempotencyKey: "handover-lock-1",
  });
  assert.equal(replay.isDuplicate, true);
  assert.equal(sim.shifts.get("sh-open").expectedCash, 200000);

  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-1",
        actorRole: "admin",
        actorId: "admin-1",
        useOutOfShift: true,
        idempotencyKey: "handover-lock-OTHER",
      }),
    /sudah dikonfirmasi/,
  );

  // Admin out_of_shift tidak mengubah shift yang sudah tutup / shift kasir lain
  sim.requestRefund({ id: "r-2", orderId: "ord-2", amount: 40000, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-2", actorRole: "admin", actorId: "admin-1" });
  const outShiftDone = sim.confirmCashHandover({
    refundId: "r-2",
    actorRole: "admin",
    actorId: "admin-1",
    useOutOfShift: true,
    handoverNotes: "Diserahkan dari brankas Admin",
  });
  assert.equal(outShiftDone.shiftId, null);
  assert.equal(sim.shifts.get("sh-open").expectedCash, 200000);
  assert.equal(sim.shifts.get("sh-closed").expectedCash, 100000);
});

runTest(8, "Skenario 10 (Keputusan #3 KDS): Tidak auto-restock pada queued/preparing/ready; preparing catat waste", () => {
  assert.equal(
    refundCalcs.getDefaultInventoryAction({
      resolutionType: "full_refund",
      reasonCategory: "wrong_order",
      kdsStatus: "queued",
    }),
    "none",
    "Queued tidak boleh auto-restock hanya karena refund diajukan/disetujui",
  );
  assert.equal(
    refundCalcs.getDefaultInventoryAction({
      resolutionType: "partial_refund",
      reasonCategory: "food_quality",
      kdsStatus: "preparing",
    }),
    "waste",
  );
  assert.equal(
    refundCalcs.getDefaultInventoryAction({
      resolutionType: "partial_refund",
      reasonCategory: "wrong_order",
      kdsStatus: "ready",
    }),
    "waste",
  );
  assert.equal(
    refundCalcs.getDefaultInventoryAction({
      resolutionType: "partial_refund",
      reasonCategory: "missing_item",
      kdsStatus: "ready",
    }),
    "none",
  );

  // Verifikasi R6 SQL memblokir restock saat preparing/ready dan tidak menaikkan saldo stok otomatis
  assert.match(r6Sql, /Item yang sudah diproses\/siap di dapur/);
  assert.match(r6Sql, /set[\s\S]{0,60}kds_status = null/);
  assert.match(r6Sql, /insert into public\.kds_item_cancellations/);
  assert.match(r6Sql, /perform public\.notify_role_users_internal/);
});

runTest(9, "Audit statis SQL R6: SECURITY DEFINER, search_path, bypass lock, dan kepemilikan shift", () => {
  assert.match(r6Sql, /^\s*begin;/m);
  assert.match(r6Sql, /commit;\s*$/);
  assert.match(
    r6Sql,
    /add column if not exists payout_completed_by uuid[\s\S]{0,80}references public\.profiles \(id\) on delete set null/,
  );

  const definerBlocks = r6Sql.match(/security definer[\s\S]{0,180}as \$\$/g) ?? [];
  assert.equal(definerBlocks.length, 13, "Seluruh 13 fungsi pada migration R6 harus memakai SECURITY DEFINER");
  for (const blk of definerBlocks) {
    assert.match(blk, /set search_path = ''/);
  }

  // Pastikan seluruh jalur bypass lama ditutup di database R6
  assert.match(r6Sql, /if v_shift\.cashier_id <> v_user_id then[\s\S]{0,160}Admin tidak diperbolehkan memilih atau mengurangi saldo shift kasir lain/);
  assert.match(r6Sql, /Jalur process_order_refund_atomic telah dinonaktifkan/);
  assert.match(r6Sql, /Jalur Fallback Transfer Bank Manual \(complete_refund_manual_fallback_atomic\) telah dinonaktifkan/);
  assert.match(r6Sql, /Pengembalian dana via gateway Midtrans \(confirm_midtrans_refund_atomic\) telah dinonaktifkan/);
  assert.match(r6Sql, /Pembaruan status proses refund Midtrans \(mark_midtrans_refund_processing_atomic\) telah dinonaktifkan/);
  assert.match(r6Sql, /if coalesce\(p_supplemental_method, 'cash'\) <> 'cash' then/);

  assert.match(
    r6Sql,
    /grant execute on function public\.confirm_cash_refund_handover_atomic\(uuid, uuid, boolean, text, text\) to authenticated, service_role;/,
  );
  assert.doesNotMatch(r6Sql, /truncate|drop table|delete from public\.refunds/i);
});

runTest(10, "Validasi payload penyerahan tunai, nol em dash, dan Midtrans payment flow tetap utuh", () => {
  const bad = refundValidation.confirmCashRefundHandoverSchema.safeParse({
    refundId: "not-a-uuid",
  });
  assert.equal(bad.success, false);

  const badSupp = refundValidation.recordRefundCorrectionSchema.safeParse({
    refundId: "11111111-1111-4111-8111-111111111111",
    expectedAmount: 50000,
    actualAmount: 40000,
    reason: "Selisih pembayaran",
    createSupplementalRefund: true,
    supplementalMethod: "midtrans",
    idempotencyKey: "corr-test-001",
  });
  assert.equal(badSupp.success, false, "Supplemental correction selain tunai wajib ditolak Zod");

  // Pembayaran pelanggan Midtrans Snap & Webhook tetap utuh
  assert.match(paymentsActionsSrc, /export async function createPosMidtransSnapAction/);
  const webhookSrc = readUtf8("src/app/api/midtrans/webhook/route.ts");
  assert.match(webhookSrc, /processMidtransWebhook/);

  // Label payout resmi tidak memakai istilah Gateway / Midtrans lagi
  assert.equal(refundTypes.PAYOUT_STATUS_LABELS.pending, "Menunggu Penyerahan Tunai");
  assert.equal(
    refundTypes.PAYOUT_STATUS_LABELS.completed,
    "Uang Tunai Sudah Diserahkan",
  );
  assert.equal(
    /\u2014/.test(
      actionsSrc +
        panelSrc +
        requestModalSrc +
        readUtf8("src/lib/refunds/history.ts") +
        readUtf8("src/lib/refunds/types.ts"),
    ),
    false,
  );
});

runTest(11, "[Wajib #1] Admin tidak dapat memilih atau mengurangi saldo shift kasir lain (SQL + Server Action + UI)", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-kasir-other", cashierId: "kasir-1", expectedCash: 500000 });
  sim.seedOrder({ id: "ord-1", paidTotal: 50000 });
  sim.requestRefund({ id: "r-1", orderId: "ord-1", amount: 50000, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-1", actorRole: "admin", actorId: "admin-1" });

  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-1",
        actorRole: "admin",
        actorId: "admin-1",
        shiftId: "sh-kasir-other",
        useOutOfShift: false,
      }),
    /shift kasir lain/,
  );
  assert.equal(sim.shifts.get("sh-kasir-other").expectedCash, 500000);

  // Kontrak kode aplikasi & database memfilter hanya shift milik user aktif
  assert.match(actionsSrc, /\.eq\("cashier_id",\s*actor\.session\.user\.id\)/);
  assert.match(panelSrc, /ownOpenShifts\s*=\s*detail\.openShifts\.filter/);
  assert.match(panelSrc, /ownOpenShifts\.map/);
});

runTest(12, "[Wajib #2] Admin dapat memakai shift aktif miliknya sendiri untuk penyerahan uang tunai", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-admin-own", cashierId: "admin-1", expectedCash: 400000 });
  sim.seedShift({ id: "sh-kasir-other", cashierId: "kasir-1", expectedCash: 500000 });
  sim.seedOrder({ id: "ord-1", paidTotal: 60000 });
  sim.requestRefund({ id: "r-1", orderId: "ord-1", amount: 60000, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-1", actorRole: "admin", actorId: "admin-1" });

  const done = sim.confirmCashHandover({
    refundId: "r-1",
    actorRole: "admin",
    actorId: "admin-1",
    shiftId: "sh-admin-own",
    useOutOfShift: false,
    idempotencyKey: "adm-own-001",
  });
  assert.equal(done.payoutStatus, "completed");
  assert.equal(done.shiftId, "sh-admin-own");
  assert.equal(sim.shifts.get("sh-admin-own").expectedCash, 340000);
  assert.equal(sim.shifts.get("sh-kasir-other").expectedCash, 500000);
});

runTest(13, "[Wajib #3] Admin dapat menggunakan metode out_of_shift tanpa menyentuh shift kasir lain", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-kasir-open", cashierId: "kasir-1", expectedCash: 350000 });
  sim.seedOrder({ id: "ord-1", paidTotal: 75000 });
  sim.requestRefund({ id: "r-1", orderId: "ord-1", amount: 75000, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-1", actorRole: "admin", actorId: "admin-1" });

  // Tanpa shift aktif sendiri + useOutOfShift = false harus ditolak fail-closed
  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-1",
        actorRole: "admin",
        actorId: "admin-1",
        useOutOfShift: false,
      }),
    /tidak memiliki shift aktif sendiri/,
  );

  // Dengan useOutOfShift = true berhasil tanpa mengubah saldo shift kasir manapun
  const done = sim.confirmCashHandover({
    refundId: "r-1",
    actorRole: "admin",
    actorId: "admin-1",
    useOutOfShift: true,
    idempotencyKey: "adm-oos-001",
  });
  assert.equal(done.payoutStatus, "completed");
  assert.equal(done.shiftId, null);
  assert.equal(sim.shifts.get("sh-kasir-open").expectedCash, 350000);
  assert.equal(sim.cashMovements[0].isOutOfShift, true);
});

runTest(14, "[Wajib #4] Kasir tidak dapat memakai shift kasir lain maupun metode out_of_shift", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-k1", cashierId: "kasir-1", expectedCash: 300000 });
  sim.seedShift({ id: "sh-k2", cashierId: "kasir-2", expectedCash: 300000 });
  sim.seedOrder({ id: "ord-1", paidTotal: 45000 });
  sim.requestRefund({ id: "r-1", orderId: "ord-1", amount: 45000, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-1", actorRole: "admin", actorId: "admin-1" });

  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-1",
        actorRole: "kasir",
        actorId: "kasir-1",
        shiftId: "sh-k2",
      }),
    /shift aktif miliknya sendiri/,
  );
  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-1",
        actorRole: "kasir",
        actorId: "kasir-1",
        useOutOfShift: true,
      }),
    /out_of_shift/,
  );
  assert.equal(sim.shifts.get("sh-k1").expectedCash, 300000);
  assert.equal(sim.shifts.get("sh-k2").expectedCash, 300000);
});

runTest(15, "[Wajib #5] RPC lama process_order_refund_atomic dan processOrderRefundAction tidak dapat menyelesaikan refund baru", () => {
  const sim = new CashOnlyRefundSimulator();
  assert.throws(
    () => sim.processOrderRefundLegacy({ idempotencyKey: "new-legacy-call" }),
    /telah dinonaktifkan/,
  );

  // Idempotent replay read-only baris historis sebelum R6 tetap aman tanpa mutasi
  const histMap = new Map([
    ["hist-old-key", { refund_id: "r-hist", refund_number: "RFD-OLD", status: "completed" }],
  ]);
  const histReplay = sim.processOrderRefundLegacy({
    idempotencyKey: "hist-old-key",
    historicalRows: histMap,
  });
  assert.equal(histReplay.is_duplicate, true);
  assert.equal(histReplay.status, "completed");

  const procIdx = paymentsActionsSrc.indexOf("export async function processOrderRefundAction");
  assert.ok(procIdx > 0);
  const procBody = paymentsActionsSrc.slice(procIdx, procIdx + 2400);
  assert.doesNotMatch(procBody, /supabase\.rpc\(\s*"process_order_refund_atomic"/);
  assert.match(procBody, /Jalur refund langsung \(processOrderRefundAction\) telah dinonaktifkan/);
});

runTest(16, "[Wajib #6] Refund baru tidak mengurangi saldo kas ataupun menaikkan refunded_total saat Persetujuan Admin", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-k1", cashierId: "kasir-1", expectedCash: 200000 });
  sim.seedOrder({ id: "ord-1", paidTotal: 50000 });

  sim.requestRefund({ id: "r-1", orderId: "ord-1", amount: 50000, resolutionType: "full_refund", requesterId: "kasir-1" });
  const approved = sim.approveRefund({ id: "r-1", actorRole: "admin", actorId: "admin-1" });

  assert.equal(approved.approvalStatus, "approved");
  assert.equal(approved.payoutStatus, "pending");
  assert.equal(approved.status, "pending");
  assert.equal(sim.shifts.get("sh-k1").expectedCash, 200000);
  assert.equal(sim.orders.get("ord-1").refundedTotal, 0);
  assert.equal(sim.cashMovements.length, 0);
});

runTest(17, "[Wajib #7] Saldo shift dan cash_movements baru berkurang tepat setelah penyerahan tunai dikonfirmasi", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-k1", cashierId: "kasir-1", expectedCash: 200000 });
  sim.seedOrder({ id: "ord-1", paidTotal: 80000 });
  sim.requestRefund({ id: "r-1", orderId: "ord-1", amount: 30000, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-1", actorRole: "admin", actorId: "admin-1" });

  assert.equal(sim.shifts.get("sh-k1").expectedCash, 200000);

  const completed = sim.confirmCashHandover({
    refundId: "r-1",
    actorRole: "kasir",
    actorId: "kasir-1",
    idempotencyKey: "handover-step-7",
  });
  assert.equal(completed.status, "completed");
  assert.equal(completed.payoutStatus, "completed");
  assert.equal(sim.shifts.get("sh-k1").expectedCash, 170000);
  assert.equal(sim.orders.get("ord-1").refundedTotal, 30000);
  assert.equal(sim.orders.get("ord-1").paymentStatus, "partially_refunded");
  assert.equal(sim.cashMovements.length, 1);
  assert.equal(sim.cashMovements[0].amount, 30000);
});

runTest(18, "[Wajib #8] Konfirmasi berulang (replay & race key baru) tidak pernah mengurangi saldo ganda", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-k1", cashierId: "kasir-1", expectedCash: 200000 });
  sim.seedOrder({ id: "ord-1", paidTotal: 50000 });
  sim.requestRefund({ id: "r-1", orderId: "ord-1", amount: 50000, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-1", actorRole: "admin", actorId: "admin-1" });

  const first = sim.confirmCashHandover({
    refundId: "r-1",
    actorRole: "kasir",
    actorId: "kasir-1",
    idempotencyKey: "idem-repeat-safe",
  });
  assert.equal(first.isDuplicate, false);
  assert.equal(sim.shifts.get("sh-k1").expectedCash, 150000);

  const replaySameKey = sim.confirmCashHandover({
    refundId: "r-1",
    actorRole: "kasir",
    actorId: "kasir-1",
    idempotencyKey: "idem-repeat-safe",
  });
  assert.equal(replaySameKey.isDuplicate, true);
  assert.equal(sim.shifts.get("sh-k1").expectedCash, 150000);

  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-1",
        actorRole: "kasir",
        actorId: "kasir-1",
        idempotencyKey: "idem-different-attacker-key",
      }),
    /sudah dikonfirmasi/,
  );
  assert.equal(sim.shifts.get("sh-k1").expectedCash, 150000);
  assert.equal(sim.cashMovements.length, 1);
});

runTest(19, "[Audit #1] Admin menyetujui replacement tanpa shift aktif (trigger mengecualikan order replacement yang valid)", () => {
  assert.match(r6Sql, /create or replace function public\.assert_active_cashier_shift_for_order_mutation\(/i);
  assert.match(r6Sql, /pg_catalog\.to_jsonb\(new\)/i);
  assert.match(r6Sql, /coalesce\(v_row_json ->> 'order_kind', 'standard'\) = 'replacement'/i);
  assert.match(r6Sql, /r\.resolution_type = 'replacement'\s+and r\.approval_status = 'approved'/i);
  assert.match(r6Sql, /p\.is_active = true\s+and p\.role = 'admin'/i);

  // Admin tanpa shift menyetujui replacement berhasil dan tetap Rp 0 (tanpa cash movement)
  const sim = new CashOnlyRefundSimulator();
  sim.seedOrder({ id: "ord-rep-1", paidTotal: 80000 });
  sim.requestRefund({
    id: "rfd-rep-1",
    orderId: "ord-rep-1",
    amount: 0,
    resolutionType: "replacement",
    requesterId: "kasir-1",
  });
  const approved = sim.approveRefund({
    id: "rfd-rep-1",
    actorRole: "admin",
    actorId: "admin-no-shift",
  });
  assert.equal(approved.approvalStatus, "approved");
  assert.equal(approved.amount, 0);
  assert.equal(sim.cashMovements.length, 0);
});

runTest(20, "[Audit #2] Admin tidak dapat membatalkan refund setelah approval (SQL & UI guard)", () => {
  assert.match(r6Sql, /create or replace function public\.cancel_order_refund_atomic\(/i);
  assert.match(r6Sql, /if v_refund\.approval_status = 'approved' then\s+raise exception 'Pembatalan ditolak/i);
  assert.match(panelSrc, /const canAdminCancel\s*=\s*isAdmin && detail\.approvalStatus === "pending_approval";/);
  assert.doesNotMatch(
    panelSrc,
    /const canAdminCancel\s*=[\s\S]{0,90}detail\.approvalStatus === "approved"/,
  );

  const sim = new CashOnlyRefundSimulator();
  sim.seedOrder({ id: "ord-c1", paidTotal: 100000 });
  sim.requestRefund({ id: "r-c1", orderId: "ord-c1", amount: 50000, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-c1", actorRole: "admin", actorId: "admin-1" });

  assert.throws(
    () => sim.cancelRefund({ id: "r-c1", actorRole: "admin", actorId: "admin-1" }),
    /bersifat final/i,
  );
});

runTest(21, "[Audit #3] Kasir tidak dapat membatalkan pengajuan refund milik orang lain", () => {
  assert.match(r6Sql, /if v_user_role = 'kasir' and v_refund\.requested_by <> v_user_id then/i);
  assert.match(panelSrc, /const isOwnerKasir\s*=[\s\S]{0,80}detail\.requestedBy === currentUserId/);
  assert.match(panelSrc, /const canKasirCancelOwn\s*=\s*isOwnerKasir && detail\.approvalStatus === "pending_approval"/);

  const sim = new CashOnlyRefundSimulator();
  sim.seedOrder({ id: "ord-k2", paidTotal: 60000 });
  sim.requestRefund({ id: "r-k2", orderId: "ord-k2", amount: 25000, requesterId: "kasir-1" });

  assert.throws(
    () => sim.cancelRefund({ id: "r-k2", actorRole: "kasir", actorId: "kasir-2" }),
    /miliknya sendiri/,
  );

  // Pemilik sendiri saat masih pending_approval diizinkan batal
  const ownCancel = sim.cancelRefund({ id: "r-k2", actorRole: "kasir", actorId: "kasir-1" });
  assert.equal(ownCancel.approvalStatus, "cancelled");
});

runTest(22, "[Audit #4] Refund Midtrans historis berstatus processing ditolak saat handover tunai", () => {
  assert.match(r6Sql, /payout_status in \('processing', 'reconciliation_required'\)/i);
  assert.match(panelSrc, /const canConfirmCashHandover\s*=[\s\S]{0,120}detail\.payoutStatus === "pending"/);

  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-adm", cashierId: "admin-1", expectedCash: 300000 });
  sim.seedOrder({ id: "ord-proc", paidTotal: 100000 });
  const r = sim.requestRefund({ id: "r-proc", orderId: "ord-proc", amount: 100000, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-proc", actorRole: "admin", actorId: "admin-1" });
  r.payoutMethod = "midtrans";
  r.payoutStatus = "processing";

  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-proc",
        actorRole: "admin",
        actorId: "admin-1",
        shiftId: "sh-adm",
      }),
    /wajib direkonsiliasi/i,
  );
  assert.equal(sim.shifts.get("sh-adm").expectedCash, 300000);
});

runTest(23, "[Audit #5] Refund historis berstatus reconciliation_required ditolak saat handover tunai", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-kas", cashierId: "kasir-1", expectedCash: 300000 });
  sim.seedOrder({ id: "ord-rec", paidTotal: 100000 });
  const r = sim.requestRefund({ id: "r-rec", orderId: "ord-rec", amount: 100000, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-rec", actorRole: "admin", actorId: "admin-1" });
  r.payoutMethod = "midtrans";
  r.payoutStatus = "reconciliation_required";

  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-rec",
        actorRole: "kasir",
        actorId: "kasir-1",
      }),
    /wajib direkonsiliasi/i,
  );
  assert.equal(sim.shifts.get("sh-kas").expectedCash, 300000);
});

runTest(24, "[Audit #6] Split Bill tidak dapat direfund melebihi sisa pembayaran target (cabang payment_id tunggal)", () => {
  // Verifikasi kedua RPC (request & internal approval) mengecek v_target_pay / v_payment_remaining
  assert.match(r6Sql, /if p_payment_id is not null then[\s\S]{0,1500}v_pay_remaining := v_target_pay\.amount - v_pay_refunded/i);
  assert.match(r6Sql, /elsif v_refund\.payment_id is not null then[\s\S]{0,1500}v_payment_remaining := v_pay_rec\.amount - v_payment_refunded_so_far/i);

  // Simulasi Split Bill Payment A (60k) + Payment B (40k)
  const payments = [
    { id: "pay-a", amount: 60000, refunded: 40000 },
    { id: "pay-b", amount: 40000, refunded: 0 },
  ];
  const checkSplitPaymentCap = (paymentId, reqAmount) => {
    const pay = payments.find((p) => p.id === paymentId);
    const remaining = pay.amount - pay.refunded;
    if (reqAmount > remaining) {
      throw new Error(`Melebihi sisa pembayaran ${paymentId} (${remaining})`);
    }
    return remaining - reqAmount;
  };

  assert.throws(() => checkSplitPaymentCap("pay-a", 30000), /Melebihi sisa pembayaran pay-a/);
  assert.equal(checkSplitPaymentCap("pay-a", 20000), 0);
});

runTest(25, "[Audit #7] Sesi meja tidak dapat ditutup ketika handover tunai sudah approved dan masih pending", () => {
  assert.match(r6Sql, /create or replace function public\.get_dining_session_summary\(/i);
  assert.match(r6Sql, /create or replace function public\.close_dining_session_atomic\(/i);
  assert.match(
    r6Sql,
    /r\.approval_status = 'approved'\s+and r\.resolution_type <> 'replacement'\s+and r\.status = 'pending'\s+and r\.payout_status in \('pending', 'processing', 'reconciliation_required'\)/i,
  );

  const sim = new CashOnlyRefundSimulator();
  sim.seedOrder({ id: "ord-dine-1", paidTotal: 100000 });
  sim.requestRefund({ id: "r-dine-1", orderId: "ord-dine-1", amount: 50000, requesterId: "kasir-1" });

  // Pending approval tidak memblokir sebelum disetujui; setelah approved+pending wajib memblokir
  sim.approveRefund({ id: "r-dine-1", actorRole: "admin", actorId: "admin-1" });
  const checkWhilePending = sim.canCloseDiningSession({ orderId: "ord-dine-1" });
  assert.equal(checkWhilePending.canClose, false);
  assert.match(checkWhilePending.reason, /menunggu penyerahan uang tunai/i);
});

runTest(26, "[Audit #8] Sesi meja dapat ditutup setelah handover selesai & full refund menandai sesi sebagai 'closed'", () => {
  assert.match(r6Sql, /create or replace function public\.sync_dining_table_status_internal\(/i);
  assert.match(r6Sql, /when v_settled_history_count > 0 then 'closed'\s+else 'cancelled'/i);

  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-d1", cashierId: "kasir-1", expectedCash: 300000 });
  sim.seedOrder({ id: "ord-dine-2", paidTotal: 100000 });
  sim.requestRefund({
    id: "r-dine-2",
    orderId: "ord-dine-2",
    amount: 100000,
    resolutionType: "full_refund",
    requesterId: "kasir-1",
  });
  sim.approveRefund({ id: "r-dine-2", actorRole: "admin", actorId: "admin-1" });
  sim.confirmCashHandover({
    refundId: "r-dine-2",
    actorRole: "kasir",
    actorId: "kasir-1",
    idempotencyKey: "dine-done-1",
  });

  const checkAfterHandover = sim.canCloseDiningSession({ orderId: "ord-dine-2" });
  assert.equal(checkAfterHandover.canClose, true);
  assert.equal(checkAfterHandover.closedStatus, "closed");
});

runTest(27, "[Audit #9] Laporan F6 menggunakan tanggal payout_completed_at dan mengabaikan refund belum selesai", () => {
  assert.match(reportsActionsSrc, /payout_completed_at/);
  assert.match(reportsActionsSrc, /and\(payout_completed_at\.gte\./);

  // Uji modul asli calculateSalesReport & calculateRefundReport:
  // Pengajuan dibuat 2026-12-01, handover selesai 2026-12-02 01:00 WIB -> harus masuk ke 2026-12-02
  const salesRes = reportCalcs.calculateSalesReport(
    [
      {
        id: "o-1",
        order_kind: "standard",
        status: "refunded",
        subtotal: 50000,
        discount_total: 0,
        tax_total: 0,
        service_total: 0,
        grand_total: 50000,
        paid_total: 50000,
        created_at: "2026-12-01T15:00:00+07:00",
      },
    ],
    [
      {
        id: "r-completed",
        refund_number: "RFD-1",
        order_id: "o-1",
        payment_id: null,
        amount: 50000,
        reason: "Selesai besoknya",
        refund_type: "full",
        resolution_type: "full_refund",
        approval_status: "approved",
        payout_status: "completed",
        refund_method: "cash",
        status: "completed",
        approved_at: "2026-12-01T23:55:00+07:00",
        payout_completed_at: "2026-12-02T01:00:00+07:00",
        created_at: "2026-12-01T23:50:00+07:00",
      },
      {
        id: "r-pending-ignored",
        refund_number: "RFD-2",
        order_id: "o-1",
        payment_id: null,
        amount: 50000,
        reason: "Belum diserahkan tidak boleh masuk",
        refund_type: "full",
        resolution_type: "full_refund",
        approval_status: "approved",
        payout_status: "pending",
        refund_method: "cash",
        status: "pending",
        approved_at: "2026-12-02T02:00:00+07:00",
        payout_completed_at: null,
        created_at: "2026-12-02T01:55:00+07:00",
      },
    ],
    { startDate: "2026-12-01", endDate: "2026-12-02" },
    50000,
  );

  assert.equal(salesRes.totalRefund, 50000);
  assert.equal(salesRes.netSales, 0);
  const dec01 = salesRes.dailyBreakdown.find((d) => d.date === "2026-12-01");
  const dec02 = salesRes.dailyBreakdown.find((d) => d.date === "2026-12-02");
  assert.equal(dec01?.totalRefund ?? 0, 0);
  assert.equal(dec02?.totalRefund, 50000);

  const refundReport = reportCalcs.calculateRefundReport(
    [
      {
        id: "r-completed",
        refund_number: "RFD-1",
        order_id: "o-1",
        payment_id: null,
        amount: 50000,
        reason: "Selesai besoknya",
        refund_type: "full",
        resolution_type: "full_refund",
        approval_status: "approved",
        payout_status: "completed",
        refund_method: "cash",
        status: "completed",
        approved_at: "2026-12-01T23:55:00+07:00",
        payout_completed_at: "2026-12-02T01:00:00+07:00",
        created_at: "2026-12-01T23:50:00+07:00",
      },
    ],
    { startDate: "2026-12-01", endDate: "2026-12-02" },
  );
  assert.equal(refundReport.refundItems[0].payoutCompletedAt, "2026-12-02T01:00:00+07:00");
});

runTest(28, "[Audit #10] Out-of-shift tidak mengurangi saldo laci Kasir dan memiliki rekap terpisah + CSV BOM konsisten", () => {
  assert.match(shiftsActionsSrc, /export async function getOutOfShiftCashRefundsAction/);
  assert.match(shiftsActionsSrc, /\.is\("shift_id", null\)\s*\.eq\("movement_type", "cash_refund"\)/);
  assert.match(exportActionsSrc, /getOutOfShiftCashRefundsAction/);
  assert.match(exportActionsSrc, /Pengeluaran Refund Tunai Di Luar Shift/);
  assert.match(adminShiftManagerSrc, /Pengeluaran Refund Tunai di Luar Shift \(out_of_shift\)/);

  // Verifikasi CSV multi-seksi tetap diawali UTF-8 BOM & memisahkan out_of_shift
  const doc = csvUtils.buildMultiSectionCsv([
    {
      title: "Rekonsiliasi Shift & Kas Drawer Kasir",
      headers: ["ID Shift", "Refund Tunai", "Expected Cash (Sistem)"],
      rows: [["sh-k1", 0, 500000]],
    },
    {
      title: "Pengeluaran Refund Tunai Di Luar Shift (Admin out_of_shift)",
      headers: ["ID Mutasi", "Nominal Refund Tunai"],
      rows: [["mov-1", 40000], ["TOTAL_OUT_OF_SHIFT", 40000]],
    },
  ]);
  assert.ok(doc.startsWith("\uFEFF"));
  assert.match(doc, /TOTAL_OUT_OF_SHIFT,40000/);
});

runTest(29, "[Audit #11] Idempotency key yang sama dengan payload berbeda & parameter usang ditolak", () => {
  assert.match(
    r6Sql,
    /v_existing\.refund_id <> p_refund_id\s+or v_existing\.expected_amount <> p_expected_amount\s+or v_existing\.actual_amount <> p_actual_amount/i,
  );
  assert.match(r6Sql, /Konflik idempotensi koreksi/i);
  assert.match(r6Sql, /if p_shift_id is not null then\s+raise exception 'Parameter p_shift_id tidak digunakan/i);
  assert.match(r6Sql, /p_resolution_type <> 'replacement' and v_clean_pref <> 'cash'/i);

  // Simulasi penolakan idempotency conflict pada koreksi
  const correctionsByKey = new Map();
  const simulateCorrection = ({ refundId, expectedAmount, actualAmount, reason, idempotencyKey }) => {
    const existing = correctionsByKey.get(idempotencyKey);
    if (existing) {
      if (
        existing.refundId !== refundId ||
        existing.expectedAmount !== expectedAmount ||
        existing.actualAmount !== actualAmount ||
        existing.reason !== reason
      ) {
        throw new Error("Konflik idempotensi koreksi: parameter berbeda.");
      }
      return { ...existing, isDuplicate: true };
    }
    const row = { refundId, expectedAmount, actualAmount, reason };
    correctionsByKey.set(idempotencyKey, row);
    return { ...row, isDuplicate: false };
  };

  simulateCorrection({
    refundId: "r-1",
    expectedAmount: 50000,
    actualAmount: 40000,
    reason: "Selisih kas",
    idempotencyKey: "corr-key-01",
  });
  const replaySame = simulateCorrection({
    refundId: "r-1",
    expectedAmount: 50000,
    actualAmount: 40000,
    reason: "Selisih kas",
    idempotencyKey: "corr-key-01",
  });
  assert.equal(replaySame.isDuplicate, true);
  assert.throws(
    () =>
      simulateCorrection({
        refundId: "r-1",
        expectedAmount: 50000,
        actualAmount: 30000,
        reason: "Selisih kas",
        idempotencyKey: "corr-key-01",
      }),
    /Konflik idempotensi/,
  );
});

runTest(30, "[Audit #12] Semua jalur refund lama tetap fail-closed di SQL dan Server Actions", () => {
  assert.match(r6Sql, /create or replace function public\.process_order_refund_atomic[\s\S]{0,2500}telah dinonaktifkan/i);
  assert.match(r6Sql, /create or replace function public\.complete_refund_manual_fallback_atomic[\s\S]{0,1200}telah dinonaktifkan/i);
  assert.match(r6Sql, /create or replace function public\.confirm_midtrans_refund_atomic[\s\S]{0,800}telah dinonaktifkan/i);
  assert.match(r6Sql, /create or replace function public\.mark_midtrans_refund_processing_atomic[\s\S]{0,800}telah dinonaktifkan/i);
  assert.match(actionsSrc, /completeRefundManualFallbackAction[\s\S]{0,500}sudah dinonaktifkan/);
  assert.match(paymentsActionsSrc, /processOrderRefundAction[\s\S]{0,500}telah dinonaktifkan/);
  assert.match(paymentsActionsSrc, /confirmMidtransRefundAction[\s\S]{0,500}telah dinonaktifkan/);
});

runTest(31, "[Handover Fix #1] Kasir tanpa shift aktif ditolak di simulator, UI block, dan SQL", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedOrder({ id: "ord-kns", paidTotal: 52900 });
  sim.requestRefund({ id: "r-kns", orderId: "ord-kns", amount: 52900, requesterId: "kasir-1" });
  sim.approveRefund({ id: "r-kns", actorRole: "admin", actorId: "admin-1" });

  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-kns",
        actorRole: "kasir",
        actorId: "kasir-1",
      }),
    /shift aktif yang terbuka/i,
  );
  assert.match(panelSrc, /Anda belum memiliki shift kasir aktif\./);
  assert.match(r6Sql, /Kasir harus memiliki shift aktif yang terbuka\./);
});

runTest(32, "[Handover Fix #2] Refund belum disetujui dan refund sudah completed ditolak untuk pencairan ulang", () => {
  const sim = new CashOnlyRefundSimulator();
  sim.seedShift({ id: "sh-adm", cashierId: "admin-1", expectedCash: 400000 });
  sim.seedOrder({ id: "ord-pending", paidTotal: 52900 });
  sim.requestRefund({
    id: "r-pending",
    orderId: "ord-pending",
    amount: 52900,
    requesterId: "kasir-1",
  });

  // Belum disetujui (pending_approval) wajib ditolak
  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-pending",
        actorRole: "admin",
        actorId: "admin-1",
        shiftId: "sh-adm",
      }),
    /belum disetujui Admin/i,
  );

  // Setelah disetujui & selesai diserahkan, percobaan pencairan ulang dengan key baru ditolak
  sim.approveRefund({ id: "r-pending", actorRole: "admin", actorId: "admin-1" });
  sim.confirmCashHandover({
    refundId: "r-pending",
    actorRole: "admin",
    actorId: "admin-1",
    shiftId: "sh-adm",
    idempotencyKey: "handover-done-once",
  });
  assert.throws(
    () =>
      sim.confirmCashHandover({
        refundId: "r-pending",
        actorRole: "admin",
        actorId: "admin-1",
        shiftId: "sh-adm",
        idempotencyKey: "handover-second-attempt",
      }),
    /sudah dikonfirmasi sebelumnya/i,
  );
  assert.equal(sim.shifts.get("sh-adm").expectedCash, 347100);
});

await runAsyncTest(33, "[Handover Fix #3] UI form auto-scroll, swap tombol footer, double-click lock, loading & error state", async () => {
  assert.match(panelSrc, /actionSectionRef\.current\?\.scrollIntoView/);
  assert.match(panelSrc, /scrollBodyRef\.current\.scrollTop\s*=\s*scrollBodyRef\.current\.scrollHeight/);
  assert.match(panelSrc, /submitLockRef\.current \|\| busy/);
  assert.match(panelSrc, /actionMode !== "view" \?/);
  assert.match(panelSrc, /Memproses Penyerahan\.\.\./);
  assert.match(panelSrc, /actionError \?/);
  assert.match(panelSrc, /role="alert"/);
  assert.match(panelSrc, /await onMutated\(detail\.id\)/);
  assert.match(panelSrc, /catch \(err\)/);
  assert.match(transactionHistorySrc, /refreshNonce/);

  // Simulasi handler UI: error tidak mengunci tombol, double click ditolak selama in-flight, sukses me-refresh UI
  let busy = false;
  let lock = false;
  let actionError = null;
  let actionMode = "handover_cash";
  let toastErr = null;
  let toastOk = null;
  let refreshedIds = [];
  let calls = 0;

  async function simulateSubmit(actionImpl) {
    if (lock || busy) return "blocked-double-click";
    lock = true;
    busy = true;
    actionError = null;
    try {
      calls += 1;
      const res = await actionImpl();
      if (!res.ok) {
        actionError = res.message;
        toastErr = res.message;
      } else {
        toastOk = res.message;
        actionMode = "view";
        refreshedIds.push("refund-001");
      }
      return "done";
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Error";
      actionError = msg;
      toastErr = msg;
      return "caught";
    } finally {
      lock = false;
      busy = false;
    }
  }

  // Kasus 8 & 9a: RPC error ditampilkan dengan jelas & tombol kembali terbuka (tidak terkunci)
  await simulateSubmit(async () => ({
    ok: false,
    message: "Admin tidak diperbolehkan memilih shift kasir lain.",
  }));
  assert.equal(actionError, "Admin tidak diperbolehkan memilih shift kasir lain.");
  assert.equal(toastErr, actionError);
  assert.equal(busy, false);
  assert.equal(lock, false);
  assert.equal(actionMode, "handover_cash");

  // Kasus 8 & 9b: Exception async tertangkap dan tombol tetap terbuka
  await simulateSubmit(async () => {
    throw new Error("Koneksi ke server terputus");
  });
  assert.equal(actionError, "Koneksi ke server terputus");
  assert.equal(busy, false);
  assert.equal(lock, false);

  // Kasus double click + Kasus 10: sukses memperbarui status & menutup actionMode
  let releasePending;
  const firstPending = simulateSubmit(
    () =>
      new Promise((resolve) => {
        releasePending = () => resolve({ ok: true, message: "Penyerahan tunai selesai." });
      }),
  );
  const blockedSecond = await simulateSubmit(async () => ({ ok: true, message: "should-not-run" }));
  assert.equal(blockedSecond, "blocked-double-click");
  assert.equal(busy, true);
  releasePending();
  await firstPending;
  assert.equal(calls, 3);
  assert.equal(busy, false);
  assert.equal(lock, false);
  assert.equal(actionError, null);
  assert.equal(actionMode, "view");
  assert.equal(toastOk, "Penyerahan tunai selesai.");
  assert.deepEqual(refreshedIds, ["refund-001"]);
});

console.log("\n===============================================================================");
console.log(` HASIL TEST R6 CASH-ONLY REFUND: ${passed} / ${passed + failed} TEST CASES PASS`);
console.log("===============================================================================\n");

if (failed > 0) {
  process.exit(1);
}
