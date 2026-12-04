#!/usr/bin/env node
/**
 * NINE LICIOUS POS - CASHIER REFUND & HISTORY TEST SUITE
 *
 * Pure offline verification (TypeScript module loader + RBAC/UI/RLS contract assertions).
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

const refundHistory = loadTsModule("src/lib/refunds/history.ts");
const refundTypes = loadTsModule("src/lib/refunds/types.ts");
const refundValidation = loadTsModule("src/lib/refunds/validation.ts");

function makeSampleRefunds() {
  const kasir1 = "11111111-1111-4111-8111-111111111111";
  const kasir2 = "22222222-2222-4222-8222-222222222222";
  const admin1 = "99999999-9999-4999-8999-999999999999";

  return [
    {
      id: "rfd-1",
      refundNumber: "RFD-20261201-001",
      orderId: "ord-1",
      orderNumber: "ORD-00101",
      queueNumber: "A014",
      orderPaymentStatus: "paid",
      tableName: "3",
      orderType: "dine_in",
      resolutionType: "partial_refund",
      reasonCategory: "food_quality",
      approvalStatus: "pending_approval",
      payoutStatus: "not_required",
      payoutMethod: null,
      refundMethod: "cash",
      amount: 35000,
      reason: "Pasta kurang matang",
      chronology: "Pelanggan mengembalikan porsi setelah suapan pertama",
      rejectionReason: null,
      cancellationReason: null,
      approvalNotes: null,
      midtransConfirmationNotes: [],
      requestedBy: kasir1,
      requesterName: "Kasir Satu",
      requesterUsername: "kasir1",
      reviewedBy: null,
      reviewerName: null,
      reviewedAt: null,
      cancelledBy: null,
      cancellerName: null,
      cancelledAt: null,
      payoutCompletedAt: null,
      gatewayRefundId: null,
      payoutReference: null,
      shiftId: null,
      parentRefundId: null,
      evidenceCount: 1,
      replacementStatus: null,
      replacementOrderNumber: null,
      createdAt: "2026-12-01T02:00:00.000Z",
    },
    {
      id: "rfd-2",
      refundNumber: "RFD-20261201-002",
      orderId: "ord-2",
      orderNumber: "ORD-00102",
      queueNumber: "A015",
      orderPaymentStatus: "partially_refunded",
      tableName: null,
      orderType: "takeaway",
      resolutionType: "partial_refund",
      reasonCategory: "missing_item",
      approvalStatus: "approved",
      payoutStatus: "completed",
      payoutMethod: "cash",
      refundMethod: "cash",
      amount: 25000,
      reason: "Es kopi lupa dimasukkan ke kantong takeaway",
      chronology: "Pelanggan kembali 10 menit setelah ambil order",
      rejectionReason: null,
      cancellationReason: null,
      approvalNotes: "Cairkan dari kas laci shift aktif",
      midtransConfirmationNotes: [],
      requestedBy: kasir2,
      requesterName: "Kasir Dua",
      requesterUsername: "kasir2",
      reviewedBy: admin1,
      reviewerName: "Admin Utama",
      reviewedAt: "2026-12-01T02:15:00.000Z",
      cancelledBy: null,
      cancellerName: null,
      cancelledAt: null,
      payoutCompletedAt: "2026-12-01T02:15:05.000Z",
      gatewayRefundId: null,
      payoutReference: null,
      shiftId: "shf-1",
      parentRefundId: null,
      evidenceCount: 1,
      replacementStatus: null,
      replacementOrderNumber: null,
      createdAt: "2026-12-01T02:10:00.000Z",
    },
    {
      id: "rfd-3",
      refundNumber: "RFD-20261201-003",
      orderId: "ord-3",
      orderNumber: "ORD-00103",
      queueNumber: "B007",
      orderPaymentStatus: "refunded",
      tableName: "8",
      orderType: "dine_in",
      resolutionType: "full_refund",
      reasonCategory: "stock_unavailable",
      approvalStatus: "approved",
      payoutStatus: "completed",
      payoutMethod: "midtrans",
      refundMethod: "midtrans",
      amount: 120000,
      reason: "Bahan utama habis setelah order masuk",
      chronology: "Staf dapur konfirmasi stok habis sebelum masak",
      rejectionReason: null,
      cancellationReason: null,
      approvalNotes: "Full refund Midtrans terkonfirmasi",
      midtransConfirmationNotes: [],
      requestedBy: kasir1,
      requesterName: "Kasir Satu",
      requesterUsername: "kasir1",
      reviewedBy: admin1,
      reviewerName: "Admin Utama",
      reviewedAt: "2026-12-01T02:20:00.000Z",
      cancelledBy: null,
      cancellerName: null,
      cancelledAt: null,
      payoutCompletedAt: "2026-12-01T02:22:00.000Z",
      gatewayRefundId: "RF-MT-003",
      payoutReference: null,
      shiftId: null,
      parentRefundId: null,
      evidenceCount: 0,
      replacementStatus: null,
      replacementOrderNumber: null,
      createdAt: "2026-12-01T02:18:00.000Z",
    },
    {
      id: "rfd-4",
      refundNumber: "RFD-20261201-004",
      orderId: "ord-4",
      orderNumber: "ORD-00104",
      queueNumber: "A019",
      orderPaymentStatus: "paid",
      tableName: null,
      orderType: "takeaway",
      resolutionType: "full_refund",
      reasonCategory: "payment_issue",
      approvalStatus: "approved",
      payoutStatus: "reconciliation_required",
      payoutMethod: "midtrans",
      refundMethod: "midtrans",
      amount: 75000,
      reason: "Pelanggan terdebet ganda di QRIS Midtrans",
      chronology: "Mutasi masuk 2 kali pada order yang sama",
      rejectionReason: null,
      cancellationReason: null,
      approvalNotes: "Menunggu konfirmasi gateway / fallback",
      midtransConfirmationNotes: [],
      requestedBy: kasir2,
      requesterName: "Kasir Dua",
      requesterUsername: "kasir2",
      reviewedBy: admin1,
      reviewerName: "Admin Utama",
      reviewedAt: "2026-12-01T02:30:00.000Z",
      cancelledBy: null,
      cancellerName: null,
      cancelledAt: null,
      payoutCompletedAt: null,
      gatewayRefundId: null,
      payoutReference: null,
      shiftId: null,
      parentRefundId: null,
      evidenceCount: 2,
      replacementStatus: null,
      replacementOrderNumber: null,
      createdAt: "2026-12-01T02:25:00.000Z",
    },
    {
      id: "rfd-5",
      refundNumber: "RFD-20261201-005",
      orderId: "ord-5",
      orderNumber: "ORD-00105",
      queueNumber: "A021",
      orderPaymentStatus: "paid",
      tableName: "1",
      orderType: "dine_in",
      resolutionType: "partial_refund",
      reasonCategory: "other",
      approvalStatus: "rejected",
      payoutStatus: "not_required",
      payoutMethod: null,
      refundMethod: "cash",
      amount: 45000,
      reason: "Pelanggan berubah pikiran setelah makanan habis",
      chronology: "Menu dikonsumsi penuh tanpa keluhan mutu",
      rejectionReason: "Menu sudah dikonsumsi habis dan tidak ada cacat mutu.",
      cancellationReason: null,
      approvalNotes: null,
      midtransConfirmationNotes: [],
      requestedBy: kasir1,
      requesterName: "Kasir Satu",
      requesterUsername: "kasir1",
      reviewedBy: admin1,
      reviewerName: "Admin Utama",
      reviewedAt: "2026-12-01T02:40:00.000Z",
      cancelledBy: null,
      cancellerName: null,
      cancelledAt: null,
      payoutCompletedAt: null,
      gatewayRefundId: null,
      payoutReference: null,
      shiftId: null,
      parentRefundId: null,
      evidenceCount: 0,
      replacementStatus: null,
      replacementOrderNumber: null,
      createdAt: "2026-12-01T02:35:00.000Z",
    },
    {
      id: "rfd-6",
      refundNumber: "RFD-20261201-006",
      orderId: "ord-6",
      orderNumber: "ORD-00106",
      queueNumber: "A022",
      orderPaymentStatus: "paid",
      tableName: null,
      orderType: "takeaway",
      resolutionType: "replacement",
      reasonCategory: "wrong_order",
      approvalStatus: "cancelled",
      payoutStatus: "not_required",
      payoutMethod: null,
      refundMethod: "none",
      amount: 0,
      reason: "Salah input pengajuan dari kasir",
      chronology: null,
      rejectionReason: null,
      cancellationReason: "Menu sudah ditukar langsung sebelum pengajuan dibuat.",
      approvalNotes: null,
      midtransConfirmationNotes: [],
      requestedBy: kasir2,
      requesterName: "Kasir Dua",
      requesterUsername: "kasir2",
      reviewedBy: null,
      reviewerName: null,
      reviewedAt: null,
      cancelledBy: kasir2,
      cancellerName: "Kasir Dua",
      cancelledAt: "2026-12-01T02:50:00.000Z",
      payoutCompletedAt: null,
      gatewayRefundId: null,
      payoutReference: null,
      shiftId: null,
      parentRefundId: null,
      evidenceCount: 0,
      replacementStatus: "cancelled",
      replacementOrderNumber: null,
      createdAt: "2026-12-01T02:45:00.000Z",
    },
  ];
}

console.log("\n=== CASHIER REFUND HISTORY & APPROVAL VISIBILITY TESTS ===");

runTest(1, "Summary 5 metrik kasir akurat dan tidak conflate approved vs selesai cair", () => {
  const sample = makeSampleRefunds();
  const summary = refundHistory.computeRefundQueueSummary(sample);

  assert.equal(summary.totalCount, 6);
  assert.equal(summary.pendingApprovalCount, 1);
  assert.equal(summary.approvedCount, 3);
  assert.equal(summary.rejectedCount, 1);
  assert.equal(summary.cancelledCount, 1);
  assert.equal(
    summary.completedCount,
    2,
    "Hanya approved + payoutStatus completed yang dihitung Refund Selesai",
  );
  assert.equal(summary.cashHandoverPendingCount, 1);
  assert.equal(summary.midtransPendingCount, 0);
  assert.equal(summary.completedFinancialTotal, 145000);
});

runTest(2, "Detail timeline statusHistory mengurutkan kejadian pengajuan, bukti, notifikasi, keputusan, dan pencairan", () => {
  const rejected = makeSampleRefunds()[4];
  const timeline = refundHistory.buildRefundStatusHistory({
    refund: {
      ...rejected,
      allocations: [],
      corrections: [],
      evidence: [
        {
          id: "ev-1",
          fileName: "foto-piring.jpg",
          evidenceKind: "photo",
          createdAt: "2026-12-01T02:36:00.000Z",
        },
      ],
    },
    notifications: [
      {
        id: "notif-1",
        type: "refund_evidence_requested",
        title: "Admin Meminta Bukti Tambahan Refund",
        message: "Mohon lampirkan struk dan foto kondisi menu.",
        createdAt: "2026-12-01T02:37:00.000Z",
      },
    ],
  });

  assert.equal(timeline.length, 4);
  assert.equal(timeline[0].title, "Pengajuan Dibuat");
  assert.equal(timeline[1].title, "Bukti Komplain Dilampirkan");
  assert.equal(timeline[2].title, "Admin Meminta Bukti Tambahan Refund");
  assert.equal(timeline[3].title, "Ditolak Admin");
  assert.equal(timeline[3].tone, "danger");
  assert.match(timeline[3].description, /Menu sudah dikonsumsi habis/);
});

runTest(3, "Pengajuan disetujui tetapi belum serah terima tunai dibedakan jelas dari payout completed", () => {
  const sample = makeSampleRefunds();
  const pendingHandover = sample[3];
  const timeline = refundHistory.buildRefundStatusHistory({
    refund: {
      ...pendingHandover,
      handoverNotes: null,
      payoutCompletedByName: null,
      allocations: [
        {
          id: "al-1",
          paymentId: "pay-1",
          paymentMethod: "midtrans",
          paymentSource: "qris_midtrans",
          payoutMethod: "cash",
          amount: 75000,
          payoutStatus: "pending",
          gatewayRefundId: null,
          payoutReference: null,
          payoutCompletedAt: null,
        },
      ],
      corrections: [],
      evidence: [],
    },
  });

  assert.equal(pendingHandover.approvalStatus, "approved");
  assert.equal(
    refundHistory.matchesRefundStatusFilter(pendingHandover, "approved"),
    true,
  );
  assert.equal(
    refundHistory.matchesRefundStatusFilter(pendingHandover, "refunded"),
    false,
    "Refund approved yang uang tunainya belum diserahkan TIDAK boleh dianggap Dikembalikan selesai",
  );
  assert.ok(
    timeline.some((e) => e.title === "Menunggu Penyerahan Tunai"),
    "Timeline harus menampilkan tahap Menunggu Penyerahan Tunai",
  );
});

runTest(4, "Pengajuan ditolak menyimpan alasan penolakan & label resmi tanpa nilai rancu", () => {
  const rejected = makeSampleRefunds()[4];
  assert.equal(
    refundTypes.APPROVAL_STATUS_LABELS[rejected.approvalStatus],
    "Ditolak Admin",
  );
  assert.equal(
    rejected.rejectionReason,
    "Menu sudah dikonsumsi habis dan tidak ada cacat mutu.",
  );
  assert.equal(rejected.reviewerName, "Admin Utama");
  assert.ok(rejected.reviewedAt);
});

runTest(5, "Seluruh 7 filter status sesuai struktur database nyata R1-R5", () => {
  const sample = makeSampleRefunds();
  const filterBy = (f) =>
    sample.filter((item) => refundHistory.matchesRefundStatusFilter(item, f));

  assert.deepEqual(
    filterBy("all").map((r) => r.id),
    ["rfd-1", "rfd-2", "rfd-3", "rfd-4", "rfd-5", "rfd-6"],
  );
  assert.deepEqual(
    filterBy("pending_approval").map((r) => r.id),
    ["rfd-1"],
  );
  assert.deepEqual(
    filterBy("approved").map((r) => r.id),
    ["rfd-2", "rfd-3", "rfd-4"],
  );
  assert.deepEqual(
    filterBy("rejected").map((r) => r.id),
    ["rfd-5"],
  );
  assert.deepEqual(
    filterBy("partially_refunded").map((r) => r.id),
    ["rfd-2"],
  );
  assert.deepEqual(
    filterBy("refunded").map((r) => r.id),
    ["rfd-3"],
  );
  assert.deepEqual(
    filterBy("cancelled").map((r) => r.id),
    ["rfd-6"],
  );
});

runTest(6, "Pencarian mendukung nomor refund, nomor order, dan nomor antrean", () => {
  const sample = makeSampleRefunds();

  assert.equal(
    sample.filter((i) =>
      refundHistory.matchesRefundSearch(i, "RFD-20261201-005"),
    )[0]?.id,
    "rfd-5",
  );
  assert.equal(
    sample.filter((i) => refundHistory.matchesRefundSearch(i, "ORD-00103"))[0]
      ?.id,
    "rfd-3",
  );
  assert.equal(
    sample.filter((i) => refundHistory.matchesRefundSearch(i, "B007"))[0]?.id,
    "rfd-3",
  );
  assert.equal(
    sample.filter((i) => refundHistory.matchesRefundSearch(i, "#a014"))[0]?.id,
    "rfd-1",
  );
});

runTest(7, "Kasir tidak dapat menyetujui, menolak, atau melakukan aksi admin refund (UI & Server Actions)", () => {
  const actionsSrc = readUtf8("src/lib/refunds/actions.ts");
  const panelSrc = readUtf8("src/components/refunds/refund-management-panel.tsx");

  // Server-side guard
  assert.match(actionsSrc, /export async function approveOrderRefundAction[\s\S]{0,250}getAdminActor\(\)/);
  assert.match(actionsSrc, /export async function rejectOrderRefundAction[\s\S]{0,250}getAdminActor\(\)/);
  assert.match(actionsSrc, /export async function requestRefundEvidenceAction[\s\S]{0,250}getAdminActor\(\)/);
  assert.match(actionsSrc, /export async function completeRefundManualFallbackAction[\s\S]{0,250}getAdminActor\(\)/);
  assert.match(actionsSrc, /export async function recordRefundCorrectionAction[\s\S]{0,250}getAdminActor\(\)/);

  // UI-side gate: keputusan admin tetap admin-only, sedangkan handover tunai terbuka bagi admin & kasir aktif setelah approved
  assert.match(panelSrc, /\{isAdmin && detail\.approvalStatus === "pending_approval"/);
  assert.match(panelSrc, /\{canConfirmCashHandover \?/);
  assert.match(panelSrc, /\{isAdmin &&\s*detail\.approvalStatus === "approved"/);
});

runTest(8, "Kasir hanya boleh membatalkan pengajuan pending_approval miliknya sendiri", () => {
  const r5Sql = readUtf8(
    "supabase/migrations/20261126000500_refund_r5_atomic_refund_engine.sql",
  );
  const panelSrc = readUtf8("src/components/refunds/refund-management-panel.tsx");

  assert.match(
    r5Sql,
    /if v_refund\.approval_status = 'pending_approval' then[\s\S]{0,160}v_refund\.requested_by <> v_user_id/,
  );
  assert.match(
    r5Sql,
    /Hanya Admin yang dapat membatalkan refund yang sudah disetujui\./,
  );
  assert.match(
    panelSrc,
    /const isOwnerKasir =\s*!isAdmin &&\s*currentUserId !== undefined &&\s*detail\.requestedBy === currentUserId;/,
  );
  assert.match(
    panelSrc,
    /const canKasirCancelOwn =\s*isOwnerKasir && detail\.approvalStatus === "pending_approval";/,
  );
});

runTest(9, "Role kitchen tetap terisolasi dari tabel finansial refund & server actions", () => {
  const r1Sql = readUtf8(
    "supabase/migrations/20261126000100_refund_r1_foundation.sql",
  );
  const r3Sql = readUtf8(
    "supabase/migrations/20261126000300_refund_r3_evidence_notifications.sql",
  );
  const refundsCoreSql = readUtf8(
    "supabase/migrations/20261115000100_refunds_receipts.sql",
  );
  const posOrdersPage = readUtf8("src/app/(app)/pos/orders/page.tsx");

  assert.match(refundsCoreSql, /refunds_select_staff[\s\S]{0,250}role in \('admin', 'kasir'\)/);
  assert.match(r1Sql, /refund_items_select_staff[\s\S]{0,250}role in \('admin', 'kasir'\)/);
  assert.match(r1Sql, /refund_corrections_select_staff[\s\S]{0,250}role in \('admin', 'kasir'\)/);
  assert.match(r1Sql, /refund_payout_allocations_select_staff[\s\S]{0,250}role in \('admin', 'kasir'\)/);
  assert.match(r3Sql, /refund_evidence_select_staff[\s\S]{0,250}role in \('admin', 'kasir'\)/);
  assert.match(posOrdersPage, /requireRole\(\["admin", "kasir"\]\)/);
});

runTest(10, "Integrasi tab Kasir, status loading/error/empty, dan Anti-Slop zero em dash", () => {
  const boardSrc = readUtf8("src/components/pos/cashier-orders-board.tsx");
  const panelSrc = readUtf8("src/components/refunds/refund-management-panel.tsx");
  const historySrc = readUtf8("src/lib/refunds/history.ts");
  const typesSrc = readUtf8("src/lib/refunds/types.ts");
  const actionsSrc = readUtf8("src/lib/refunds/actions.ts");

  assert.match(boardSrc, /Pengajuan &amp; Riwayat Refund/);
  assert.match(boardSrc, /<RefundManagementPanel[\s\S]{0,220}currentUserId=\{currentUserId\}/);

  assert.match(panelSrc, /listError \?/);
  assert.match(panelSrc, /isLoading \?/);
  assert.match(panelSrc, /items\.length === 0/);
  assert.match(panelSrc, /queueNumber/);
  assert.match(panelSrc, /Riwayat Perubahan Status/);
  assert.match(panelSrc, /Alasan Penolakan Admin/);
  assert.match(panelSrc, /Menunggu Penyerahan Tunai/);

  assert.match(actionsSrc, /orders!inner\([^)]*queue_number[^)]*payment_status/);
  assert.match(actionsSrc, /\.from\("notifications"\)/);

  // Anti-Slop R-02: nol em dash pada kode baru/dimodifikasi
  const requestModalSrc = readUtf8("src/components/pos/refund-request-modal.tsx");
  assert.equal(/\u2014/.test(panelSrc), false, "Dilarang memakai em dash pada refund-management-panel.tsx");
  assert.equal(/\u2014/.test(requestModalSrc), false, "Dilarang memakai em dash pada refund-request-modal.tsx");
  assert.equal(/\u2014/.test(historySrc), false, "Dilarang memakai em dash pada history.ts");
  assert.equal(/\u2014/.test(typesSrc), false, "Dilarang memakai em dash pada types.ts");
});

runTest(11, "Kebijakan Refund Tunai 2-Tahap: skema penyerahan tunai, metadata, dan timeline selesai", () => {
  const validWithNotes = refundValidation.confirmCashRefundHandoverSchema.safeParse({
    refundId: "11111111-1111-4111-8111-111111111111",
    shiftId: "22222222-2222-4222-8222-222222222222",
    useOutOfShift: false,
    handoverNotes: "Uang tunai diserahkan langsung kepada pelanggan",
    idempotencyKey: "handover-test-001",
  });
  assert.equal(validWithNotes.success, true);

  const validOutOfShift = refundValidation.confirmCashRefundHandoverSchema.safeParse({
    refundId: "11111111-1111-4111-8111-111111111111",
    shiftId: null,
    useOutOfShift: true,
    handoverNotes: null,
  });
  assert.equal(validOutOfShift.success, true);

  const handoverMeta = {
    approval_notes: "Disetujui untuk tunai",
    handover_notes: "Serah terima Rp 75.000 di kasir utama",
    cash_handed_over_by_name: "Kasir Dua",
  };
  assert.equal(
    refundHistory.extractHandoverNotesFromMetadata(handoverMeta),
    "Serah terima Rp 75.000 di kasir utama",
  );
  assert.equal(
    refundHistory.extractCashHandedOverByNameFromMetadata(handoverMeta),
    "Kasir Dua",
  );

  const completedCash = {
    ...makeSampleRefunds()[2],
    refundMethod: "cash",
    payoutMethod: "cash",
    payoutStatus: "completed",
    handoverNotes: "Diserahkan ke pelanggan",
    payoutCompletedBy: "22222222-2222-4222-8222-222222222222",
    payoutCompletedByName: "Kasir Dua",
    allocations: [],
    corrections: [],
    evidence: [],
  };
  const timeline = refundHistory.buildRefundStatusHistory({ refund: completedCash });
  const doneEntry = timeline.find((t) => t.id === "payout-completed");
  assert.ok(doneEntry, "Timeline harus mencatat penyerahan uang tunai selesai");
  assert.equal(doneEntry.title, "Uang Tunai Refund Diserahkan");
  assert.equal(doneEntry.actorName, "Kasir Dua");
  assert.match(doneEntry.description, /Diserahkan ke pelanggan/);
  assert.equal(
    refundHistory.matchesRefundSearch(completedCash, "Kasir Dua"),
    true,
    "Pencarian menemukan petugas penyerah uang tunai",
  );
});

runTest(12, "UI & Backend menghapus refund gateway Midtrans, Fallback Manual, dan mendukung Penyerahan Tunai", () => {
  const panelSrc = readUtf8("src/components/refunds/refund-management-panel.tsx");
  const requestModalSrc = readUtf8("src/components/pos/refund-request-modal.tsx");
  const actionsSrc = readUtf8("src/lib/refunds/actions.ts");
  const paymentsActionsSrc = readUtf8("src/lib/payments/actions.ts");

  // UI bersih dari istilah Gateway Midtrans / Fallback Transfer Manual
  assert.doesNotMatch(panelSrc, /Gateway Refund ID/);
  assert.doesNotMatch(panelSrc, /Konfirmasi Midtrans/);
  assert.doesNotMatch(panelSrc, /Pending Gateway Midtrans/);
  assert.doesNotMatch(panelSrc, /Fallback Transfer Manual/);
  assert.doesNotMatch(panelSrc, /confirmMidtransRefundAction/);
  assert.doesNotMatch(requestModalSrc, /Midtrans Gateway/);
  assert.doesNotMatch(requestModalSrc, /Transfer Bank Manual/);

  // UI baru menampilkan alur penyerahan tunai
  assert.match(panelSrc, /Konfirmasi Penyerahan Tunai/);
  assert.match(panelSrc, /Konfirmasi Uang Sudah Diserahkan/);
  assert.match(panelSrc, /Di luar shift kasir/);
  assert.match(requestModalSrc, /Metode Pengembalian Dana: Tunai \(Cash\)/);

  // Server action penyerahan tunai dan penonaktifan gateway refund
  const handoverIdx = actionsSrc.indexOf("export async function confirmCashRefundHandoverAction");
  assert.ok(handoverIdx > 0, "confirmCashRefundHandoverAction harus tersedia");
  const handoverBody = actionsSrc.slice(handoverIdx);
  assert.match(handoverBody, /getCashierActor\(\)/);
  assert.match(handoverBody, /!isAdmin && input\.useOutOfShift/);
  assert.match(handoverBody, /confirm_cash_refund_handover_atomic/);

  const confirmGwIdx = paymentsActionsSrc.indexOf(
    "export async function confirmMidtransRefundAction",
  );
  assert.ok(confirmGwIdx > 0);
  const confirmGwBody = paymentsActionsSrc.slice(confirmGwIdx, confirmGwIdx + 700);
  assert.doesNotMatch(confirmGwBody, /confirm_midtrans_refund_atomic/);
  assert.match(confirmGwBody, /dinonaktifkan/i);
});

runTest(13, "Status tampilan langsung daftar kasir, modal detail konsisten, & sinkronisasi Realtime aktif", () => {
  const sample = makeSampleRefunds();

  assert.equal(refundHistory.resolveRefundDisplayStatus(sample[0]).label, "Sedang Diproses");
  assert.equal(refundHistory.resolveRefundDisplayStatus(sample[4]).label, "Ditolak");
  assert.equal(
    refundHistory.resolveRefundDisplayStatus(sample[3]).label,
    "Menunggu Penyerahan Tunai",
  );
  assert.equal(
    refundHistory.resolveRefundDisplayStatus(sample[1]).label,
    "Pengembalian Sebagian Selesai",
  );
  assert.equal(refundHistory.resolveRefundDisplayStatus(sample[2]).label, "Refund Selesai");
  assert.equal(refundHistory.resolveRefundDisplayStatus(sample[5]).label, "Dibatalkan");

  const panelSrc = readUtf8("src/components/refunds/refund-management-panel.tsx");
  const boardSrc = readUtf8("src/components/pos/cashier-orders-board.tsx");
  const requestModalSrc = readUtf8("src/components/pos/refund-request-modal.tsx");
  const actionsOrdersSrc = readUtf8("src/lib/orders/cashier-orders-actions.ts");

  // Konsistensi badge di daftar & header modal detail
  assert.match(panelSrc, /resolveRefundDisplayStatus\(item\)/);
  assert.match(panelSrc, /resolveRefundDisplayStatus\(detail\)/);

  // Realtime subscription aktif & dibersihkan untuk mencegah duplikasi
  assert.match(panelSrc, /postgres_changes[\s\S]{0,120}table:\s*"refunds"/);
  assert.match(panelSrc, /removeChannel/);
  assert.match(boardSrc, /table:\s*"refunds"/);

  // Pengajuan baru kasir langsung memperbarui & menampilkan daftar refund tanpa membuka detail
  assert.match(boardSrc, /setBoardView\("refunds"\)/);
  assert.match(boardSrc, /setFocusRefundId\(null\)/);
  assert.match(boardSrc, /setRefundRefreshSignal/);
  assert.match(requestModalSrc, /onSuccess\?\.\(/);
  assert.match(actionsOrdersSrc, /latestRefundByOrderId/);
});

console.log("\n===============================================================================");
console.log(` HASIL TEST REFUND KASIR: ${passed} / ${passed + failed} TEST CASES PASS`);
console.log("===============================================================================\n");

if (failed > 0) {
  process.exit(1);
}
