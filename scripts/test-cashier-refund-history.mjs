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
  assert.equal(summary.midtransPendingCount, 1);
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

runTest(3, "Pengajuan disetujui tetapi Midtrans belum selesai dibedakan jelas dari payout completed", () => {
  const sample = makeSampleRefunds();
  const mtProblem = sample[3];
  const timeline = refundHistory.buildRefundStatusHistory({
    refund: {
      ...mtProblem,
      allocations: [
        {
          id: "al-1",
          paymentId: "pay-1",
          paymentMethod: "midtrans",
          paymentSource: "qris_midtrans",
          payoutMethod: "midtrans",
          amount: 75000,
          payoutStatus: "reconciliation_required",
          gatewayRefundId: null,
          payoutReference: null,
          payoutCompletedAt: null,
        },
      ],
      corrections: [],
      evidence: [],
    },
  });

  assert.equal(mtProblem.approvalStatus, "approved");
  assert.equal(mtProblem.payoutStatus, "reconciliation_required");
  assert.equal(
    refundHistory.matchesRefundStatusFilter(mtProblem, "approved"),
    true,
  );
  assert.equal(
    refundHistory.matchesRefundStatusFilter(mtProblem, "refunded"),
    false,
    "Refund approved yang payout-nya reconciliation_required TIDAK boleh dianggap Dikembalikan selesai",
  );
  assert.ok(
    timeline.some((e) => e.description.includes("rekonsiliasi")),
    "Timeline harus menampilkan status alokasi pencairan belum selesai",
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

  // UI-side gate
  assert.match(panelSrc, /\{isAdmin && detail\.approvalStatus === "pending_approval"/);
  assert.match(panelSrc, /\{isAdmin && pendingMidtransAllocs\.length > 0/);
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
  assert.match(panelSrc, /Dana Belum Selesai/);

  assert.match(actionsSrc, /orders!inner\([^)]*queue_number[^)]*payment_status/);
  assert.match(actionsSrc, /\.from\("notifications"\)/);

  // Anti-Slop R-02: nol em dash pada kode baru/dimodifikasi
  assert.equal(/\u2014/.test(panelSrc), false, "Dilarang memakai em dash pada refund-management-panel.tsx");
  assert.equal(/\u2014/.test(historySrc), false, "Dilarang memakai em dash pada history.ts");
  assert.equal(/\u2014/.test(typesSrc), false, "Dilarang memakai em dash pada types.ts");
});

runTest(11, "Catatan Konfirmasi Refund Midtrans (Opsional): metadata, detail, dan riwayat status tanpa bukti cair palsu", () => {
  const validEmpty = refundValidation.recordMidtransRefundConfirmationNoteSchema.safeParse({
    refundId: "11111111-1111-4111-8111-111111111111",
    note: null,
  });
  assert.equal(validEmpty.success, true, "Catatan opsional boleh dikosongkan");

  const validFilled = refundValidation.recordMidtransRefundConfirmationNoteSchema.safeParse({
    refundId: "11111111-1111-4111-8111-111111111111",
    note: "Menunggu konfirmasi mutasi settlement Midtrans",
  });
  assert.equal(validFilled.success, true);

  const meta0 = { approval_notes: "Disetujui untuk dicek" };
  const entry = {
    id: "note-1",
    note: "Sudah koordinasi dengan tim keuangan untuk cek dashboard Midtrans",
    actorId: "99999999-9999-4999-8999-999999999999",
    actorName: "Admin Utama",
    recordedAt: "2026-12-01T06:00:00.000Z",
  };
  const nextMeta = refundHistory.appendMidtransConfirmationNoteToMetadata(meta0, entry);
  assert.equal(nextMeta.approval_notes, "Disetujui untuk dicek", "Metadata lama wajib terjaga");
  assert.equal(nextMeta.gateway_refund_id, undefined, "Tidak boleh membuat gateway_refund_id palsu");
  assert.equal(nextMeta.confirmed_at, undefined, "Tidak boleh menandai confirmed_at");

  const extracted = refundHistory.extractMidtransConfirmationNotesFromMetadata(nextMeta);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].note, entry.note);

  const sample = makeSampleRefunds()[3];
  const withNote = {
    ...sample,
    midtransConfirmationNotes: extracted,
    allocations: [],
    corrections: [],
    evidence: [],
  };
  const timeline = refundHistory.buildRefundStatusHistory({ refund: withNote });
  const noteTimelineEntry = timeline.find((t) => t.id === "midtrans-note-note-1");
  assert.ok(noteTimelineEntry, "Catatan konfirmasi Midtrans harus tampil pada riwayat status");
  assert.match(noteTimelineEntry.description, /belum menandai pencairan selesai/i);
  assert.equal(withNote.payoutStatus, "reconciliation_required");
  assert.equal(withNote.gatewayRefundId, null);
  assert.equal(
    refundHistory.matchesRefundStatusFilter(withNote, "refunded"),
    false,
    "Catatan Admin TIDAK boleh membuat refund masuk status Dikembalikan selesai",
  );
  assert.equal(
    refundHistory.matchesRefundSearch(withNote, "dashboard Midtrans"),
    true,
    "Pencarian juga menemukan catatan tindak lanjut Midtrans",
  );
});

