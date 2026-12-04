"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  AlertTriangle,
  Ban,
  Banknote,
  CheckCircle2,
  ChefHat,
  Clock3,
  ExternalLink,
  Eye,
  FileImage,
  FileWarning,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Upload,
  Wifi,
  WifiOff,
  Wrench,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatRupiah } from "@/lib/menu/format";
import {
  approveOrderRefundAction,
  attachRefundEvidenceAction,
  cancelOrderRefundAction,
  confirmCashRefundHandoverAction,
  getRefundDetailAction,
  getRefundManagementListAction,
  recordRefundCorrectionAction,
  rejectOrderRefundAction,
  requestRefundEvidenceAction,
} from "@/lib/refunds/actions";
import { resolveRefundDisplayStatus } from "@/lib/refunds/history";
import {
  ALLOWED_EVIDENCE_MIME_TYPES,
  APPROVAL_STATUS_LABELS,
  INVENTORY_ACTION_LABELS,
  MAX_EVIDENCE_FILE_SIZE_BYTES,
  PAYOUT_STATUS_LABELS,
  REFUND_HISTORY_STATUS_FILTER_LABELS,
  REFUND_REASON_CATEGORY_LABELS,
  REFUND_RESOLUTION_LABELS,
  REPLACEMENT_STATUS_LABELS,
  type RefundDetailData,
  type RefundDisplayStatusTone,
  type RefundHistoryStatusFilter,
  type RefundListItem,
  type RefundQueueSummary,
  type RefundStatusHistoryTone,
} from "@/lib/refunds/types";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";

type RefundManagementPanelProps = {
  userRole: string;
  currentUserId?: string;
  initialFocusRefundId?: string | null;
  refreshSignal?: number;
  highlightedRefundId?: string | null;
  onSummaryChange?: (summary: RefundQueueSummary) => void;
  onMutated?: () => void;
};

type RealtimeConnectionState = "connecting" | "connected" | "polling";

const REALTIME_DEBOUNCE_MS = 250;
const FALLBACK_POLL_INTERVAL_MS = 8_000;
const SAFETY_SYNC_INTERVAL_MS = 30_000;

