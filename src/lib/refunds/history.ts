import type { NotificationType } from "@/types/database";
import {
  PAYOUT_STATUS_LABELS,
  REFUND_RESOLUTION_LABELS,
  REPLACEMENT_STATUS_LABELS,
  type MidtransConfirmationNoteEntry,
  type RefundDetailData,
  type RefundDisplayStatusInfo,
  type RefundHistoryStatusFilter,
  type RefundListItem,
  type RefundQueueSummary,
  type RefundStatusHistoryEntry,
} from "./types";

const CURRENCY_FORMATTER = new Intl.NumberFormat("id-ID");

function formatRupiahInline(amount: number): string {
  const safe = Number.isFinite(amount) ? Math.round(amount) : 0;
  return `Rp ${CURRENCY_FORMATTER.format(safe)}`;
}

export function extractApprovalNotesFromMetadata(
  metadata: unknown,
): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }
  const raw = (metadata as Record<string, unknown>).approval_notes;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function extractMidtransConfirmationNotesFromMetadata(
  metadata: unknown,
): MidtransConfirmationNoteEntry[] {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return [];
  }
  const meta = metadata as Record<string, unknown>;
  const rawList = meta.midtrans_confirmation_notes;
  const parsed: MidtransConfirmationNoteEntry[] = [];

  if (Array.isArray(rawList)) {
    for (let idx = 0; idx < rawList.length; idx += 1) {
      const item = rawList[idx];
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const note = typeof rec.note === "string" ? rec.note.trim() : "";
      const recordedAt =
        typeof rec.recordedAt === "string" ? rec.recordedAt.trim() : "";
      if (!note || !recordedAt) continue;
      parsed.push({
        id:
          typeof rec.id === "string" && rec.id.trim().length > 0
            ? rec.id.trim()
            : `note-${idx}`,
        note,
        actorId: typeof rec.actorId === "string" ? rec.actorId : null,
        actorName:
          typeof rec.actorName === "string" && rec.actorName.trim().length > 0
            ? rec.actorName.trim()
            : null,
        recordedAt,
      });
    }
  } else if (
    typeof meta.midtrans_confirmation_note === "string" &&
    meta.midtrans_confirmation_note.trim().length > 0
  ) {
    parsed.push({
      id: "legacy-note",
      note: meta.midtrans_confirmation_note.trim(),
      actorId: null,
      actorName:
        typeof meta.midtrans_confirmation_note_by === "string"
          ? meta.midtrans_confirmation_note_by
          : null,
      recordedAt:
        typeof meta.midtrans_confirmation_note_at === "string"
          ? meta.midtrans_confirmation_note_at
          : new Date(0).toISOString(),
    });
  }

  return parsed.sort((a, b) => {
    const ta = new Date(a.recordedAt).getTime();
    const tb = new Date(b.recordedAt).getTime();
    if (Number.isNaN(ta) || Number.isNaN(tb)) return 0;
    return ta - tb;
  });
}

export function extractHandoverNotesFromMetadata(
  metadata: unknown,
): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }
  const raw = (metadata as Record<string, unknown>).handover_notes;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function extractCashHandedOverByNameFromMetadata(
  metadata: unknown,
): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }
  const raw = (metadata as Record<string, unknown>).cash_handed_over_by_name;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Pemetaan filter status kasir & admin langsung ke kolom nyata R1-R5
 * (`approval_status`, `payout_status`, `resolution_type`, `orders.payment_status`).
 */
export function matchesRefundStatusFilter(
  item: Pick<
    RefundListItem,
    "approvalStatus" | "payoutStatus" | "resolutionType" | "orderPaymentStatus"
  >,
  filter: RefundHistoryStatusFilter | string | undefined,
): boolean {
  switch (filter) {
    case undefined:
    case "":
    case "all":
      return true;
    case "pending_approval":
      return item.approvalStatus === "pending_approval";
    case "approved":
      return item.approvalStatus === "approved";
    case "rejected":
      return item.approvalStatus === "rejected";
    case "partially_refunded":
      return (
        item.approvalStatus === "approved" &&
        item.resolutionType !== "replacement" &&
        (item.orderPaymentStatus === "partially_refunded" ||
          (item.payoutStatus === "completed" &&
            item.resolutionType === "partial_refund"))
      );
    case "refunded":
      return (
        item.approvalStatus === "approved" &&
        item.payoutStatus === "completed" &&
        (item.orderPaymentStatus === "refunded" ||
          item.resolutionType === "full_refund")
      );
    case "cancelled":
      return item.approvalStatus === "cancelled";
    default:
      return true;
  }
}

/**
 * Pencarian daftar refund pada nomor pengajuan, nomor order, nomor antrean, nama pengaju, dan alasan.
 */