runTest(12, "UI & Backend Konfirmasi Midtrans dipisahkan dari gateway_refund_id serta mempertahankan Fallback Transfer Manual", () => {
  const panelSrc = readUtf8("src/components/refunds/refund-management-panel.tsx");
  const actionsSrc = readUtf8("src/lib/refunds/actions.ts");
  const paymentsActionsSrc = readUtf8("src/lib/payments/actions.ts");

  // UI mengganti Gateway Refund ID menjadi Catatan Konfirmasi Refund (Opsional)
  assert.match(panelSrc, /Catatan Konfirmasi Refund \(Opsional\)/);
  assert.match(panelSrc, /Tambahkan catatan terkait proses refund\.\.\./);
  assert.doesNotMatch(panelSrc, /Gateway Refund ID \/ Reference Key dari Midtrans/);
  assert.doesNotMatch(panelSrc, /confirmMidtransRefundAction/);

  // UI masih menyediakan Konfirmasi Midtrans, Simpan Keputusan, dan Fallback Transfer Manual
  assert.match(panelSrc, /Konfirmasi Midtrans/);
  assert.match(panelSrc, /Simpan Keputusan/);
  assert.match(panelSrc, /Fallback Transfer Manual/);
  assert.match(panelSrc, /Catatan Konfirmasi Refund Midtrans/);

  // Backend note action hanya Admin, tidak memanggil confirm_midtrans_refund_atomic dan tidak menulis payout_status = 'completed'
  const noteFnStart = actionsSrc.indexOf("export async function recordMidtransRefundConfirmationNoteAction");
  assert.ok(noteFnStart > 0, "recordMidtransRefundConfirmationNoteAction harus tersedia");
  const noteFnBody = actionsSrc.slice(noteFnStart);
  assert.match(noteFnBody, /getAdminActor\(\)/);
  assert.doesNotMatch(noteFnBody, /confirm_midtrans_refund_atomic/);
  assert.doesNotMatch(noteFnBody, /gateway_refund_id\s*:/);
  assert.match(noteFnBody, /neq\("payout_status",\s*"completed"\)/);
  assert.match(noteFnBody, /marks_payout_completed:\s*false/);
  assert.match(noteFnBody, /gateway_refund_id_generated:\s*false/);

  // Fallback Transfer Manual & confirmMidtransRefundAction gateway tetap utuh
  const fallbackIdx = actionsSrc.indexOf(
    "export async function completeRefundManualFallbackAction",
  );
  assert.ok(fallbackIdx > 0);
  assert.match(
    actionsSrc.slice(fallbackIdx, fallbackIdx + 1200),
    /complete_refund_manual_fallback_atomic/,
  );
  const confirmGwIdx = paymentsActionsSrc.indexOf(
    "export async function confirmMidtransRefundAction",
  );
  assert.ok(confirmGwIdx > 0);
  assert.match(
    paymentsActionsSrc.slice(confirmGwIdx, confirmGwIdx + 1500),
    /confirm_midtrans_refund_atomic/,
  );
});

console.log("\n===============================================================================");
console.log(` HASIL TEST REFUND KASIR: ${passed} / ${passed + failed} TEST CASES PASS`);
console.log("===============================================================================\n");

if (failed > 0) {
  process.exit(1);
}