const WIB_FORMATTER = new Intl.DateTimeFormat("id-ID", {
  timeZone: "Asia/Jakarta",
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const STATUS_FILTER_OPTIONS: ReadonlyArray<{
  value: RefundHistoryStatusFilter;
  label: string;
}> = [
  { value: "all", label: REFUND_HISTORY_STATUS_FILTER_LABELS.all },
  {
    value: "pending_approval",
    label: REFUND_HISTORY_STATUS_FILTER_LABELS.pending_approval,
  },
  { value: "approved", label: REFUND_HISTORY_STATUS_FILTER_LABELS.approved },
  { value: "rejected", label: REFUND_HISTORY_STATUS_FILTER_LABELS.rejected },
  {
    value: "partially_refunded",
    label: REFUND_HISTORY_STATUS_FILTER_LABELS.partially_refunded,
  },
  { value: "refunded", label: REFUND_HISTORY_STATUS_FILTER_LABELS.refunded },
  { value: "cancelled", label: REFUND_HISTORY_STATUS_FILTER_LABELS.cancelled },
];

const ORDER_PAYMENT_STATUS_LABELS: Record<string, string> = {
  unpaid: "Belum Dibayar",
  pending: "Menunggu Pembayaran",
  paid: "Lunas",
  failed: "Pembayaran Gagal",
  expired: "Kedaluwarsa",
  partially_refunded: "Sebagian Dikembalikan",
  refunded: "Dikembalikan Penuh",
};

function formatDateTimeWib(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return `${WIB_FORMATTER.format(d)} WIB`;
}

function getApprovalBadgeClass(status: string): string {
  switch (status) {
    case "pending_approval":
      return "bg-amber-50 text-amber-900 border-amber-300";
    case "approved":
      return "bg-emerald-50 text-emerald-800 border-emerald-300";
    case "rejected":
      return "bg-rose-50 text-rose-800 border-rose-300";
    case "cancelled":
      return "bg-slate-100 text-slate-800 border-slate-300";
    default:
      return "bg-muted text-foreground";
  }
}

function getPayoutBadgeClass(status: string): string {
  switch (status) {
    case "completed":
      return "bg-emerald-50 text-emerald-800 border-emerald-300";
    case "pending":
    case "processing":
      return "bg-amber-50 text-amber-900 border-amber-300";
    case "failed":
    case "reconciliation_required":
      return "bg-rose-50 text-rose-800 border-rose-300";
    default:
      return "bg-slate-100 text-slate-800 border-slate-300";
  }
}

function getDisplayStatusBadgeClass(tone: RefundDisplayStatusTone): string {
  switch (tone) {
    case "pending":
      return "bg-amber-50 text-amber-900 border-amber-300";
    case "warning":
      return "bg-orange-50 text-orange-900 border-orange-300";
    case "success":
      return "bg-emerald-50 text-emerald-800 border-emerald-300";
    case "danger":
      return "bg-rose-50 text-rose-800 border-rose-300";
    case "info":
      return "bg-sky-50 text-sky-900 border-sky-300";
    default:
      return "bg-slate-100 text-slate-800 border-slate-300";
  }
}

function getTimelineDotClass(tone: RefundStatusHistoryTone): string {
  switch (tone) {
    case "success":
      return "bg-emerald-700 border-emerald-200";
    case "danger":
      return "bg-rose-700 border-rose-200";
    case "warning":
      return "bg-amber-700 border-amber-200";
    case "pending":
      return "bg-amber-600 border-amber-200";
    case "info":
      return "bg-blue-700 border-blue-200";
    default:
      return "bg-slate-600 border-slate-200";
  }
}

function sanitizeFile(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "evidence";
}

function createActionIdempotencyKey(prefix: string, refundId: string): string {
  const randomSuffix = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${refundId}-${Date.now()}-${randomSuffix}`;
}

function RefundStatusStack({ item }: { item: RefundListItem }) {
  const displayStatus = resolveRefundDisplayStatus(item);
  const waitingCashHandover =
    item.approvalStatus === "approved" &&
    item.resolutionType !== "replacement" &&
    item.payoutStatus !== "completed";

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge
          variant="outline"
          className={`text-[11px] font-semibold ${getDisplayStatusBadgeClass(displayStatus.tone)}`}
        >
          {displayStatus.label}
        </Badge>
      </div>

      {item.resolutionType === "replacement" && item.replacementStatus ? (
        <div className="space-y-0.5">
          <p className="text-[11px] text-muted-foreground">
            Keputusan: {APPROVAL_STATUS_LABELS[item.approvalStatus]}
          </p>
          {item.replacementOrderNumber ? (
            <Badge
              variant="outline"
              className="text-[10px] bg-primary/10 text-primary border-primary/30 gap-1"
            >
              <ChefHat className="size-2.5" />
              Tiket KDS · {item.replacementOrderNumber}
            </Badge>
          ) : null}
        </div>
      ) : item.approvalStatus === "pending_approval" ? (
        <p className="text-[11px] text-muted-foreground">
          Keputusan: Menunggu Persetujuan Admin
        </p>
      ) : item.approvalStatus === "approved" ? (
        <div className="space-y-0.5">
          <p className="text-[11px] text-muted-foreground">
            Keputusan: <span className="font-medium text-foreground">Disetujui Admin</span>
          </p>
          {waitingCashHandover ? (
            <p className="text-[11px] font-medium text-amber-900">
              Pencairan: Menunggu Penyerahan Tunai
            </p>
          ) : item.payoutCompletedAt ? (
            <p className="text-[11px] text-emerald-900">
              Pencairan: Tunai Diserahkan ({formatDateTimeWib(item.payoutCompletedAt)}
              {item.payoutCompletedByName
                ? ` · ${item.payoutCompletedByName}`
                : ""}
              )
            </p>
          ) : (
            <p className="text-[11px] text-emerald-900">
              Pencairan: Uang Tunai Sudah Diserahkan
            </p>
          )}
        </div>
      ) : item.approvalStatus === "rejected" ? (
        <p className="text-[11px] text-rose-800 font-medium">
          Keputusan: Ditolak Admin
        </p>
      ) : null}

      {item.reviewedAt ? (
        <p className="text-[11px] text-muted-foreground">
          Ditinjau: {formatDateTimeWib(item.reviewedAt)}
          {item.reviewerName ? ` · ${item.reviewerName}` : ""}
        </p>
      ) : item.approvalStatus === "cancelled" && item.cancelledAt ? (
        <p className="text-[11px] text-muted-foreground">
          Dibatalkan: {formatDateTimeWib(item.cancelledAt)}
          {item.cancellerName ? ` · ${item.cancellerName}` : ""}
        </p>
      ) : null}
    </div>
  );
}

export function RefundManagementPanel({
  userRole,
  currentUserId,
  initialFocusRefundId = null,
  refreshSignal = 0,
  highlightedRefundId = null,
  onSummaryChange,
  onMutated,
}: RefundManagementPanelProps) {
  const isAdmin = userRole === "admin";
  const instanceId = useId().replace(/:/g, "-");

  const [items, setItems] = useState<RefundListItem[]>([]);
  const [summary, setSummary] = useState<RefundQueueSummary>({
    totalCount: 0,
    pendingApprovalCount: 0,
    approvedCount: 0,
    rejectedCount: 0,
    cancelledCount: 0,
    completedCount: 0,
    cashHandoverPendingCount: 0,
    midtransPendingCount: 0,
    replacementActiveCount: 0,
    completedFinancialTotal: 0,
  });
  const [statusFilter, setStatusFilter] =
    useState<RefundHistoryStatusFilter>("all");
  const [resolutionFilter, setResolutionFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [connectionState, setConnectionState] =
    useState<RealtimeConnectionState>("connecting");
  const [listError, setListError] = useState<string | null>(null);

  const [detailData, setDetailData] = useState<RefundDetailData | null>(null);
  const [detailRevision, setDetailRevision] = useState(0);
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  const [isDetailLoading, setIsDetailLoading] = useState(false);

  const isMountedRef = useRef(true);
  const inFlightSyncRef = useRef(false);
  const pendingSyncRef = useRef(false);
  const pendingShowSpinnerRef = useRef(false);
  const requestSeqRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevRefreshSignalRef = useRef(refreshSignal);
  const filterRef = useRef({ statusFilter, resolutionFilter, search });
  const openDetailIdRef = useRef<string | null>(null);
  const detailActionActiveRef = useRef(false);
  const onSummaryChangeRef = useRef(onSummaryChange);

  useEffect(() => {
    filterRef.current = { statusFilter, resolutionFilter, search };
  }, [statusFilter, resolutionFilter, search]);

  useEffect(() => {
    openDetailIdRef.current = isDetailOpen ? (detailData?.id ?? null) : null;
  }, [isDetailOpen, detailData?.id]);

  useEffect(() => {
    onSummaryChangeRef.current = onSummaryChange;
  }, [onSummaryChange]);

  const loadList = useCallback(async (options?: { silent?: boolean }) => {
    const silent = Boolean(options?.silent);
    if (inFlightSyncRef.current) {
      pendingSyncRef.current = true;
      if (!silent) {
        pendingShowSpinnerRef.current = true;
      }
      return;
    }

    inFlightSyncRef.current = true;
    let shouldShowSpinner = !silent;
    if (shouldShowSpinner) {
      setIsLoading(true);
    } else {
      setIsSyncing(true);
    }

    try {
      while (isMountedRef.current) {
        pendingSyncRef.current = false;
        pendingShowSpinnerRef.current = false;
        const seq = ++requestSeqRef.current;
        const activeFilters = filterRef.current;

        try {
          const res = await getRefundManagementListAction({
            statusFilter: activeFilters.statusFilter,
            resolutionType: activeFilters.resolutionFilter,
            search: activeFilters.search,
          });
          if (!isMountedRef.current || seq !== requestSeqRef.current) {
            return;
          }
          if (res.ok) {
            setListError(null);
            setItems(res.data.items);
            setSummary(res.data.summary);
            onSummaryChangeRef.current?.(res.data.summary);
          } else {
            setListError(res.message);
            if (!silent) {
              toast.error(res.message);
            }
          }

          // Silently sync open detail modal without wiping active action inputs
          const activeDetailId = openDetailIdRef.current;
          if (activeDetailId && !detailActionActiveRef.current) {
            const detailRes = await getRefundDetailAction(activeDetailId);
            if (
              isMountedRef.current &&
              detailRes.ok &&
              openDetailIdRef.current === activeDetailId &&
              !detailActionActiveRef.current
            ) {
              setDetailData(detailRes.data);
            }
          }
        } catch {
          if (!isMountedRef.current) return;
          const msg = "Gagal memuat riwayat pengajuan refund.";
          setListError(msg);
          if (shouldShowSpinner) {
            toast.error(msg);
          }
        }

        shouldShowSpinner = pendingShowSpinnerRef.current;
        if (!pendingSyncRef.current) {
          break;
        }
      }
    } finally {
      inFlightSyncRef.current = false;
      if (isMountedRef.current) {
        setIsLoading(false);
        setIsSyncing(false);
      }
    }
  }, []);

  const scheduleRealtimeSync = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void loadList({ silent: true });
    }, REALTIME_DEBOUNCE_MS);
  }, [loadList]);

  const openDetail = useCallback(async (refundId: string) => {
    setIsDetailOpen(true);
    setIsDetailLoading(true);
    try {
      const res = await getRefundDetailAction(refundId);
      if (res.ok) {
        setDetailData(res.data);
        setDetailRevision((v) => v + 1);
      } else {
        toast.error(res.message);
        setIsDetailOpen(false);
      }
    } catch {
      toast.error("Gagal mengambil detail pengajuan refund.");
      setIsDetailOpen(false);
    } finally {
      setIsDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      void loadList({ silent: false });
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [statusFilter, resolutionFilter, search, loadList]);

  useEffect(() => {
    if (refreshSignal === prevRefreshSignalRef.current) return;
    prevRefreshSignalRef.current = refreshSignal;
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      const filters = filterRef.current;
      if (
        filters.statusFilter !== "all" ||
        filters.resolutionFilter !== "all" ||
        filters.search !== ""
      ) {
        setStatusFilter("all");
        setResolutionFilter("all");
        setSearch("");
        return;
      }
      void loadList({ silent: true });
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [refreshSignal, loadList]);

  // Single deduplicated Supabase Realtime subscription on refunds, order_replacements & orders
  useEffect(() => {
    isMountedRef.current = true;
    let supabase: ReturnType<typeof createSupabaseBrowserClient> | null = null;
    try {
      supabase = createSupabaseBrowserClient();
    } catch {
      const t = setTimeout(() => {
        if (isMountedRef.current) setConnectionState("polling");
      }, 0);
      return () => {
        isMountedRef.current = false;
        clearTimeout(t);
      };
    }

    const channel = supabase
      .channel(`refund-panel-${userRole}-${instanceId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "refunds",
        },
        () => {
          scheduleRealtimeSync();
        },
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "order_replacements",
        },
        () => {
          scheduleRealtimeSync();
        },
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "orders",
        },
        () => {
          scheduleRealtimeSync();
        },
      )
      .subscribe((status) => {
        if (!isMountedRef.current) return;
        if (status === "SUBSCRIBED") {
          setConnectionState("connected");
        } else if (
          status === "CHANNEL_ERROR" ||
          status === "TIMED_OUT" ||
          status === "CLOSED"
        ) {
          setConnectionState("polling");
        }
      });

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void loadList({ silent: true });
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      isMountedRef.current = false;
      document.removeEventListener("visibilitychange", handleVisibility);
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (supabase) {
        void supabase.removeChannel(channel);
      }
    };
  }, [instanceId, loadList, scheduleRealtimeSync, userRole]);

  // Lightweight fallback polling when Realtime disconnected or as safety heartbeat
  useEffect(() => {
    const intervalMs =
      connectionState === "connected"
        ? SAFETY_SYNC_INTERVAL_MS
        : FALLBACK_POLL_INTERVAL_MS;

    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadList({ silent: true });
      }
    }, intervalMs);

    return () => clearInterval(timer);
  }, [connectionState, loadList]);

  useEffect(() => {
    if (!initialFocusRefundId) return;
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      void openDetail(initialFocusRefundId);
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [initialFocusRefundId, openDetail]);

  const handleAfterMutation = async (refundId?: string) => {
    await loadList({ silent: true });
    if (refundId && isDetailOpen) {
      await openDetail(refundId);
    }
    onMutated?.();
  };

  const getFilterCount = (value: RefundHistoryStatusFilter): number | null => {
    switch (value) {
      case "all":
        return summary.totalCount;
      case "pending_approval":
        return summary.pendingApprovalCount;
      case "approved":
        return summary.approvedCount;
      case "rejected":
        return summary.rejectedCount;
      case "cancelled":
        return summary.cancelledCount;
      default:
        return null;
    }
  };

  const hasActiveFilter =
    statusFilter !== "all" ||
    resolutionFilter !== "all" ||
    search.trim().length > 0;

  return (
    <div className="space-y-4">
      {/* KPI Ringkas */}
      {isAdmin ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          <Card className="h-full rounded-2xl border-amber-200 bg-amber-50/40 shadow-2xs">
            <CardHeader className="p-4 flex h-full flex-col justify-between gap-2">
              <CardDescription className="text-xs font-semibold text-amber-900">
                Menunggu Persetujuan
              </CardDescription>
              <CardTitle className="text-2xl font-bold font-mono tabular-nums text-amber-800">
                {summary.pendingApprovalCount}
              </CardTitle>
            </CardHeader>
          </Card>
          <Card className="h-full rounded-2xl border-sky-200 bg-sky-50/50 shadow-2xs">
            <CardHeader className="p-4 flex h-full flex-col justify-between gap-2">
              <CardDescription className="text-xs font-semibold text-sky-900">
                Menunggu Penyerahan Tunai
              </CardDescription>
              <CardTitle className="text-2xl font-bold font-mono tabular-nums text-sky-900">
                {summary.cashHandoverPendingCount}
              </CardTitle>
            </CardHeader>
          </Card>
          <Card className="h-full rounded-2xl border-primary/20 bg-primary/5 shadow-2xs">
            <CardHeader className="p-4 flex h-full flex-col justify-between gap-2">
              <CardDescription className="text-xs font-semibold text-primary">
                Replacement Aktif
              </CardDescription>
              <CardTitle className="text-2xl font-bold font-mono tabular-nums text-primary">
                {summary.replacementActiveCount}
              </CardTitle>
            </CardHeader>
          </Card>
          <Card className="h-full rounded-2xl shadow-2xs">
            <CardHeader className="p-4 flex h-full flex-col justify-between gap-2">
              <CardDescription className="text-xs font-medium text-muted-foreground">
                Refund Finansial Selesai
              </CardDescription>
              <CardTitle className="text-2xl font-bold font-mono tabular-nums text-rose-700">
                {formatRupiah(summary.completedFinancialTotal)}
              </CardTitle>
            </CardHeader>
          </Card>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-4">
          <Card className="h-full rounded-2xl shadow-2xs">
            <CardHeader className="p-4 flex h-full flex-col justify-between gap-1.5">
              <CardDescription className="text-xs font-semibold text-foreground/80">
                Total Pengajuan
              </CardDescription>
              <div className="space-y-0.5">
                <CardTitle className="text-2xl font-bold font-mono tabular-nums text-foreground">
                  {summary.totalCount}
                </CardTitle>
                <p className="text-[11px] text-muted-foreground">
                  Semua pengajuan refund
                </p>
              </div>
            </CardHeader>
          </Card>
          <Card className="h-full rounded-2xl border-amber-300 bg-amber-50/60 shadow-2xs">
            <CardHeader className="p-4 flex h-full flex-col justify-between gap-1.5">
              <CardDescription className="text-xs font-semibold text-amber-900">
                Menunggu Persetujuan
              </CardDescription>
              <div className="space-y-0.5">
                <CardTitle className="text-2xl font-bold font-mono tabular-nums text-amber-900">
                  {summary.pendingApprovalCount}
                </CardTitle>
                <p className="text-[11px] text-amber-900/80">
                  Menunggu tinjauan Admin
                </p>
              </div>
            </CardHeader>
          </Card>
          <Card className="h-full rounded-2xl border-emerald-300 bg-emerald-50/60 shadow-2xs">
            <CardHeader className="p-4 flex h-full flex-col justify-between gap-1.5">
              <CardDescription className="text-xs font-semibold text-emerald-900">
                Disetujui
              </CardDescription>
              <div className="space-y-0.5">
                <CardTitle className="text-2xl font-bold font-mono tabular-nums text-emerald-900">
                  {summary.approvedCount}
                </CardTitle>
                <p className="text-[11px] text-emerald-900/85">
                  {summary.cashHandoverPendingCount > 0
                    ? `${summary.cashHandoverPendingCount} menunggu penyerahan tunai`
                    : "Keputusan disetujui Admin"}
                </p>
              </div>
            </CardHeader>
          </Card>
          <Card className="h-full rounded-2xl border-rose-300 bg-rose-50/60 shadow-2xs">
            <CardHeader className="p-4 flex h-full flex-col justify-between gap-1.5">
              <CardDescription className="text-xs font-semibold text-rose-900">
                Ditolak
              </CardDescription>
              <div className="space-y-0.5">
                <CardTitle className="text-2xl font-bold font-mono tabular-nums text-rose-900">
                  {summary.rejectedCount}
                </CardTitle>
                <p className="text-[11px] text-rose-900/85">
                  Buka detail untuk alasan
                </p>
              </div>
            </CardHeader>
          </Card>
          <Card className="h-full rounded-2xl border-primary/30 bg-primary/5 col-span-2 sm:col-span-1 shadow-2xs">
            <CardHeader className="p-4 flex h-full flex-col justify-between gap-1.5">
              <CardDescription className="text-xs font-semibold text-primary">
                Refund Selesai
              </CardDescription>
              <div className="space-y-0.5">
                <CardTitle className="text-2xl font-bold font-mono tabular-nums text-primary">
                  {summary.completedCount}
                </CardTitle>
                <p className="text-[11px] font-mono tabular-nums text-primary/90">
                  {formatRupiah(summary.completedFinancialTotal)}
                </p>
              </div>
            </CardHeader>
          </Card>
        </div>
      )}

      {/* Filter Bar */}
      <Card className="rounded-2xl shadow-2xs overflow-hidden">
        <CardHeader className="p-4 border-b space-y-3">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
            <div className="relative flex-1 w-full lg:max-w-md">
              <label htmlFor="refund-history-search" className="sr-only">
                Cari nomor refund, order, nomor antrean, pengaju, atau alasan
              </label>
              <Search className="size-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                id="refund-history-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Cari no. refund, order, antrean, kasir, atau alasan..."
                className="pl-9 h-9 text-xs rounded-xl bg-background"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={resolutionFilter}
                onValueChange={setResolutionFilter}
              >
                <SelectTrigger className="h-9 w-full sm:w-48 text-xs rounded-xl bg-background">
                  <SelectValue placeholder="Jenis Penyelesaian" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Semua Penyelesaian</SelectItem>
                  <SelectItem value="full_refund">Full Refund</SelectItem>
                  <SelectItem value="partial_refund">Partial Refund</SelectItem>
                  <SelectItem value="replacement">Replacement</SelectItem>
                </SelectContent>
              </Select>

              {hasActiveFilter ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setStatusFilter("all");
                    setResolutionFilter("all");
                    setSearch("");
                  }}
                  className="h-9 rounded-xl text-xs"
                >
                  Reset Filter
                </Button>
              ) : null}

              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold",
                  connectionState === "connected"
                    ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                    : "border-amber-200 bg-amber-50 text-amber-800",
                )}
              >
                {connectionState === "connected" ? (
                  <>
                    <Wifi className="size-3" />
                    Live
                  </>
                ) : (
                  <>
                    <WifiOff className="size-3" />
                    Auto-sync
                  </>
                )}
              </span>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadList({ silent: false })}
                disabled={isLoading || isSyncing}
                className="h-9 rounded-xl text-xs gap-1.5"
              >
                <RefreshCw
                  className={
                    isLoading || isSyncing
                      ? "size-3.5 animate-spin"
                      : "size-3.5"
                  }
                />
                Segarkan
              </Button>
            </div>
          </div>

          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Filter status pengajuan refund"
          >
            {STATUS_FILTER_OPTIONS.map((opt) => {
              const count = getFilterCount(opt.value);
              const isSelected = statusFilter === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setStatusFilter(opt.value)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer min-h-[36px]",
                    isSelected
                      ? "border-primary bg-primary text-primary-foreground shadow-2xs"
                      : "border-border bg-background text-foreground hover:bg-muted",
                  )}
                >
                  <span>{opt.label}</span>
                  {count !== null ? (
                    <span
                      className={cn(
                        "rounded-full px-1.5 py-0.5 font-mono text-[10px] tabular-nums",
                        isSelected
                          ? "bg-primary-foreground/20 text-primary-foreground"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </CardHeader>

        <CardContent className="p-0">
          {listError ? (
            <div className="m-4 rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs text-rose-900 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium">
                <AlertTriangle className="size-4 shrink-0 text-rose-700" />
                <span>{listError}</span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadList()}
                className="h-8 rounded-lg text-xs border-rose-300 bg-white text-rose-900 hover:bg-rose-100"
              >
                Coba Lagi
              </Button>
            </div>
          ) : null}

          {isLoading ? (
            <div className="py-12 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
              <Loader2 className="size-4 animate-spin text-primary" />
              Memuat daftar pengajuan &amp; riwayat refund...
            </div>
          ) : items.length === 0 ? (
            <div className="py-12 px-4 text-center space-y-2">
              <p className="text-xs font-medium text-muted-foreground">
                {hasActiveFilter
                  ? "Tidak ada pengajuan refund yang cocok dengan filter atau pencarian saat ini."
                  : "Belum ada pengajuan refund atau replacement yang tercatat."}
              </p>
              {hasActiveFilter ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setStatusFilter("all");
                    setResolutionFilter("all");
                    setSearch("");
                  }}
                  className="h-8 rounded-xl text-xs"
                >
                  Tampilkan Semua Pengajuan
                </Button>
              ) : null}
            </div>
          ) : (
            <>
              {/* Tampilan Kartu Mobile */}
              <div className="md:hidden divide-y">
                {items.map((item) => (
                  <div
                    key={item.id}
                    className={cn(
                      "p-4 space-y-2.5 text-xs transition-colors",
                      highlightedRefundId === item.id &&
                        "bg-amber-50/70 ring-1 ring-inset ring-amber-300",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-bold text-foreground">
                            {item.refundNumber}
                          </span>
                          {item.queueNumber ? (
                            <span className="rounded-md bg-primary px-1.5 py-0.5 font-display text-[11px] font-bold tabular-nums text-primary-foreground">
                              {item.queueNumber}
                            </span>
                          ) : null}
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          Order{" "}
                          <span className="font-mono font-semibold text-primary">
                            #{item.orderNumber}
                          </span>{" "}
                          · {formatDateTimeWib(item.createdAt)}
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          Pengaju: {item.requesterName}
                        </p>
                      </div>

                      <div className="text-right shrink-0">
                        {item.resolutionType === "replacement" ? (
                          <span className="font-mono font-bold text-primary">
                            Rp 0 (KDS)
                          </span>
                        ) : (
                          <span className="font-mono font-bold text-rose-700">
                            {formatRupiah(item.amount)}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant="outline" className="text-[10px]">
                        {REFUND_RESOLUTION_LABELS[item.resolutionType]}
                      </Badge>
                      {item.resolutionType !== "replacement" ? (
                        <Badge
                          variant="outline"
                          className="text-[10px] border-emerald-300 bg-emerald-50/70 text-emerald-900"
                        >
                          Tunai
                        </Badge>
                      ) : null}
                      {item.evidenceCount > 0 ? (
                        <Badge
                          variant="secondary"
                          className="text-[10px] gap-1"
                        >
                          <FileImage className="size-2.5" />
                          {item.evidenceCount} bukti
                        </Badge>
                      ) : null}
                    </div>

                    <p className="text-foreground line-clamp-2">{item.reason}</p>

                    {item.approvalStatus === "rejected" &&
                    item.rejectionReason ? (
                      <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] font-medium text-rose-900">
                        Alasan ditolak: {item.rejectionReason}
                      </div>
                    ) : null}

                    <RefundStatusStack item={item} />

                    <Button
                      type="button"
                      variant={
                        isAdmin && item.approvalStatus === "pending_approval"
                          ? "default"
                          : "outline"
                      }
                      size="sm"
                      onClick={() => void openDetail(item.id)}
                      className="w-full h-10 rounded-xl text-xs gap-1.5"
                    >
                      <Eye className="size-3.5" />
                      {isAdmin && item.approvalStatus === "pending_approval"
                        ? "Tinjau Pengajuan"
                        : "Lihat Detail & Riwayat"}
                    </Button>
                  </div>
                ))}
              </div>

              {/* Tampilan Tabel Desktop */}
              <div className="hidden md:block w-full overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow className="text-xs bg-muted/30 hover:bg-muted/30">
                      <TableHead className="pl-4 py-3 whitespace-nowrap">
                        Nomor &amp; Waktu
                      </TableHead>
                      <TableHead className="py-3 whitespace-nowrap">
                        Order &amp; Antrean
                      </TableHead>
                      <TableHead className="py-3 min-w-[220px]">
                        Jenis &amp; Alasan
                      </TableHead>
                      <TableHead className="py-3 text-right whitespace-nowrap">
                        Nominal
                      </TableHead>
                      <TableHead className="py-3 min-w-[190px]">
                        Status &amp; Keputusan Admin
                      </TableHead>
                      <TableHead className="pr-4 py-3 text-right whitespace-nowrap">
                        Aksi
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="text-xs">
                    {items.map((item) => (
                      <TableRow
                        key={item.id}
                        className={cn(
                          "hover:bg-muted/20 transition-colors",
                          highlightedRefundId === item.id && "bg-amber-50/70",
                        )}
                      >
                        <TableCell className="pl-4 py-3 whitespace-nowrap align-top">
                          <p className="font-mono font-bold text-foreground">
                            {item.refundNumber}
                          </p>
                          <p className="text-[11px] text-muted-foreground tabular-nums mt-0.5">
                            {formatDateTimeWib(item.createdAt)}
                          </p>
                        </TableCell>
                        <TableCell className="py-3 whitespace-nowrap align-top">
                          <div className="flex items-center gap-1.5">
                            {item.queueNumber ? (
                              <span className="rounded-md bg-primary px-1.5 py-0.5 font-display text-[11px] font-bold tabular-nums text-primary-foreground">
                                {item.queueNumber}
                              </span>
                            ) : null}
                            <span className="font-mono font-semibold text-primary">
                              #{item.orderNumber}
                            </span>
                          </div>
                          <p className="text-[11px] text-muted-foreground mt-0.5">
                            Kasir: {item.requesterName}
                          </p>
                        </TableCell>
                        <TableCell className="py-3 max-w-[340px] whitespace-normal align-top">
                          <div className="flex flex-wrap items-center gap-1 mb-1">
                            <Badge variant="outline" className="text-[10px]">
                              {REFUND_RESOLUTION_LABELS[item.resolutionType]}
                            </Badge>
                            {item.resolutionType !== "replacement" ? (
                              <Badge
                                variant="outline"
                                className="text-[10px] border-emerald-300 bg-emerald-50/70 text-emerald-900"
                              >
                                Tunai
                              </Badge>
                            ) : null}
                            {item.evidenceCount > 0 ? (
                              <Badge
                                variant="secondary"
                                className="text-[10px] gap-1"
                              >
                                <FileImage className="size-2.5" />
                                {item.evidenceCount} bukti
                              </Badge>
                            ) : null}
                          </div>
                          <p
                            className="line-clamp-2 break-words text-foreground leading-relaxed"
                            title={item.reason}
                          >
                            {item.reason}
                          </p>
                          {item.approvalStatus === "rejected" &&
                          item.rejectionReason ? (
                            <p
                              className="mt-1 line-clamp-2 break-words text-[11px] font-semibold text-rose-800"
                              title={item.rejectionReason}
                            >
                              Alasan ditolak: {item.rejectionReason}
                            </p>
                          ) : null}
                        </TableCell>
                        <TableCell className="py-3 text-right font-mono font-bold tabular-nums whitespace-nowrap align-top">
                          {item.resolutionType === "replacement" ? (
                            <span className="text-primary">Rp 0 (KDS)</span>
                          ) : (
                            <span className="text-rose-700">
                              {formatRupiah(item.amount)}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="py-3 whitespace-normal align-top">
                          <RefundStatusStack item={item} />
                        </TableCell>
                        <TableCell className="pr-4 py-3 text-right whitespace-nowrap align-top">
                          <Button
                            type="button"
                            variant={
                              isAdmin &&
                              item.approvalStatus === "pending_approval"
                                ? "default"
                                : "outline"
                            }
                            size="sm"
                            onClick={() => void openDetail(item.id)}
                            className="h-8 rounded-xl text-xs gap-1"
                          >
                            <Eye className="size-3.5" />
                            {isAdmin &&
                            item.approvalStatus === "pending_approval"
                              ? "Tinjau"
                              : "Detail"}
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={isDetailOpen}
        onOpenChange={(open) => {
          setIsDetailOpen(open);
          if (!open) {
            detailActionActiveRef.current = false;
          }
        }}
      >
        <DialogContent className="w-[min(100%-1rem,940px)] sm:w-[min(100%-2rem,940px)] sm:max-w-[940px] max-h-[90vh] flex flex-col p-0 gap-0 overflow-hidden rounded-2xl">
          <RefundDetailDialogBody
            key={`${detailData?.id ?? "loading"}-${detailRevision}`}
            isLoading={isDetailLoading}
            detail={detailData}
            isAdmin={isAdmin}
            currentUserId={currentUserId}
            onClose={() => {
              detailActionActiveRef.current = false;
              setIsDetailOpen(false);
            }}
            onActionActiveChange={(active) => {
              detailActionActiveRef.current = active;
            }}
            onMutated={handleAfterMutation}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}

function RefundDetailDialogBody({
  isLoading,
  detail,
  isAdmin,
  currentUserId,
  onClose,
  onActionActiveChange,
  onMutated,
}: {
  isLoading: boolean;
  detail: RefundDetailData | null;
  isAdmin: boolean;
  currentUserId?: string;
  onClose: () => void;
  onActionActiveChange?: (active: boolean) => void;
  onMutated: (refundId?: string) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const submitLockRef = useRef(false);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  const actionSectionRef = useRef<HTMLDivElement | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Admin approval & cash handover state
  const [approvalNotes, setApprovalNotes] = useState("");
  const [actionMode, setActionMode] = useState<
    | "view"
    | "approve"
    | "reject"
    | "cancel"
    | "request_evidence"
    | "handover_cash"
    | "correct"
  >("view");
  const [reasonInput, setReasonInput] = useState("");
  const [handoverNotes, setHandoverNotes] = useState("");
  const [handoverSource, setHandoverSource] = useState<string>(() => {
    if (!detail) return isAdmin ? "out_of_shift" : "";
    const ownShift = detail.openShifts.find((sh) =>
      currentUserId ? sh.cashierId === currentUserId : !isAdmin,
    );
    return ownShift?.id ?? (isAdmin ? "out_of_shift" : "");
  });
  const [handoverIdempotencyKey, setHandoverIdempotencyKey] = useState("");

  // Correction state
  const [expectedAmt, setExpectedAmt] = useState(() =>
    detail ? String(detail.amount) : ""
  );
  const [actualAmt, setActualAmt] = useState("");
  const [createSupp, setCreateSupp] = useState(false);

  useEffect(() => {
    onActionActiveChange?.(actionMode !== "view" || busy);
  }, [actionMode, busy, onActionActiveChange]);

  useEffect(() => {
    if (actionMode === "view" && !actionError) return;
    if (typeof window === "undefined") return;
    const raf = window.requestAnimationFrame(() => {
      if (scrollBodyRef.current) {
        scrollBodyRef.current.scrollTop = scrollBodyRef.current.scrollHeight;
      }
      actionSectionRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [actionMode, actionError]);

  if (isLoading || !detail) {
    return (
      <>
        <DialogHeader className="p-5 border-b">
          <DialogTitle className="text-base">Memuat Detail Refund...</DialogTitle>
        </DialogHeader>
        <div className="p-12 flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-5 animate-spin text-primary" />
          Mengambil data refund, alokasi, dan bukti...
        </div>
      </>
    );
  }

  const isOwnerKasir =
    !isAdmin &&
    currentUserId !== undefined &&
    detail.requestedBy === currentUserId;
  const canKasirCancelOwn =
    isOwnerKasir && detail.approvalStatus === "pending_approval";
  const canAdminCancel =
    isAdmin && detail.approvalStatus === "pending_approval";
  const isHistoricalGatewayBlocked =
    detail.approvalStatus === "approved" &&
    detail.resolutionType !== "replacement" &&
    (detail.payoutStatus === "processing" ||
      detail.payoutStatus === "reconciliation_required");
  const canConfirmCashHandover =
    detail.approvalStatus === "approved" &&
    detail.resolutionType !== "replacement" &&
    detail.payoutStatus === "pending";

  const ownOpenShifts = detail.openShifts.filter((sh) =>
    currentUserId ? sh.cashierId === currentUserId : !isAdmin,
  );
  const myOpenShift = ownOpenShifts[0];

  const effectiveHandoverSource = isAdmin
    ? handoverSource === "out_of_shift" ||
      ownOpenShifts.some((sh) => sh.id === handoverSource)
      ? handoverSource
      : "out_of_shift"
    : (myOpenShift?.id ?? "");
  const selectedHandoverShift =
    effectiveHandoverSource === "out_of_shift" || !effectiveHandoverSource
      ? null
      : (ownOpenShifts.find((sh) => sh.id === effectiveHandoverSource) ??
        null);

  let handoverBlockReason: string | null = null;
  if (actionMode === "handover_cash") {
    if (!isAdmin && !myOpenShift) {
      handoverBlockReason =
        "Anda belum memiliki shift kasir aktif. Buka shift terlebih dahulu sebelum menyerahkan uang tunai refund.";
    } else if (
      effectiveHandoverSource !== "out_of_shift" &&
      !selectedHandoverShift
    ) {
      handoverBlockReason = isAdmin
        ? "Pilih shift aktif milik Anda sendiri atau metode out_of_shift (Admin)."
        : "Shift aktif Anda tidak ditemukan. Buka shift terlebih dahulu.";
    } else if (
      selectedHandoverShift &&
      selectedHandoverShift.expectedCash < detail.amount
    ) {
      handoverBlockReason = `Saldo kas shift Anda (${formatRupiah(selectedHandoverShift.expectedCash)}) tidak mencukupi untuk refund sebesar ${formatRupiah(detail.amount)}.`;
    }
  }

  const handleUploadEvidence = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setBusy(true);
    try {
      const supabase = createSupabaseBrowserClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) {
        toast.error("Sesi pengguna tidak valid.");
        return;
      }
      for (const file of Array.from(files)) {
        if (
          !(ALLOWED_EVIDENCE_MIME_TYPES as readonly string[]).includes(
            file.type,
          )
        ) {
          toast.error(`Format "${file.name}" tidak didukung.`);
          continue;
        }
        if (file.size <= 0 || file.size > MAX_EVIDENCE_FILE_SIZE_BYTES) {
          toast.error(`Ukuran "${file.name}" melebihi 50 MB.`);
          continue;
        }
        const path = `${user.id}/${detail.id}/${Date.now()}-${sanitizeFile(file.name)}`;
        const { error: upErr } = await supabase.storage
          .from("refund-evidence")
          .upload(path, file, { contentType: file.type, upsert: false });
        if (upErr) {
          toast.error(`Gagal unggah ${file.name}: ${upErr.message}`);
          continue;
        }
        const att = await attachRefundEvidenceAction({
          refundId: detail.id,
          filePath: path,
          fileName: file.name,
          fileType: file.type,
          fileSize: file.size,
        });
        if (!att.ok) {
          toast.error(att.message);
        } else {
          toast.success(`Bukti ${file.name} berhasil dilampirkan.`);
        }
      }
      onMutated(detail.id);
    } finally {
      setBusy(false);
    }
  };

  const openActionMode = (
    mode:
      | "approve"
      | "reject"
      | "cancel"
      | "request_evidence"
      | "handover_cash"
      | "correct",
  ) => {
    setActionError(null);
    if (mode === "handover_cash") {
      setHandoverIdempotencyKey(createActionIdempotencyKey("handover", detail.id));
    }
    setActionMode(mode);
  };

  const handleActionFailure = (message: string) => {
    setActionError(message);
    toast.error(message);
  };

  const runAction = async () => {
    if (submitLockRef.current || busy) return;
    submitLockRef.current = true;
    setBusy(true);
    setActionError(null);
    try {
      if (actionMode === "approve") {
        const res = await approveOrderRefundAction({
          refundId: detail.id,
          shiftId: null,
          approvalNotes: approvalNotes.trim() || null,
          idempotencyKey: createActionIdempotencyKey("apr", detail.id),
        });
        if (!res.ok) handleActionFailure(res.message);
        else {
          toast.success(res.message);
          setActionMode("view");
          await onMutated(detail.id);
        }
      } else if (actionMode === "reject") {
        const res = await rejectOrderRefundAction({
          refundId: detail.id,
          rejectionReason: reasonInput.trim(),
        });
        if (!res.ok) handleActionFailure(res.message);
        else {
          toast.success(res.message);
          setActionMode("view");
          await onMutated(detail.id);
        }
      } else if (actionMode === "cancel") {
        const res = await cancelOrderRefundAction({
          refundId: detail.id,
          cancellationReason: reasonInput.trim(),
        });
        if (!res.ok) handleActionFailure(res.message);
        else {
          toast.success(res.message);
          setActionMode("view");
          await onMutated(detail.id);
        }
      } else if (actionMode === "request_evidence") {
        const res = await requestRefundEvidenceAction({
          refundId: detail.id,
          note: reasonInput.trim(),
        });
        if (!res.ok) handleActionFailure(res.message);
        else {
          toast.success(res.message);
          setActionMode("view");
          await onMutated(detail.id);
        }
      } else if (actionMode === "handover_cash") {
        if (handoverBlockReason) {
          handleActionFailure(handoverBlockReason);
          return;
        }
        const useOutOfShift =
          isAdmin && effectiveHandoverSource === "out_of_shift";
        const res = await confirmCashRefundHandoverAction({
          refundId: detail.id,
          shiftId: useOutOfShift ? null : (selectedHandoverShift?.id ?? null),
          useOutOfShift,
          handoverNotes: handoverNotes.trim() || null,
          idempotencyKey:
            handoverIdempotencyKey ||
            createActionIdempotencyKey("handover", detail.id),
        });
        if (!res.ok) handleActionFailure(res.message);
        else {
          toast.success(res.message);
          setHandoverNotes("");
          setHandoverIdempotencyKey("");
          setActionMode("view");
          await onMutated(detail.id);
        }
      } else if (actionMode === "correct") {
        const res = await recordRefundCorrectionAction({
          refundId: detail.id,
          expectedAmount: Number.parseInt(expectedAmt || "0", 10),
          actualAmount: Number.parseInt(actualAmt || "0", 10),
          reason: reasonInput.trim(),
          createSupplementalRefund: createSupp,
          supplementalMethod: "cash",
          shiftId: null,
          idempotencyKey: createActionIdempotencyKey("corr", detail.id),
        });
        if (!res.ok) handleActionFailure(res.message);
        else {
          toast.success(res.message);
          setActionMode("view");
          await onMutated(detail.id);
        }
      }
    } catch (err) {
      const fallbackMessage =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : "Terjadi kesalahan saat memproses tindakan refund. Silakan coba lagi.";
      handleActionFailure(fallbackMessage);
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  };

  const canUploadEvidence =
    isAdmin ||
    (isOwnerKasir && !["rejected", "cancelled"].includes(detail.approvalStatus));

  const renderAdminDecisionCallout = () => {
    if (detail.approvalStatus === "pending_approval") {
      return (
        <div className="rounded-xl border border-amber-300 bg-amber-50/80 p-3.5 text-amber-950 space-y-1">
          <div className="flex items-center gap-2 font-bold">
            <Clock3 className="size-4 text-amber-800 shrink-0" />
            <span>Status Keputusan Admin: Menunggu Persetujuan</span>
          </div>
          <p className="text-xs text-amber-900">
            Pengajuan ini sedang berada di antrean peninjauan Admin. Pengajuan
            belum disetujui dan dana belum dicairkan.
            {isOwnerKasir
              ? " Anda masih dapat melampirkan bukti tambahan atau membatalkan pengajuan ini bila diperlukan."
              : ""}
          </p>
        </div>
      );
    }

    if (detail.approvalStatus === "rejected") {
      return (
        <div className="rounded-xl border border-rose-300 bg-rose-50 p-3.5 text-rose-950 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-bold">
              <XCircle className="size-4 text-rose-700 shrink-0" />
              <span>Keputusan Admin: Pengajuan Ditolak</span>
            </div>
            {detail.reviewedAt ? (
              <span className="text-[11px] font-medium text-rose-900">
                {formatDateTimeWib(detail.reviewedAt)}
                {detail.reviewerName ? ` · Oleh ${detail.reviewerName}` : ""}
              </span>
            ) : null}
          </div>
          <div className="rounded-lg border border-rose-200 bg-white/80 px-3 py-2 text-xs">
            <p className="font-semibold text-rose-900">Alasan Penolakan Admin:</p>
            <p className="mt-0.5 font-medium text-rose-950">
              {detail.rejectionReason || "Tidak ada alasan penolakan tercatat."}
            </p>
          </div>
          <p className="text-[11px] text-rose-900">
            Tidak ada dana yang dicairkan dan status pesanan tidak diubah dari
            pengajuan yang ditolak ini.
          </p>
        </div>
      );
    }

    if (detail.approvalStatus === "cancelled") {
      return (
        <div className="rounded-xl border border-slate-300 bg-slate-100 p-3.5 text-slate-900 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-bold">
              <Ban className="size-4 text-slate-700 shrink-0" />
              <span>Status Pengajuan: Dibatalkan</span>
            </div>
            {detail.cancelledAt ? (
              <span className="text-[11px] text-slate-700">
                {formatDateTimeWib(detail.cancelledAt)}
                {detail.cancellerName ? ` · Oleh ${detail.cancellerName}` : ""}
              </span>
            ) : null}
          </div>
          {detail.cancellationReason ? (
            <p className="text-xs text-slate-800">
              <span className="font-semibold">Alasan pembatalan:</span>{" "}
              {detail.cancellationReason}
            </p>
          ) : null}
        </div>
      );
    }

    if (detail.resolutionType === "replacement") {
      return (
        <div className="rounded-xl border border-emerald-300 bg-emerald-50/80 p-3.5 text-emerald-950 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-bold">
              <ChefHat className="size-4 text-emerald-800 shrink-0" />
              <span>
                Keputusan Admin: Disetujui untuk Penggantian Menu (Rp 0)
              </span>
            </div>
            {detail.reviewedAt ? (
              <span className="text-[11px] text-emerald-900">
                {formatDateTimeWib(detail.reviewedAt)}
                {detail.reviewerName ? ` · Oleh ${detail.reviewerName}` : ""}
              </span>
            ) : null}
          </div>
          <p className="text-xs text-emerald-900">
            Status proses dapur:{" "}
            <strong>
              {detail.replacementStatus
                ? REPLACEMENT_STATUS_LABELS[detail.replacementStatus]
                : "Diproses"}
            </strong>
            {detail.replacementOrderNumber
              ? ` · Tiket ${detail.replacementOrderNumber}`
              : ""}
            .
          </p>
          {detail.approvalNotes ? (
            <p className="text-[11px] text-emerald-900">
              Catatan Admin: {detail.approvalNotes}
            </p>
          ) : null}
        </div>
      );
    }

    const isPayoutDone = detail.payoutStatus === "completed";

    if (isHistoricalGatewayBlocked) {
      return (
        <div className="rounded-xl border border-rose-300 bg-rose-50/90 p-3.5 text-rose-950 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-bold">
              <AlertTriangle className="size-4 text-rose-800 shrink-0" />
              <span>
                Refund Historis Midtrans · Membutuhkan Rekonsiliasi Gateway
              </span>
            </div>
            {detail.reviewedAt ? (
              <span className="text-[11px] text-rose-900">
                {formatDateTimeWib(detail.reviewedAt)}
                {detail.reviewerName ? ` · Oleh ${detail.reviewerName}` : ""}
              </span>
            ) : null}
          </div>
          <p className="text-xs text-rose-900">
            Pengajuan ini memiliki status pencairan gateway{" "}
            <strong>{PAYOUT_STATUS_LABELS[detail.payoutStatus]}</strong> dari
            data historis pra-tunai dan tidak dapat langsung diserahkan secara
            tunai maupun dibatalkan sebelum direkonsiliasi terlebih dahulu.
          </p>
        </div>
      );
    }

    return (
      <div
        className={cn(
          "rounded-xl border p-3.5 space-y-1.5",
          isPayoutDone
            ? "border-emerald-300 bg-emerald-50/80 text-emerald-950"
            : "border-amber-300 bg-amber-50/80 text-amber-950",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-bold">
            {isPayoutDone ? (
              <CheckCircle2 className="size-4 text-emerald-800 shrink-0" />
            ) : (
              <Banknote className="size-4 text-amber-800 shrink-0" />
            )}
            <span>
              {isPayoutDone
                ? "Keputusan Admin: Disetujui · Uang Tunai Sudah Diserahkan"
                : "Keputusan Admin: Disetujui · Menunggu Penyerahan Tunai"}
            </span>
          </div>
          {detail.reviewedAt ? (
            <span className="text-[11px]">
              {formatDateTimeWib(detail.reviewedAt)}
              {detail.reviewerName ? ` · Oleh ${detail.reviewerName}` : ""}
            </span>
          ) : null}
        </div>
        <p className="text-xs">
          {isPayoutDone
            ? `Uang tunai sebesar ${formatRupiah(detail.amount)} telah diserahkan kepada pelanggan${
                detail.payoutCompletedAt
                  ? ` pada ${formatDateTimeWib(detail.payoutCompletedAt)}`
                  : ""
              }${
                detail.payoutCompletedByName
                  ? ` oleh ${detail.payoutCompletedByName}`
                  : ""
              }.`
            : `Persetujuan Admin bersifat final dan tidak dapat dibatalkan. Uang tunai sebesar ${formatRupiah(detail.amount)} wajib menunggu konfirmasi penyerahan oleh Admin atau Kasir aktif. Bila terdapat selisih nominal setelah selesai, gunakan mekanisme Koreksi Nominal.`}
        </p>
        {detail.handoverNotes ? (
          <p className="text-[11px]">
            Catatan Penyerahan Tunai: {detail.handoverNotes}
          </p>
        ) : null}
        {detail.payoutReference ? (
          <p className="text-[11px] font-mono">
            Referensi Arsip: {detail.payoutReference}
          </p>
        ) : null}
        {detail.approvalNotes ? (
          <p className="text-[11px]">Catatan Admin: {detail.approvalNotes}</p>
        ) : null}
      </div>
    );
  };

  return (
    <>
      <DialogHeader className="px-4 py-3.5 sm:px-6 sm:py-4 border-b bg-muted/20 shrink-0 text-left pr-14 sm:pr-16">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <DialogTitle className="text-base sm:text-lg font-bold flex flex-wrap items-center gap-2">
              <RotateCcw className="size-5 text-primary shrink-0" />
              <span className="font-mono tracking-tight">
                {detail.refundNumber} · Order #{detail.orderNumber}
              </span>
              {detail.queueNumber ? (
                <span className="rounded-md bg-primary px-2 py-0.5 font-display text-xs font-bold tabular-nums text-primary-foreground">
                  Antrean {detail.queueNumber}
                </span>
              ) : null}
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed">
              Diajukan oleh {detail.requesterName} (@{detail.requesterUsername}) pada{" "}
              {formatDateTimeWib(detail.createdAt)}
            </DialogDescription>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {(() => {
              const displayStatus = resolveRefundDisplayStatus(detail);
              return (
                <Badge
                  variant="outline"
                  className={`text-[11px] font-semibold ${getDisplayStatusBadgeClass(displayStatus.tone)}`}
                >
                  {displayStatus.label}
                </Badge>
              );
            })()}
            {detail.approvalStatus === "pending_approval" ? (
              <Badge
                variant="outline"
                className={`text-[11px] font-medium ${getApprovalBadgeClass(detail.approvalStatus)}`}
              >
                {APPROVAL_STATUS_LABELS[detail.approvalStatus]}
              </Badge>
            ) : detail.resolutionType === "replacement" &&
              detail.replacementStatus ? (
              <Badge
                variant="outline"
                className="text-[11px] bg-primary/10 text-primary border-primary/30"
              >
                {APPROVAL_STATUS_LABELS[detail.approvalStatus]}
              </Badge>
            ) : detail.approvalStatus === "approved" ? (
              <Badge
                variant="outline"
                className={`text-[11px] ${getApprovalBadgeClass(detail.approvalStatus)}`}
              >
                {APPROVAL_STATUS_LABELS[detail.approvalStatus]}
              </Badge>
            ) : null}
          </div>
        </div>
      </DialogHeader>

      <div
        ref={scrollBodyRef}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-5 pb-8 space-y-5 text-xs"
      >
        {renderAdminDecisionCallout()}

        {/* Ringkasan Informasi Order, Komplain & Pembukuan */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          <div className="rounded-xl border p-4 space-y-2.5 bg-muted/20 h-full">
            <p className="font-bold text-foreground border-b border-border/60 pb-2">
              Informasi Order &amp; Komplain
            </p>
            <dl className="space-y-2 leading-relaxed">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <dt className="text-muted-foreground">Pesanan:</dt>
                <dd className="font-medium text-right text-foreground">
                  <strong className="font-mono">#{detail.orderNumber}</strong>
                  {detail.queueNumber ? ` · Antrean ${detail.queueNumber}` : ""} ·{" "}
                  {detail.orderType === "dine_in"
                    ? detail.tableName
                      ? `Dine-in (Meja ${detail.tableName})`
                      : "Dine-in"
                    : "Takeaway"}
                </dd>
              </div>
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <dt className="text-muted-foreground">
                  Status Pembayaran Order:
                </dt>
                <dd>
                  <strong>
                    {ORDER_PAYMENT_STATUS_LABELS[detail.orderPaymentStatus] ??
                      detail.orderPaymentStatus}
                  </strong>
                </dd>
              </div>
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <dt className="text-muted-foreground">Jenis Pengajuan:</dt>
                <dd>
                  <strong>{REFUND_RESOLUTION_LABELS[detail.resolutionType]}</strong>
                </dd>
              </div>
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <dt className="text-muted-foreground">
                  Metode Pengembalian:
                </dt>
                <dd>
                  <strong>
                    {detail.resolutionType === "replacement"
                      ? "Penggantian Menu (KDS)"
                      : "Tunai (Cash)"}
                  </strong>
                </dd>
              </div>
              {detail.payoutCompletedAt ? (
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <dt className="text-muted-foreground">
                    Diserahkan Tunai Pada:
                  </dt>
                  <dd className="text-right tabular-nums">
                    <strong>{formatDateTimeWib(detail.payoutCompletedAt)}</strong>
                    {detail.payoutCompletedByName
                      ? ` · Oleh ${detail.payoutCompletedByName}`
                      : ""}
                  </dd>
                </div>
              ) : null}
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <dt className="text-muted-foreground">Kategori:</dt>
                <dd className="font-medium text-right text-foreground">
                  {REFUND_REASON_CATEGORY_LABELS[detail.reasonCategory]}
                </dd>
              </div>
              <div className="pt-1 border-t border-border/50 space-y-1">
                <dt className="text-muted-foreground">Alasan:</dt>
                <dd className="text-foreground break-words font-medium">
                  {detail.reason}
                </dd>
              </div>
              <div className="space-y-1">
                <dt className="text-muted-foreground">Kronologi:</dt>
                <dd className="text-foreground break-words">
                  {detail.chronology || "-"}
                </dd>
              </div>
            </dl>
          </div>

          <div className="rounded-xl border p-4 space-y-2.5 bg-muted/20 h-full">
            <p className="font-bold text-foreground border-b border-border/60 pb-2">
              Komponen Pembukuan &amp; Nilai
            </p>
            <div className="flex items-baseline justify-between gap-3 pb-2 border-b border-border/50">
              <span className="font-medium text-muted-foreground">
                Total Pengajuan Refund
              </span>
              <strong className="font-mono text-base tabular-nums text-rose-700 whitespace-nowrap">
                {detail.resolutionType === "replacement"
                  ? "Rp 0 (Replacement)"
                  : formatRupiah(detail.amount)}
              </strong>
            </div>
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="text-muted-foreground">
                  Total Dibayar Order
                </span>
                <span className="font-mono font-semibold tabular-nums whitespace-nowrap">
                  {formatRupiah(detail.orderPaidTotal)}
                </span>
              </div>
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="text-muted-foreground">
                  Total Sudah Direfund (Order)
                </span>
                <span className="font-mono font-semibold tabular-nums whitespace-nowrap">
                  {formatRupiah(detail.orderRefundedTotal)}
                </span>
              </div>
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="text-muted-foreground">
                  Service &amp; Pajak Dikembalikan
                </span>
                <span className="font-mono font-semibold tabular-nums whitespace-nowrap">
                  {formatRupiah(detail.serviceChargeAmount + detail.taxAmount)}
                </span>
              </div>
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="text-muted-foreground">
                  Ref Service + Pajak (Pembukuan)
                </span>
                <span className="font-mono font-semibold tabular-nums whitespace-nowrap">
                  {formatRupiah(
                    detail.referenceServiceChargeAmount + detail.referenceTaxAmount,
                  )}
                </span>
              </div>
              {detail.replacementOrderNumber ? (
                <div className="flex items-baseline justify-between gap-3 pt-1.5 border-t border-border/50 text-xs text-primary">
                  <span className="font-medium">Tiket Replacement KDS</span>
                  <strong className="font-mono tabular-nums whitespace-nowrap">
                    {detail.replacementOrderNumber}
                  </strong>
                </div>
              ) : null}
            </div>
          </div>
        </div>

        {/* Item Breakdown */}
        {detail.items.length > 0 ? (
          <div className="space-y-2">
            <p className="font-bold text-foreground">Item yang Diajukan</p>
            <div className="border rounded-xl overflow-x-auto bg-background">
              <Table>
                <TableHeader>
                  <TableRow className="text-[11px] bg-muted/30 hover:bg-muted/30">
                    <TableHead className="pl-3.5 py-2.5 min-w-[160px]">
                      Menu
                    </TableHead>
                    <TableHead className="py-2.5 text-center whitespace-nowrap">
                      Qty
                    </TableHead>
                    <TableHead className="py-2.5 text-center whitespace-nowrap">
                      Kompensasi
                    </TableHead>
                    <TableHead className="py-2.5 min-w-[150px]">Stok</TableHead>
                    <TableHead className="pr-3.5 py-2.5 text-right whitespace-nowrap">
                      Nominal
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="text-xs">
                  {detail.items.map((it) => (
                    <TableRow key={it.id} className="hover:bg-muted/15">
                      <TableCell className="pl-3.5 py-2.5 whitespace-normal align-top">
                        <p className="font-semibold text-foreground">
                          {it.productName}
                        </p>
                        {it.reason ? (
                          <p className="text-[11px] text-muted-foreground mt-0.5 break-words">
                            Catatan: {it.reason}
                          </p>
                        ) : null}
                      </TableCell>
                      <TableCell className="py-2.5 text-center font-mono tabular-nums whitespace-nowrap align-top">
                        {it.quantity}
                      </TableCell>
                      <TableCell className="py-2.5 text-center whitespace-nowrap align-top">
                        <Badge variant="outline" className="text-[10px]">
                          {it.compensationPercentage}% ({it.compensationSeverity})
                        </Badge>
                      </TableCell>
                      <TableCell className="py-2.5 text-[11px] text-muted-foreground whitespace-normal align-top">
                        {INVENTORY_ACTION_LABELS[it.inventoryAction]}
                      </TableCell>
                      <TableCell className="pr-3.5 py-2.5 text-right font-mono font-bold tabular-nums whitespace-nowrap align-top">
                        {formatRupiah(it.refundAmount)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        ) : null}

        {/* Split Bill Payout Allocations */}
        {detail.allocations.length > 0 ? (
          <div className="space-y-2">
            <p className="font-bold text-foreground flex items-center gap-1.5">
              <Banknote className="size-3.5 text-primary shrink-0" />
              Alokasi Pengembalian Dana Tunai
            </p>
            <div
              className={cn(
                "grid grid-cols-1 gap-2.5",
                detail.allocations.length > 1 ? "sm:grid-cols-2" : "",
              )}
            >
              {detail.allocations.map((al) => (
                <div
                  key={al.id}
                  className="rounded-xl border bg-muted/15 p-3.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="font-bold uppercase tracking-tight text-foreground">
                      {al.payoutMethod === "cash" ? "Tunai" : al.payoutMethod}{" "}
                      <span className="text-muted-foreground font-normal normal-case tracking-normal">
                        (Asal bayar: {al.paymentSource ?? al.paymentMethod ?? "-"})
                      </span>
                    </p>
                    <p className="text-[11px] text-muted-foreground font-mono tabular-nums">
                      {al.payoutCompletedAt
                        ? `Diserahkan ${formatDateTimeWib(al.payoutCompletedAt)}`
                        : "Menunggu penyerahan tunai"}
                    </p>
                  </div>
                  <div className="flex sm:flex-col items-center sm:items-end justify-between gap-1.5 shrink-0 ml-auto">
                    <p className="font-mono text-sm font-bold tabular-nums text-foreground">
                      {formatRupiah(al.amount)}
                    </p>
                    <Badge
                      variant="outline"
                      className={`text-[10px] ${getPayoutBadgeClass(al.payoutStatus)}`}
                    >
                      {PAYOUT_STATUS_LABELS[al.payoutStatus] ?? al.payoutStatus}
                    </Badge>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {/* Bukti Komplain */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-bold text-foreground flex items-center gap-1.5">
              <FileImage className="size-3.5 text-primary shrink-0" />
              Bukti Foto &amp; Video ({detail.evidence.length})
            </p>
            {canUploadEvidence ? (
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border bg-background px-3 py-1.5 text-[11px] font-semibold hover:bg-muted transition-colors">
                <Upload className="size-3.5" />
                Unggah Bukti
                <input
                  type="file"
                  multiple
                  disabled={busy}
                  accept="image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime"
                  className="hidden"
                  onChange={(e) => void handleUploadEvidence(e.target.files)}
                />
              </label>
            ) : null}
          </div>
          {detail.evidence.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">
              Belum ada lampiran bukti foto/video.
            </p>
          ) : (
            <div
              className={cn(
                "grid grid-cols-1 gap-3",
                detail.evidence.length > 1 ? "sm:grid-cols-2" : "",
              )}
            >
              {detail.evidence.map((ev) => (
                <div
                  key={ev.id}
                  className={cn(
                    "rounded-xl border overflow-hidden bg-muted/20 p-2.5 space-y-2",
                    detail.evidence.length === 1 ? "max-w-md" : "",
                  )}
                >
                  {ev.signedUrl ? (
                    ev.evidenceKind === "video" ? (
                      <video
                        src={ev.signedUrl}
                        controls
                        className="w-full max-h-52 rounded-lg bg-black"
                      />
                    ) : (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={ev.signedUrl}
                        alt={ev.fileName}
                        className="w-full max-h-52 object-cover rounded-lg border bg-background"
                      />
                    )
                  ) : null}
                  <div className="flex items-center justify-between gap-2 px-0.5">
                    <p className="text-[11px] font-medium truncate text-foreground">
                      {ev.fileName}
                    </p>
                    {ev.signedUrl ? (
                      <a
                        href={ev.signedUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-primary hover:underline shrink-0"
                      >
                        <ExternalLink className="size-3" />
                        Buka
                      </a>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Riwayat Perubahan Status */}
        <div className="space-y-2.5">
          <p className="font-bold text-foreground flex items-center gap-1.5">
            <History className="size-3.5 text-primary shrink-0" />
            Riwayat Perubahan Status ({detail.statusHistory.length})
          </p>
          {detail.statusHistory.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">
              Belum ada catatan riwayat perubahan status.
            </p>
          ) : (
            <ol className="space-y-3 border-l-2 border-border ml-2.5 pl-4">
              {detail.statusHistory.map((ev) => (
                <li key={ev.id} className="relative">
                  <span
                    className={cn(
                      "absolute -left-[23px] top-1 size-3 rounded-full border-2",
                      getTimelineDotClass(ev.tone),
                    )}
                    aria-hidden="true"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-semibold text-foreground">{ev.title}</p>
                    <span className="text-[11px] text-muted-foreground font-mono tabular-nums">
                      {formatDateTimeWib(ev.occurredAt)}
                    </span>
                  </div>
                  <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed break-words">
                    {ev.description}
                  </p>
                  {ev.actorName ? (
                    <p className="text-[10px] text-muted-foreground mt-0.5">
                      Pelaku: {ev.actorName}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
        </div>

        {/* Riwayat Koreksi */}
        {detail.corrections.length > 0 ? (
          <div className="space-y-1.5">
            <p className="font-bold text-foreground flex items-center gap-1.5">
              <AlertTriangle className="size-3.5 text-amber-700" />
              Catatan Koreksi Audit
            </p>
            {detail.corrections.map((c) => (
              <div
                key={c.id}
                className="rounded-xl border border-amber-300 bg-amber-50/50 p-2.5 text-[11px] space-y-0.5"
              >
                <div className="flex justify-between font-bold">
                  <span className="uppercase">{c.correctionType}</span>
                  <span className="font-mono">
                    Selisih: {c.differenceAmount > 0 ? "+" : ""}
                    {formatRupiah(c.differenceAmount)}
                  </span>
                </div>
                <p>
                  Seharusnya {formatRupiah(c.expectedAmount)} · Aktual{" "}
                  {formatRupiah(c.actualAmount)} · Alasan: {c.reason}
                </p>
              </div>
            ))}
          </div>
        ) : null}

        {/* Form Aksi Kontekstual */}
        {actionMode !== "view" ? (
          <>
            <Separator />
            <div
              ref={actionSectionRef}
              className="rounded-xl border border-primary/30 bg-primary/5 p-4 space-y-3"
            >
              {actionMode === "approve" ? (
                <>
                  <p className="font-bold text-primary">
                    Konfirmasi Persetujuan Admin
                  </p>
                  {detail.resolutionType !== "replacement" ? (
                    <p className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-[11px] text-amber-950 leading-relaxed">
                      Persetujuan akan meneruskan instruksi KDS bila masih ada
                      item aktif di dapur. Uang tunai sebesar{" "}
                      <strong className="font-mono tabular-nums">
                        {formatRupiah(detail.amount)}
                      </strong>{" "}
                      TIDAK langsung dipotong dan wajib dikonfirmasi secara
                      terpisah saat uang tunai diserahkan kepada pelanggan.
                    </p>
                  ) : null}
                  <div className="space-y-1">
                    <Label className="text-[11px]">
                      Catatan Persetujuan (opsional)
                    </Label>
                    <Input
                      value={approvalNotes}
                      onChange={(e) => setApprovalNotes(e.target.value)}
                      placeholder="Catatan internal persetujuan..."
                      className="h-9 text-xs bg-background rounded-xl"
                    />
                  </div>
                </>
              ) : null}

              {actionMode === "handover_cash" ? (
                <div className="space-y-3">
                  <p className="font-bold text-emerald-900 flex items-center gap-1.5">
                    <Banknote className="size-4 text-emerald-700 shrink-0" />
                    Konfirmasi Penyerahan Uang Tunai kepada Pelanggan
                  </p>
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3.5 py-2.5 text-[11px] text-emerald-950 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>Metode Pengembalian</span>
                      <strong className="uppercase">Tunai (Cash)</strong>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>Nominal Uang Diserahkan</span>
                      <strong className="font-mono text-sm tabular-nums">
                        {formatRupiah(detail.amount)}
                      </strong>
                    </div>
                  </div>

                  {isAdmin ? (
                    <div className="space-y-1.5">
                      <Label className="text-[11px] font-semibold">
                        Sumber Kas Pengeluaran Tunai *
                      </Label>
                      <Select
                        value={effectiveHandoverSource}
                        disabled={busy}
                        onValueChange={(value) => {
                          setActionError(null);
                          setHandoverSource(value);
                        }}
                      >
                        <SelectTrigger className="h-9 w-full text-xs bg-background rounded-xl">
                          <SelectValue placeholder="Pilih sumber kas..." />
                        </SelectTrigger>
                        <SelectContent>
                          {ownOpenShifts.map((sh) => (
                            <SelectItem key={sh.id} value={sh.id}>
                              Shift Aktif Saya ({sh.cashierName}) · Kas{" "}
                              {formatRupiah(sh.expectedCash)}
                            </SelectItem>
                          ))}
                          <SelectItem value="out_of_shift">
                            Di luar shift kasir (out_of_shift, Kas Admin pusat)
                          </SelectItem>
                        </SelectContent>
                      </Select>
                      {ownOpenShifts.length === 0 ? (
                        <p className="text-[11px] text-muted-foreground leading-relaxed">
                          Anda tidak memiliki shift terbuka sendiri; pengeluaran
                          menggunakan metode out_of_shift tanpa mengubah saldo
                          laci kasir lain.
                        </p>
                      ) : null}
                    </div>
                  ) : myOpenShift ? (
                    <div className="rounded-lg border bg-background px-3.5 py-2.5 text-[11px] space-y-0.5">
                      <p className="font-semibold text-foreground">
                        Sumber Kas: Shift Aktif Anda ({myOpenShift.cashierName})
                      </p>
                      <p className="text-muted-foreground font-mono tabular-nums">
                        Saldo Kas Laci Tersedia:{" "}
                        {formatRupiah(myOpenShift.expectedCash)}
                      </p>
                    </div>
                  ) : null}

                  {handoverBlockReason ? (
                    <div
                      role="alert"
                      className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-[11px] font-medium text-rose-900"
                    >
                      {handoverBlockReason}
                    </div>
                  ) : null}

                  <div className="space-y-1.5">
                    <Label
                      htmlFor="cash-handover-notes"
                      className="text-[11px] font-semibold"
                    >
                      Catatan Penyerahan Tunai (Opsional)
                    </Label>
                    <Textarea
                      id="cash-handover-notes"
                      value={handoverNotes}
                      disabled={busy}
                      onChange={(e) => {
                        setActionError(null);
                        setHandoverNotes(e.target.value);
                      }}
                      placeholder="Tambahkan keterangan penyerahan uang tunai kepada pelanggan..."
                      maxLength={500}
                      className="text-xs bg-background min-h-[72px] rounded-xl"
                    />
                  </div>
                </div>
              ) : null}

              {actionMode === "correct" ? (
                <div className="space-y-2">
                  <p className="font-bold text-amber-800">
                    Catat Koreksi Selisih Refund (Audit Ledger)
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <Label className="text-[11px]">Nominal Seharusnya</Label>
                      <Input
                        type="number"
                        value={expectedAmt}
                        onChange={(e) => setExpectedAmt(e.target.value)}
                        className="h-8 text-xs font-mono bg-background"
                      />
                    </div>
                    <div>
                      <Label className="text-[11px]">
                        Nominal Aktual Terbayar
                      </Label>
                      <Input
                        type="number"
                        value={actualAmt}
                        onChange={(e) => setActualAmt(e.target.value)}
                        className="h-8 text-xs font-mono bg-background"
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="create-supp"
                      checked={createSupp}
                      onCheckedChange={(v) => setCreateSupp(Boolean(v))}
                    />
                    <label htmlFor="create-supp" className="text-xs cursor-pointer">
                      Jika kurang bayar (under_refund), buat refund tambahan sekarang
                    </label>
                  </div>
                  {createSupp ? (
                    <p className="rounded-lg border bg-background px-3 py-2 text-[11px] text-muted-foreground">
                      Metode Refund Tambahan: <strong className="text-foreground">Tunai (Cash)</strong>.
                      Setelah dicatat, konfirmasi penyerahan uang tunai
                      dilakukan melalui langkah serah terima terpisah.
                    </p>
                  ) : null}
                  <div>
                    <Label className="text-[11px]">Alasan Koreksi *</Label>
                    <Textarea
                      value={reasonInput}
                      onChange={(e) => setReasonInput(e.target.value)}
                      placeholder="Jelaskan selisih nominal..."
                      className="text-xs bg-background min-h-[60px]"
                    />
                  </div>
                </div>
              ) : null}

              {actionMode === "reject" ||
              actionMode === "cancel" ||
              actionMode === "request_evidence" ? (
                <div className="space-y-1">
                  <Label className="text-[11px] font-bold">
                    {actionMode === "reject"
                      ? "Alasan Penolakan Wajib *"
                      : actionMode === "cancel"
                        ? "Alasan Pembatalan Wajib *"
                        : "Pesan Permintaan Bukti Tambahan *"}
                  </Label>
                  <Textarea
                    value={reasonInput}
                    onChange={(e) => setReasonInput(e.target.value)}
                    placeholder="Masukkan keterangan minimal 3 karakter..."
                    className="text-xs bg-background min-h-[60px]"
                  />
                </div>
              ) : null}

              {actionError ? (
                <div
                  role="alert"
                  className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-[11px] font-medium text-rose-900 flex items-start gap-2"
                >
                  <AlertTriangle className="size-3.5 shrink-0 text-rose-700 mt-0.5" />
                  <span>{actionError}</span>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>
                  {busy
                    ? "Sedang memproses ke database..."
                    : "Periksa kembali data di atas, lalu tekan tombol konfirmasi di footer."}
                </span>
              </div>
            </div>
          </>
        ) : null}
      </div>

      <DialogFooter className="mx-0 mb-0 px-4 py-3 sm:px-6 sm:py-3.5 border-t bg-muted/20 shrink-0 flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {actionMode !== "view" ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setActionError(null);
                  setActionMode("view");
                }}
                className="h-9 rounded-xl text-xs"
              >
                Batal Aksi
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={
                  busy ||
                  (actionMode === "handover_cash" &&
                    Boolean(handoverBlockReason))
                }
                onClick={() => void runAction()}
                className="h-9 rounded-xl text-xs gap-1.5 bg-emerald-700 hover:bg-emerald-800 text-white"
              >
                {busy ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : actionMode === "handover_cash" ? (
                  <Banknote className="size-3.5" />
                ) : null}
                {busy
                  ? actionMode === "handover_cash"
                    ? "Memproses Penyerahan..."
                    : "Menyimpan..."
                  : actionMode === "handover_cash"
                    ? "Konfirmasi Uang Sudah Diserahkan"
                    : "Simpan Keputusan"}
              </Button>
            </>
          ) : (
            <>
              {isAdmin && detail.approvalStatus === "pending_approval" ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => openActionMode("approve")}
                    className="h-9 rounded-xl text-xs gap-1.5 bg-emerald-700 hover:bg-emerald-800 text-white"
                  >
                    <ShieldCheck className="size-3.5" />
                    Setujui
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() => openActionMode("reject")}
                    className="h-9 rounded-xl text-xs gap-1.5"
                  >
                    <XCircle className="size-3.5" />
                    Tolak
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => openActionMode("request_evidence")}
                    className="h-9 rounded-xl text-xs gap-1.5"
                  >
                    <FileWarning className="size-3.5" />
                    Minta Bukti
                  </Button>
                </>
              ) : null}

              {canConfirmCashHandover ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => openActionMode("handover_cash")}
                  className="h-9 rounded-xl text-xs gap-1.5 bg-emerald-700 hover:bg-emerald-800 text-white"
                >
                  <Banknote className="size-3.5" />
                  Konfirmasi Penyerahan Tunai
                </Button>
              ) : null}

              {isAdmin &&
              detail.approvalStatus === "approved" &&
              detail.payoutStatus === "completed" &&
              detail.resolutionType !== "replacement" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => openActionMode("correct")}
                  className="h-9 rounded-xl text-xs gap-1.5"
                >
                  <Wrench className="size-3.5" />
                  Koreksi Nominal
                </Button>
              ) : null}

              {canKasirCancelOwn || canAdminCancel ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => openActionMode("cancel")}
                  className="h-9 rounded-xl text-xs gap-1.5 text-destructive border-destructive/30"
                >
                  <Ban className="size-3.5" />
                  Batalkan Pengajuan
                </Button>
              ) : null}
            </>
          )}
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={onClose}
          className="h-9 rounded-xl text-xs w-full sm:w-auto"
        >
          Tutup
        </Button>
      </DialogFooter>
    </>
  );
}