export function matchesRefundSearch(
  item: Pick<
    RefundListItem,
    | "refundNumber"
    | "orderNumber"
    | "queueNumber"
    | "requesterName"
    | "requesterUsername"
    | "reason"
    | "rejectionReason"
    | "handoverNotes"
    | "payoutCompletedByName"
    | "midtransConfirmationNotes"
  >,
  rawSearch: string | undefined,
): boolean {
  const q = (rawSearch ?? "").trim().toLowerCase();
  if (!q) return true;
  const normalizedQueue = (item.queueNumber ?? "").toLowerCase();
  const normalizedQueuePlain = normalizedQueue.replace(/^#/, "");
  const queryPlain = q.replace(/^#/, "");

  return (
    item.refundNumber.toLowerCase().includes(q) ||
    item.orderNumber.toLowerCase().includes(q) ||
    normalizedQueue.includes(q) ||
    (normalizedQueuePlain.length > 0 &&
      normalizedQueuePlain.includes(queryPlain)) ||
    item.requesterName.toLowerCase().includes(q) ||
    item.requesterUsername.toLowerCase().includes(q) ||
    item.reason.toLowerCase().includes(q) ||
    (item.rejectionReason ?? "").toLowerCase().includes(q) ||
    (item.handoverNotes ?? "").toLowerCase().includes(q) ||
    (item.payoutCompletedByName ?? "").toLowerCase().includes(q) ||
    item.midtransConfirmationNotes.some((n) =>
      n.note.toLowerCase().includes(q),
    )
  );
}

export function computeRefundQueueSummary(
  items: readonly RefundListItem[],
): RefundQueueSummary {
  let pendingApprovalCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;
  let cancelledCount = 0;
  let completedCount = 0;
  let cashHandoverPendingCount = 0;
  let replacementActiveCount = 0;
  let completedFinancialTotal = 0;

  for (const item of items) {
    if (item.approvalStatus === "pending_approval") {
      pendingApprovalCount += 1;
    } else if (item.approvalStatus === "approved") {
      approvedCount += 1;
      if (item.resolutionType !== "replacement") {
        if (item.payoutStatus === "completed") {
          completedCount += 1;
          completedFinancialTotal += item.amount;
        } else {
          cashHandoverPendingCount += 1;
        }
      }
    } else if (item.approvalStatus === "rejected") {
      rejectedCount += 1;
    } else if (item.approvalStatus === "cancelled") {
      cancelledCount += 1;
    }

    if (
      item.resolutionType === "replacement" &&
      item.replacementStatus !== null &&
      ["pending_approval", "in_kitchen", "ready"].includes(
        item.replacementStatus,
      )
    ) {
      replacementActiveCount += 1;
    }
  }

  return {
    totalCount: items.length,
    pendingApprovalCount,
    approvedCount,
    rejectedCount,
    cancelledCount,
    completedCount,
    cashHandoverPendingCount,
    midtransPendingCount: 0,
    replacementActiveCount,
    completedFinancialTotal,
  };
}

export function buildRefundStatusHistory(params: {
  refund: Pick<
    RefundDetailData,
    | "refundNumber"
    | "resolutionType"
    | "approvalStatus"
    | "payoutStatus"
    | "payoutMethod"
    | "amount"
    | "reason"
    | "rejectionReason"
    | "cancellationReason"
    | "approvalNotes"
    | "handoverNotes"
    | "midtransConfirmationNotes"
    | "requesterName"
    | "reviewerName"
    | "payoutCompletedByName"
    | "cancellerName"
    | "createdAt"
    | "reviewedAt"
    | "cancelledAt"
    | "payoutCompletedAt"
    | "gatewayRefundId"
    | "payoutReference"
    | "replacementStatus"
    | "replacementOrderNumber"
    | "allocations"
    | "corrections"
    | "evidence"
  >;
  notifications?: ReadonlyArray<{
    id: string;
    type: NotificationType | string;
    title: string;
    message: string;
    createdAt: string;
  }>;
}): RefundStatusHistoryEntry[] {
  const { refund, notifications = [] } = params;
  const entries: RefundStatusHistoryEntry[] = [];

  entries.push({
    id: "created",
    occurredAt: refund.createdAt,
    title: "Pengajuan Dibuat",
    description: `${REFUND_RESOLUTION_LABELS[refund.resolutionType]} sebesar ${
      refund.resolutionType === "replacement"
        ? "Rp 0 (Replacement)"
        : formatRupiahInline(refund.amount)
    } dikirim untuk persetujuan Admin. Alasan: ${refund.reason}`,
    actorName: refund.requesterName,
    tone: "pending",
  });

  for (const ev of refund.evidence) {
    entries.push({
      id: `evidence-${ev.id}`,
      occurredAt: ev.createdAt,
      title: "Bukti Komplain Dilampirkan",
      description: `${ev.evidenceKind === "video" ? "Video" : "Foto"}: ${ev.fileName}`,
      actorName: null,
      tone: "info",
    });
  }

  // Sertakan notifikasi refund milik pengguna aktif yang membawa detail siklus (mis. permintaan bukti tambahan / gagal Midtrans)
  for (const notif of notifications) {
    if (
      notif.type === "refund_evidence_requested" ||
      notif.type === "refund_payout_processing" ||
      notif.type === "refund_payout_failed"
    ) {
      entries.push({
        id: `notif-${notif.id}`,
        occurredAt: notif.createdAt,
        title: notif.title,
        description: notif.message,
        actorName:
          notif.type === "refund_evidence_requested"
            ? refund.reviewerName ?? "Admin"
            : null,
        tone:
          notif.type === "refund_payout_failed"
            ? "danger"
            : notif.type === "refund_evidence_requested"
              ? "warning"
              : "info",
      });
    }
  }

  if (refund.approvalStatus === "rejected" && refund.reviewedAt) {
    entries.push({
      id: "rejected",
      occurredAt: refund.reviewedAt,
      title: "Ditolak Admin",
      description: refund.rejectionReason
        ? `Alasan penolakan: ${refund.rejectionReason}`
        : "Pengajuan ditolak oleh Admin.",
      actorName: refund.reviewerName ?? "Admin",
      tone: "danger",
    });
  } else if (refund.approvalStatus === "approved" && refund.reviewedAt) {
    const notesText = refund.approvalNotes
      ? ` Catatan: ${refund.approvalNotes}.`
      : "";
    entries.push({
      id: "approved",
      occurredAt: refund.reviewedAt,
      title: "Disetujui Admin",
      description:
        refund.resolutionType === "replacement"
          ? `Disetujui untuk penggantian menu di dapur.${notesText}`
          : refund.payoutStatus === "completed"
            ? `Pengajuan refund tunai disetujui Admin.${notesText}`
            : `Pengajuan disetujui Admin dan menunggu penyerahan uang tunai.${notesText}`,
      actorName: refund.reviewerName ?? "Admin",
      tone: "success",
    });

    if (
      refund.resolutionType !== "replacement" &&
      refund.payoutStatus !== "completed"
    ) {
      entries.push({
        id: "awaiting-cash-handover",
        occurredAt: refund.reviewedAt,
        title: "Menunggu Penyerahan Tunai",
        description: `Uang tunai sebesar ${formatRupiahInline(refund.amount)} menunggu diserahkan kepada pelanggan oleh Admin atau Kasir aktif.`,
        actorName: null,
        tone: "pending",
      });
    }
  }

  if (
    refund.resolutionType === "replacement" &&
    refund.approvalStatus === "approved" &&
    refund.replacementStatus
  ) {
    entries.push({
      id: "replacement-progress",
      occurredAt: refund.payoutCompletedAt ?? refund.reviewedAt ?? refund.createdAt,
      title: `Status Replacement: ${REPLACEMENT_STATUS_LABELS[refund.replacementStatus]}`,
      description: refund.replacementOrderNumber
        ? `Tiket replacement ${refund.replacementOrderNumber} diteruskan ke KDS.`
        : "Tiket replacement sedang ditindaklanjuti dapur.",
      actorName: "Dapur (KDS)",
      tone: refund.replacementStatus === "completed" ? "success" : "info",
    });
  }

  // Riwayat penyerahan uang tunai (atau arsip penyelesaian historis)
  if (
    refund.resolutionType !== "replacement" &&
    refund.payoutStatus === "completed" &&
    refund.payoutCompletedAt
  ) {
    const handoverDetail = refund.handoverNotes
      ? `Catatan: ${refund.handoverNotes}`
      : refund.payoutReference
        ? `Ref: ${refund.payoutReference}`
        : refund.gatewayRefundId
          ? `Arsip Ref: ${refund.gatewayRefundId}`
          : "Pengembalian dana tunai selesai dicatat";
    entries.push({
      id: "payout-completed",
      occurredAt: refund.payoutCompletedAt,
      title: "Uang Tunai Refund Diserahkan",
      description: `${formatRupiahInline(refund.amount)} telah diserahkan secara tunai (${handoverDetail}).`,
      actorName:
        refund.payoutCompletedByName ?? refund.reviewerName ?? "Petugas",
      tone: "success",
    });
  } else if (
    refund.resolutionType !== "replacement" &&
    refund.payoutStatus === "completed" &&
    refund.allocations.some((a) => Boolean(a.payoutCompletedAt))
  ) {
    for (const alloc of refund.allocations) {
      if (!alloc.payoutCompletedAt) continue;
      const refText = alloc.payoutReference
        ? `Ref: ${alloc.payoutReference}`
        : alloc.gatewayRefundId
          ? `Arsip Ref: ${alloc.gatewayRefundId}`
          : "Tercatat pada pembukuan";
      entries.push({
        id: `alloc-done-${alloc.id}`,
        occurredAt: alloc.payoutCompletedAt,
        title: "Uang Tunai Refund Diserahkan",
        description: `${formatRupiahInline(alloc.amount)} telah diserahkan (${refText}).`,
        actorName:
          refund.payoutCompletedByName ?? refund.reviewerName ?? "Petugas",
        tone: "success",
      });
    }
  }

  if (refund.approvalStatus === "cancelled" && refund.cancelledAt) {
    entries.push({
      id: "cancelled",
      occurredAt: refund.cancelledAt,
      title: "Pengajuan Dibatalkan",
      description: refund.cancellationReason
        ? `Alasan pembatalan: ${refund.cancellationReason}`
        : "Pengajuan dibatalkan.",
      actorName: refund.cancellerName ?? null,
      tone: "neutral",
    });
  }

  for (const corr of refund.corrections) {
    entries.push({
      id: `correction-${corr.id}`,
      occurredAt: corr.createdAt,
      title: `Koreksi Pembukuan (${corr.correctionType})`,
      description: `Seharusnya ${formatRupiahInline(corr.expectedAmount)}, aktual ${formatRupiahInline(corr.actualAmount)}. Alasan: ${corr.reason}`,
      actorName: "Admin",
      tone: "warning",
    });
  }

  return entries.sort((a, b) => {
    const ta = new Date(a.occurredAt).getTime();
    const tb = new Date(b.occurredAt).getTime();
    if (Number.isNaN(ta) || Number.isNaN(tb)) return 0;
    return ta - tb;
  });
}

/**
 * Memetakan status pengajuan, keputusan admin, pencairan dana, dan status bayar order
 * menjadi label status operasional yang konsisten di daftar kasir/admin dan modal detail.
 */
export function resolveRefundDisplayStatus(
  item: Pick<
    RefundListItem,
    | "approvalStatus"
    | "payoutStatus"
    | "resolutionType"
    | "orderPaymentStatus"
    | "replacementStatus"
  >,
): RefundDisplayStatusInfo {
  if (item.approvalStatus === "pending_approval") {
    return {
      code: "pending_approval",
      label: "Sedang Diproses",
      adminLabel: "Menunggu Persetujuan Admin",
      payoutLabel: null,
      tone: "pending",
    };
  }

  if (item.approvalStatus === "rejected") {
    return {
      code: "rejected",
      label: "Ditolak",
      adminLabel: "Ditolak Admin",
      payoutLabel: null,
      tone: "danger",
    };
  }

  if (item.approvalStatus === "cancelled") {
    return {
      code: "cancelled",
      label: "Dibatalkan",
      adminLabel: "Dibatalkan",
      payoutLabel: null,
      tone: "neutral",
    };
  }

  if (item.resolutionType === "replacement") {
    const isCompleted = item.replacementStatus === "completed";
    return {
      code: isCompleted ? "replacement_completed" : "replacement_active",
      label: item.replacementStatus
        ? REPLACEMENT_STATUS_LABELS[item.replacementStatus]
        : "Diproses Dapur",
      adminLabel: "Disetujui Admin",
      payoutLabel: "Penggantian Menu (KDS)",
      tone: isCompleted ? "success" : "info",
    };
  }

  if (item.payoutStatus !== "completed") {
    return {
      code: "awaiting_handover",
      label: "Menunggu Penyerahan Tunai",
      adminLabel: "Disetujui Admin",
      payoutLabel:
        PAYOUT_STATUS_LABELS[item.payoutStatus] ?? "Menunggu Penyerahan Tunai",
      tone: "warning",
    };
  }

  const isPartial =
    item.orderPaymentStatus === "partially_refunded" ||
    (item.orderPaymentStatus !== "refunded" &&
      item.resolutionType === "partial_refund");

  if (isPartial) {
    return {
      code: "partially_refunded",
      label: "Pengembalian Sebagian Selesai",
      adminLabel: "Disetujui Admin",
      payoutLabel: PAYOUT_STATUS_LABELS.completed,
      tone: "success",
    };
  }

  return {
    code: "refunded",
    label: "Refund Selesai",
    adminLabel: "Disetujui Admin",
    payoutLabel: PAYOUT_STATUS_LABELS.completed,
    tone: "success",
  };
}
