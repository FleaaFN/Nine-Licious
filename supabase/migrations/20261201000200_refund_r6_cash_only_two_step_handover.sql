-- =============================================================================
-- NINE LICIOUS POS — REFUND SYSTEM MIGRATION R6: CASH-ONLY & TWO-STEP HANDOVER
-- File: supabase/migrations/20261201000200_refund_r6_cash_only_two_step_handover.sql
--
-- PRASYARAT: Migrations R1-R5 (termasuk 20261126000500_refund_r5_atomic_refund_engine.sql)
--            dan F5/shift sudah tersedia.
--
-- TUJUAN KEBIJAKAN BARU:
-- 1. Seluruh refund uang (full_refund / partial_refund) WAJIB dilakukan secara TUNAI (cash),
--    baik pesanan awal dibayar Tunai, Midtrans, maupun Split Bill. Midtrans hanya untuk
--    menerima pembayaran pelanggan dan tidak dipakai untuk pencairan refund.
-- 2. Memisahkan tahap Persetujuan Admin (approval) dari Penyerahan Uang Tunai:
--    - Saat Admin menyetujui refund uang: approval_status = 'approved',
--      payout_status = 'pending', status = 'pending', refund_method = 'cash',
--      payout_method = 'cash' (MENUNGGU penyerahan uang tunai).
--    - Tindakan KDS & stok saat Admin menyetujui:
--        * queued    : batalkan item/tiket dari antrean dapur; JANGAN auto-restock.
--        * preparing : kirim notifikasi pembatalan ke dapur & catat waste bila ada.
--        * ready     : kirim notifikasi ke dapur; JANGAN restock otomatis.
-- 3. Menambah kolom `payout_completed_by` (petugas penyerah uang tunai) dan RPC
--    `confirm_cash_refund_handover_atomic` yang dapat dijalankan Admin (hanya melalui
--    shift aktif miliknya sendiri atau metode `out_of_shift`) atau Kasir aktif
--    (hanya melalui shift aktif miliknya sendiri), dengan pencegahan konfirmasi ganda
--    dan idempotency.
-- 4. Menutup total jalur bypass refund lama (`process_order_refund_atomic`,
--    `complete_refund_manual_fallback_atomic`, `confirm_midtrans_refund_atomic`,
--    `mark_midtrans_refund_processing_atomic`) serta mengunci koreksi supplemental
--    (`record_refund_correction_atomic`) ke metode tunai 2 tahap.
-- 5. Tidak mengubah/menghapus riwayat refund historis maupun kolom arsip lama.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. PERLUASAN SKEMA ADDITIVE: KOLOM PETUGAS PENYERAH UANG TUNAI
-- -----------------------------------------------------------------------------
alter table public.refunds
  add column if not exists payout_completed_by uuid
    references public.profiles (id) on delete set null;

comment on column public.refunds.payout_completed_by is
  'ID petugas (admin atau kasir aktif) yang menyerahkan uang tunai refund kepada pelanggan.';

create index if not exists refunds_payout_completed_by_idx
  on public.refunds (payout_completed_by)
  where (payout_completed_by is not null);


-- -----------------------------------------------------------------------------
-- 1B. HIGH-01: KECUALIKAN ORDER / ITEM REPLACEMENT DARI KEWAJIBAN SHIFT AKTIF
--     Saat Admin menyetujui Replacement (tanpa harus membuka shift kasir),
--     execute_order_replacement_internal menyisipkan orders (order_kind = 'replacement')
--     dan order_items terkait dengan nominal Rp 0. Serialisasi NEW ke jsonb wajib
--     dipakai karena fungsi trigger ini terpasang lintas 3 tabel (dining_sessions,
--     orders, order_items). Pesanan POS biasa & dining_sessions tetap wajib
--     memiliki shift kasir aktif, dan non-admin tidak dapat memalsukan order replacement.
-- -----------------------------------------------------------------------------
create or replace function public.assert_active_cashier_shift_for_order_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid;
  v_shift_id uuid;
  v_row_json jsonb;
  v_is_valid_replacement boolean := false;
begin
  v_actor_id := auth.uid();

  -- Lewati bila dijalankan dari service_role internal / webhook / maintenance (auth.uid() IS NULL)
  if v_actor_id is null then
    return new;
  end if;

  v_row_json := pg_catalog.to_jsonb(new);

  if tg_table_name = 'orders'
     and coalesce(v_row_json ->> 'order_kind', 'standard') = 'replacement'
     and nullif(v_row_json ->> 'parent_order_id', '') is not null
     and coalesce((v_row_json ->> 'grand_total')::integer, 0) = 0
     and coalesce((v_row_json ->> 'paid_total')::integer, 0) = 0 then
    select exists (
      select 1
      from public.refunds r
      join public.profiles p on p.id = v_actor_id
      where r.order_id = (v_row_json ->> 'parent_order_id')::uuid
        and r.resolution_type = 'replacement'
        and r.approval_status = 'approved'
        and p.is_active = true
        and p.role = 'admin'
    ) into v_is_valid_replacement;

    if v_is_valid_replacement then
      return new;
    end if;
  elsif tg_table_name = 'order_items'
     and nullif(v_row_json ->> 'order_id', '') is not null then
    select exists (
      select 1
      from public.orders o
      join public.refunds r on r.order_id = o.parent_order_id
      join public.profiles p on p.id = v_actor_id
      where o.id = (v_row_json ->> 'order_id')::uuid
        and o.order_kind = 'replacement'
        and o.parent_order_id is not null
        and r.resolution_type = 'replacement'
        and r.approval_status = 'approved'
        and p.is_active = true
        and p.role = 'admin'
    ) into v_is_valid_replacement;

    if v_is_valid_replacement then
      return new;
    end if;
  end if;

  select s.id
  into v_shift_id
  from public.shifts s
  where s.cashier_id = v_actor_id
    and s.status = 'open'
    and s.closed_at is null
  limit 1;

  if not found then
    raise exception 'SHIFT_NOT_OPEN: Shift kasir belum dibuka atau sudah ditutup. Buka shift terlebih dahulu sebelum membuat atau menambah pesanan.';
  end if;

  return new;
end;
$$;

revoke all on function public.assert_active_cashier_shift_for_order_mutation() from public, anon, authenticated, service_role;


-- -----------------------------------------------------------------------------
-- 2. PERBARUI execute_refund_approval_internal:
--    - Monetary refund dipaksa payout_method = 'cash' & payout_status = 'pending'
--      (TIDAK langsung completed, TIDAK memotong shift/kas saat approval).
--    - Tindakan KDS & stok dijalankan saat Admin menyetujui tanpa auto-restock.
--    - Replacement menu Rp 0 tetap mengikuti alur R2/R5 sebelumnya.
-- -----------------------------------------------------------------------------
create or replace function public.execute_refund_approval_internal(
  p_refund_id uuid,
  p_admin_id uuid,
  p_admin_role text,
  p_payout_allocations jsonb default null,
  p_shift_id uuid default null,
  p_approval_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_pre_refund record;
  v_refund record;
  v_order record;
  v_now timestamptz := pg_catalog.now();
  v_replacement_res jsonb;

  v_alloc_elem jsonb;
  v_pay_id uuid;
  v_pay_rec record;
  v_alloc_amount integer;
  v_alloc_sum integer := 0;
  v_payment_refunded_so_far integer := 0;
  v_payment_remaining integer := 0;

  v_kitchen_notified_at timestamptz := null;
  v_clear_queued_ticket boolean := false;

  v_item_rec record;
  v_eff_kds text;
  v_kds_action text;
  v_req_ing record;
  v_ing record;
  v_stock_before numeric(12, 3);
  v_stock_after numeric(12, 3);
begin
  if p_shift_id is not null then
    raise exception 'Parameter p_shift_id tidak digunakan saat persetujuan refund; pilih shift aktif saat konfirmasi penyerahan uang tunai.';
  end if;

  select id, order_id
  into v_pre_refund
  from public.refunds
  where id = p_refund_id;

  if not found then
    raise exception 'Data refund tidak ditemukan.';
  end if;

  -- Lock kanonikal: L3 (orders) -> L6 (payments) -> L7 (refunds)
  select * into v_order
  from public.orders
  where id = v_pre_refund.order_id
  for update;

  perform 1 from public.payments where order_id = v_order.id order by id asc for update;

  select * into v_refund
  from public.refunds
  where id = p_refund_id
  for update;

  if not found then
    raise exception 'Data refund tidak ditemukan.';
  end if;

  if v_refund.approval_status <> 'pending_approval' then
    raise exception 'Hanya pengajuan berstatus pending_approval yang dapat disetujui (status: %).', v_refund.approval_status;
  end if;

  if v_order.status in ('cancelled', 'refunded') then
    raise exception 'Pesanan sudah berstatus % dan tidak dapat disetujui untuk refund.', v_order.status;
  end if;

  -- Catat keputusan persetujuan Admin terpisah di audit_logs (termasuk self-approval Admin)
  update public.refunds
  set
    approval_status = 'approved',
    reviewed_by = p_admin_id,
    reviewed_at = v_now,
    approved_by = p_admin_id,
    approved_at = v_now,
    metadata = coalesce(metadata, '{}'::jsonb) || pg_catalog.jsonb_build_object(
      'approval_notes', nullif(pg_catalog.btrim(coalesce(p_approval_notes, '')), ''),
      'approved_by_role', p_admin_role,
      'previous_kds_status', v_order.kds_status
    ),
    updated_at = v_now
  where id = p_refund_id;

  insert into public.audit_logs (
    action,
    user_id,
    entity,
    entity_id,
    details
  ) values (
    'order.refund_approved',
    p_admin_id,
    'refund',
    p_refund_id::text,
    pg_catalog.jsonb_build_object(
      'refund_id', p_refund_id,
      'refund_number', v_refund.refund_number,
      'order_id', v_order.id,
      'order_number', v_order.order_number,
      'resolution_type', v_refund.resolution_type,
      'payout_policy', 'cash_two_step_handover',
      'amount', v_refund.amount,
      'requested_by', v_refund.requested_by,
      'approved_by', p_admin_id,
      'is_self_approval', (v_refund.requested_by = p_admin_id)
    )
  );

  -- CABANG 1: REPLACEMENT MENU (Rp 0 — tetap mengikuti R2/R5)
  if v_refund.resolution_type = 'replacement' then
    v_replacement_res := public.execute_order_replacement_internal(p_refund_id, p_admin_id, p_admin_role);

    update public.refunds
    set
      refund_method = 'none',
      payout_status = 'not_required',
      payout_method = 'none',
      payout_completed_at = v_now,
      payout_completed_by = p_admin_id,
      kitchen_notified_at = v_now,
      status = 'completed',
      updated_at = v_now
    where id = p_refund_id;

    if v_refund.requested_by <> p_admin_id then
      perform public.notify_user_internal(
        v_refund.requested_by,
        'refund_approved',
        'Pengajuan Replacement Disetujui',
        pg_catalog.format('Pengajuan penggantian menu untuk pesanan #%s telah disetujui dan dikirim ke dapur.', v_order.order_number),
        'refund',
        p_refund_id::text,
        v_replacement_res
      );
    end if;

    return pg_catalog.jsonb_build_object(
      'refund_id', p_refund_id,
      'refund_number', v_refund.refund_number,
      'order_id', v_order.id,
      'resolution_type', v_refund.resolution_type,
      'approval_status', 'approved',
      'payout_status', 'not_required',
      'status', 'completed',
      'amount', 0,
      'replacement', v_replacement_res
    );
  end if;

  -- CABANG 2: FULL / PARTIAL REFUND (SEMUA WAJIB TUNAI & MENUNGGU PENYERAHAN)
  -- Bentuk alokasi per pembayaran asli untuk kontrol batas Split Bill, tetapi seluruh
  -- metode pencairan ditetapkan sebagai 'cash' dengan status 'pending'.
  if p_payout_allocations is not null
     and pg_catalog.jsonb_typeof(p_payout_allocations) = 'array'
     and pg_catalog.jsonb_array_length(p_payout_allocations) > 0 then
    for v_alloc_elem in select * from pg_catalog.jsonb_array_elements(p_payout_allocations) loop
      begin
        v_pay_id := (v_alloc_elem ->> 'payment_id')::uuid;
      exception when others then
        raise exception 'ID pembayaran pada alokasi Split Bill tidak valid.';
      end;

      v_alloc_amount := coalesce((v_alloc_elem ->> 'amount')::integer, 0);
      if v_alloc_amount <= 0 then
        raise exception 'Nominal alokasi payout per payment harus lebih dari Rp 0.';
      end if;

      select * into v_pay_rec
      from public.payments
      where id = v_pay_id
        and order_id = v_order.id
      for update;

      if not found or v_pay_rec.payment_status <> 'success' then
        raise exception 'Pembayaran % tidak ditemukan atau sudah tidak aktif.', v_pay_id;
      end if;

      select coalesce(sum(a.amount), 0)::integer into v_payment_refunded_so_far
      from public.refund_payout_allocations a
      join public.refunds r2 on r2.id = a.refund_id
      where a.payment_id = v_pay_id
        and a.refund_id <> p_refund_id
        and a.payout_status in ('pending', 'processing', 'completed', 'reconciliation_required')
        and r2.approval_status not in ('rejected', 'cancelled');

      v_payment_refunded_so_far := v_payment_refunded_so_far + coalesce((
        select sum(r2.amount)
        from public.refunds r2
        where r2.payment_id = v_pay_id
          and r2.id <> p_refund_id
          and r2.status in ('completed', 'pending')
          and r2.approval_status not in ('rejected', 'cancelled')
          and not exists (select 1 from public.refund_payout_allocations ax where ax.refund_id = r2.id)
      ), 0);

      v_payment_remaining := v_pay_rec.amount - v_payment_refunded_so_far;
      if v_alloc_amount > v_payment_remaining then
        raise exception 'Alokasi refund (Rp %) melebihi sisa refundable pada pembayaran % (Rp %).',
          v_alloc_amount, v_pay_id, greatest(0, v_payment_remaining);
      end if;

      insert into public.refund_payout_allocations (
        refund_id,
        order_id,
        payment_id,
        payout_method,
        amount,
        payout_status
      ) values (
        p_refund_id,
        v_order.id,
        v_pay_id,
        'cash',
        v_alloc_amount,
        'pending'
      );

      v_alloc_sum := v_alloc_sum + v_alloc_amount;
    end loop;

    if v_alloc_sum <> v_refund.amount then
      raise exception 'Total alokasi pembayaran Split Bill (Rp %) harus sama persis dengan total refund (Rp %).',
        v_alloc_sum, v_refund.amount;
    end if;

  elsif v_refund.payment_id is not null then
    select * into v_pay_rec
    from public.payments
    where id = v_refund.payment_id and order_id = v_order.id
    for update;

    if not found or v_pay_rec.payment_status <> 'success' then
      raise exception 'Pembayaran target tidak ditemukan atau sudah tidak berstatus success.';
    end if;

    select coalesce(sum(a.amount), 0)::integer into v_payment_refunded_so_far
    from public.refund_payout_allocations a
    join public.refunds r2 on r2.id = a.refund_id
    where a.payment_id = v_pay_rec.id
      and a.refund_id <> p_refund_id
      and a.payout_status in ('pending', 'processing', 'completed', 'reconciliation_required')
      and r2.approval_status not in ('rejected', 'cancelled');

    v_payment_refunded_so_far := v_payment_refunded_so_far + coalesce((
      select sum(r2.amount)
      from public.refunds r2
      where r2.payment_id = v_pay_rec.id
        and r2.id <> p_refund_id
        and r2.status in ('completed', 'pending')
        and r2.approval_status not in ('rejected', 'cancelled')
        and not exists (select 1 from public.refund_payout_allocations ax where ax.refund_id = r2.id)
    ), 0);

    v_payment_remaining := v_pay_rec.amount - v_payment_refunded_so_far;
    if v_refund.amount > v_payment_remaining then
      raise exception 'Nominal refund (Rp %) melebihi sisa refundable pada pembayaran % (Rp %).',
        v_refund.amount, v_pay_rec.id, greatest(0, v_payment_remaining);
    end if;

    insert into public.refund_payout_allocations (
      refund_id,
      order_id,
      payment_id,
      payout_method,
      amount,
      payout_status
    ) values (
      p_refund_id,
      v_order.id,
      v_pay_rec.id,
      'cash',
      v_refund.amount,
      'pending'
    );
  else
    declare
      v_needed integer := v_refund.amount;
    begin
      for v_pay_rec in
        select *
        from public.payments
        where order_id = v_order.id
          and payment_status = 'success'
        order by created_at asc, id asc
        for update
      loop
        exit when v_needed <= 0;

        select coalesce(sum(a.amount), 0)::integer into v_payment_refunded_so_far
        from public.refund_payout_allocations a
        join public.refunds r2 on r2.id = a.refund_id
        where a.payment_id = v_pay_rec.id
          and a.refund_id <> p_refund_id
          and a.payout_status in ('pending', 'processing', 'completed', 'reconciliation_required')
          and r2.approval_status not in ('rejected', 'cancelled');

        v_payment_refunded_so_far := v_payment_refunded_so_far + coalesce((
          select sum(r2.amount)
          from public.refunds r2
          where r2.payment_id = v_pay_rec.id
            and r2.id <> p_refund_id
            and r2.status in ('completed', 'pending')
            and r2.approval_status not in ('rejected', 'cancelled')
            and not exists (select 1 from public.refund_payout_allocations ax where ax.refund_id = r2.id)
        ), 0);

        v_payment_remaining := v_pay_rec.amount - v_payment_refunded_so_far;
        if v_payment_remaining <= 0 then
          continue;
        end if;

        v_alloc_amount := least(v_needed, v_payment_remaining);

        insert into public.refund_payout_allocations (
          refund_id,
          order_id,
          payment_id,
          payout_method,
          amount,
          payout_status
        ) values (
          p_refund_id,
          v_order.id,
          v_pay_rec.id,
          'cash',
          v_alloc_amount,
          'pending'
        );

        v_needed := v_needed - v_alloc_amount;
      end loop;

      if v_needed > 0 then
        raise exception 'Sisa pembayaran asli tidak mencukupi untuk alokasi refund (kurang Rp %).', v_needed;
      end if;
    end;
  end if;

  -- TINDAKAN OPERASIONAL KDS & STOK SAAT ADMIN MENYETUJUI REFUND (Keputusan #3):
  -- - queued    : batalkan item / tiket antrean dapur; jangan restock otomatis.
  -- - preparing : kirim alert pembatalan ke dapur dan catat waste bila makanan dibuat.
  -- - ready     : kirim alert ke dapur; jangan kembalikan stok otomatis.
  for v_item_rec in
    select
      ri.id as refund_item_id,
      ri.order_item_id,
      ri.quantity,
      ri.product_name_snapshot,
      ri.inventory_action,
      ri.kds_status_snapshot,
      oi.product_id
    from public.refund_items ri
    join public.order_items oi on oi.id = ri.order_item_id
    where ri.refund_id = p_refund_id
    order by ri.created_at asc
  loop
    v_eff_kds := coalesce(v_item_rec.kds_status_snapshot, v_order.kds_status);

    if v_eff_kds in ('queued', 'preparing', 'ready') then
      v_kds_action := case v_eff_kds
        when 'queued' then 'cancel_ticket_or_item'
        when 'preparing' then 'stop_preparation_if_possible'
        else 'already_ready_no_action'
      end;

      insert into public.kds_item_cancellations (
        order_id,
        order_item_id,
        refund_id,
        order_number,
        queue_number,
        product_name,
        cancelled_quantity,
        kds_status_at_refund,
        kitchen_action,
        reason
      ) values (
        v_order.id,
        v_item_rec.order_item_id,
        p_refund_id,
        v_order.order_number,
        v_order.queue_number,
        v_item_rec.product_name_snapshot,
        v_item_rec.quantity,
        v_eff_kds,
        v_kds_action,
        pg_catalog.btrim(v_refund.reason)
      )
      on conflict (refund_id, order_item_id) do nothing;

      v_kitchen_notified_at := v_now;
      if v_eff_kds = 'queued' and v_refund.resolution_type = 'full_refund' then
        v_clear_queued_ticket := true;
      end if;
    end if;

    -- Keputusan #3:
    -- * Preparing/Ready: hanya boleh mencatat waste sesuai kondisi; DILARANG restock otomatis/langsung.
    -- * Queued: tidak ada restock otomatis saat approval; restock hanya terjadi bila explicitly dipilih
    --   secara sadar saat pengajuan (bukan default).
    if v_item_rec.inventory_action = 'waste'
       or (v_item_rec.inventory_action = 'restock' and coalesce(v_eff_kds, '') = 'queued') then
      for v_req_ing in
        select
          rec.ingredient_id,
          pg_catalog.round((rec.quantity_required * v_item_rec.quantity)::numeric, 3) as qty_ing
        from public.recipes rec
        where rec.product_id = v_item_rec.product_id
        order by rec.ingredient_id asc
      loop
        if v_req_ing.qty_ing <= 0 then
          continue;
        end if;

        select id, current_stock into v_ing
        from public.ingredients
        where id = v_req_ing.ingredient_id
        for update;

        if not found then
          continue;
        end if;

        v_stock_before := v_ing.current_stock;

        if v_item_rec.inventory_action = 'restock' then
          perform pg_catalog.set_config('nine_licious.allow_stock_mutation', 'on', true);
          v_stock_after := v_stock_before + v_req_ing.qty_ing;

          update public.ingredients
          set current_stock = v_stock_after, updated_at = v_now
          where id = v_ing.id;

          insert into public.stock_movements (
            ingredient_id,
            movement_type,
            quantity_delta,
            wasted_quantity,
            stock_before,
            stock_after,
            order_id,
            refund_id,
            order_item_id,
            reason,
            created_by,
            created_at
          ) values (
            v_ing.id,
            'refund_restock',
            v_req_ing.qty_ing,
            0,
            v_stock_before,
            v_stock_after,
            v_order.id,
            p_refund_id,
            v_item_rec.order_item_id,
            pg_catalog.format('Restock manual item antrean refund #%s (%s x%s)', v_order.order_number, v_item_rec.product_name_snapshot, v_item_rec.quantity),
            p_admin_id,
            v_now
          )
          on conflict (refund_id, order_item_id, ingredient_id)
            where (movement_type = 'refund_restock' and refund_id is not null and order_item_id is not null)
          do nothing;
        else
          insert into public.stock_movements (
            ingredient_id,
            movement_type,
            quantity_delta,
            wasted_quantity,
            stock_before,
            stock_after,
            order_id,
            refund_id,
            order_item_id,
            reason,
            created_by,
            created_at
          ) values (
            v_ing.id,
            'waste',
            0,
            v_req_ing.qty_ing,
            v_stock_before,
            v_stock_before,
            v_order.id,
            p_refund_id,
            v_item_rec.order_item_id,
            pg_catalog.format('Waste komplain/refund pesanan #%s (%s x%s)', v_order.order_number, v_item_rec.product_name_snapshot, v_item_rec.quantity),
            p_admin_id,
            v_now
          )
          on conflict (refund_id, order_item_id, ingredient_id)
            where (movement_type = 'waste' and refund_id is not null and order_item_id is not null)
          do nothing;
        end if;
      end loop;
    end if;
  end loop;

  -- Jika seluruh pesanan masih berstatus queued pada full_refund, keluarkan dari antrean KDS
  if v_clear_queued_ticket and v_order.kds_status = 'queued' then
    update public.orders
    set
      kds_status = null,
      updated_at = v_now
    where id = v_order.id;
  end if;

  if v_kitchen_notified_at is not null then
    perform public.notify_role_users_internal(
      array['kitchen'],
      'kds_item_cancelled',
      'Pemberitahuan Pembatalan / Komplain Item',
      pg_catalog.format('Periksa papan KDS: ada pembatalan item pada pesanan #%s (%s).', v_order.order_number, pg_catalog.btrim(v_refund.reason)),
      'order',
      v_order.id::text,
      pg_catalog.jsonb_build_object(
        'order_id', v_order.id,
        'order_number', v_order.order_number,
        'queue_number', v_order.queue_number
      ),
      null
    );
  end if;

  -- Status pencairan TUNAI menunggu penyerahan fisik kepada pelanggan (`pending`)
  update public.refunds
  set
    refund_method = 'cash',
    payout_method = 'cash',
    payout_status = 'pending',
    status = 'pending',
    payout_completed_at = null,
    payout_completed_by = null,
    shift_id = null,
    kitchen_notified_at = coalesce(kitchen_notified_at, v_kitchen_notified_at),
    updated_at = v_now
  where id = p_refund_id;

  if v_refund.requested_by <> p_admin_id then
    perform public.notify_user_internal(
      v_refund.requested_by,
      'refund_approved',
      'Refund Disetujui - Menunggu Penyerahan Tunai',
      pg_catalog.format(
        'Pengajuan refund %s untuk pesanan #%s sebesar Rp %s disetujui Admin. Serahkan uang tunai lalu konfirmasi penyerahan.',
        v_refund.refund_number,
        v_order.order_number,
        v_refund.amount
      ),
      'refund',
      p_refund_id::text,
      pg_catalog.jsonb_build_object(
        'refund_number', v_refund.refund_number,
        'order_number', v_order.order_number,
        'payout_method', 'cash',
        'payout_status', 'pending'
      )
    );
  end if;

  return pg_catalog.jsonb_build_object(
    'refund_id', p_refund_id,
    'refund_number', v_refund.refund_number,
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'approval_status', 'approved',
    'payout_status', 'pending',
    'payout_method', 'cash',
    'refund_method', 'cash',
    'status', 'pending',
    'amount', v_refund.amount,
    'refunded_total', coalesce(v_order.refunded_total, 0)
  );
end;
$$;

revoke all on function public.execute_refund_approval_internal(uuid, uuid, text, jsonb, uuid, text) from public, anon, authenticated, service_role;


-- -----------------------------------------------------------------------------
-- 3. PERBARUI request_order_refund_atomic:
--    - Semua refund uang menggunakan metode 'cash'.
--    - Tidak melakukan auto-restock hanya karena refund diajukan/disetujui.
-- -----------------------------------------------------------------------------
create or replace function public.request_order_refund_atomic(
  p_order_id uuid,
  p_resolution_type text,
  p_reason_category text,
  p_reason text,
  p_chronology text,
  p_items jsonb default '[]'::jsonb,
  p_preferred_payout_method text default null,
  p_payment_id uuid default null,
  p_receipt_verified boolean default true,
  p_duplicate_payment_amount integer default null,
  p_auto_approve boolean default false,
  p_payout_allocations jsonb default null,
  p_shift_id uuid default null,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_user_role text;
  v_is_active boolean;
  v_username text;
  v_full_name text;

  v_existing_refund record;
  v_pre_order record;
  v_order record;
  v_breakdown jsonb;
  v_calc_amount integer := 0;
  v_refund_id uuid;
  v_refund_number text;
  v_legacy_refund_type text;
  v_legacy_method text;
  v_now timestamptz := pg_catalog.now();
  v_item_el jsonb;
  v_item_id uuid;
  v_kds_snap text;
  v_inv_act text;
  v_table_name text := null;
  v_approval_result jsonb;
  v_clean_pref text;
  v_target_pay record;
  v_pay_refunded integer := 0;
  v_pay_remaining integer := 0;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Sesi pengguna tidak valid.';
  end if;

  select role, is_active, username, full_name
  into v_user_role, v_is_active, v_username, v_full_name
  from public.profiles
  where id = v_user_id;

  if not found or v_is_active is distinct from true or coalesce(v_user_role, '') not in ('admin', 'kasir') then
    raise exception 'Hanya admin atau kasir aktif yang berhak mengajukan refund.';
  end if;

  if p_auto_approve = true and v_user_role <> 'admin' then
    raise exception 'Hanya admin yang dapat mengajukan sekaligus menyetujui refund.';
  end if;

  if p_shift_id is not null then
    raise exception 'Parameter p_shift_id tidak digunakan saat pengajuan refund; pilih shift aktif saat konfirmasi penyerahan uang tunai.';
  end if;

  v_clean_pref := pg_catalog.lower(nullif(pg_catalog.btrim(coalesce(p_preferred_payout_method, '')), ''));
  if v_clean_pref is not null then
    if p_resolution_type = 'replacement' and v_clean_pref <> 'none' then
      raise exception 'Pengajuan replacement menu tidak menggunakan metode pencairan dana (%).', v_clean_pref;
    elsif p_resolution_type <> 'replacement' and v_clean_pref <> 'cash' then
      raise exception 'Seluruh pengajuan refund uang wajib menggunakan metode tunai (cash), bukan "%".', v_clean_pref;
    end if;
  end if;

  if p_order_id is null then
    raise exception 'ID pesanan wajib diisi.';
  end if;

  if p_resolution_type not in ('full_refund', 'partial_refund', 'replacement') then
    raise exception 'Jenis penyelesaian komplain tidak valid: %.', p_resolution_type;
  end if;

  if p_reason_category not in ('stock_unavailable', 'wrong_order', 'missing_item', 'food_quality', 'long_waiting_time', 'payment_issue', 'other') then
    raise exception 'Kategori alasan refund tidak valid: %.', p_reason_category;
  end if;

  if p_reason is null or pg_catalog.char_length(pg_catalog.btrim(p_reason)) < 3 then
    raise exception 'Alasan refund wajib diisi minimal 3 karakter.';
  end if;

  if p_chronology is null or pg_catalog.char_length(pg_catalog.btrim(p_chronology)) < 5 then
    raise exception 'Kronologi komplain pelanggan wajib diisi minimal 5 karakter.';
  end if;

  if coalesce(p_receipt_verified, false) is distinct from true then
    raise exception 'Verifikasi struk fisik atau digital Nine Licious wajib dilakukan sebelum mengajukan refund.';
  end if;

  if p_idempotency_key is null or pg_catalog.char_length(pg_catalog.btrim(p_idempotency_key)) < 8 then
    raise exception 'Kunci idempotensi wajib diisi (minimal 8 karakter).';
  end if;

  select * into v_existing_refund
  from public.refunds
  where idempotency_key = pg_catalog.btrim(p_idempotency_key);

  if found then
    if v_existing_refund.order_id <> p_order_id
       or v_existing_refund.resolution_type <> p_resolution_type
       or v_existing_refund.reason_category <> p_reason_category then
      raise exception 'Konflik Idempotensi: Kunci "%" telah dipakai untuk pengajuan berbeda.', pg_catalog.btrim(p_idempotency_key);
    end if;

    return pg_catalog.jsonb_build_object(
      'refund_id', v_existing_refund.id,
      'refund_number', v_existing_refund.refund_number,
      'order_id', v_existing_refund.order_id,
      'resolution_type', v_existing_refund.resolution_type,
      'approval_status', v_existing_refund.approval_status,
      'payout_status', v_existing_refund.payout_status,
      'status', v_existing_refund.status,
      'amount', v_existing_refund.amount,
      'is_duplicate', true
    );
  end if;

  select id, order_type, order_kind, table_id, dining_session_id
  into v_pre_order
  from public.orders
  where id = p_order_id;

  if not found then
    raise exception 'Pesanan tidak ditemukan.';
  end if;

  if v_pre_order.order_type = 'dine_in' and coalesce(v_pre_order.order_kind, 'standard') = 'standard' then
    if v_pre_order.table_id is not null then
      perform 1 from public.dining_tables where id = v_pre_order.table_id for update;
    end if;
    if v_pre_order.dining_session_id is not null then
      perform 1 from public.dining_sessions where id = v_pre_order.dining_session_id for update;
    end if;
  end if;

  select * into v_order
  from public.orders
  where id = p_order_id
  for update;

  perform 1 from public.order_items where order_id = p_order_id order by id asc for update;
  perform 1 from public.order_allocations where order_id = p_order_id order by id asc for update;
  perform 1 from public.midtrans_transactions where order_id = p_order_id order by id asc for update;
  perform 1 from public.payments where order_id = p_order_id order by id asc for update;
  perform 1 from public.refunds where order_id = p_order_id order by id asc for update;

  select * into v_existing_refund
  from public.refunds
  where idempotency_key = pg_catalog.btrim(p_idempotency_key);

  if found then
    if v_existing_refund.order_id <> p_order_id
       or v_existing_refund.resolution_type <> p_resolution_type
       or v_existing_refund.reason_category <> p_reason_category then
      raise exception 'Konflik Idempotensi: Kunci "%" telah dipakai untuk pengajuan berbeda.', pg_catalog.btrim(p_idempotency_key);
    end if;

    return pg_catalog.jsonb_build_object(
      'refund_id', v_existing_refund.id,
      'refund_number', v_existing_refund.refund_number,
      'order_id', v_existing_refund.order_id,
      'resolution_type', v_existing_refund.resolution_type,
      'approval_status', v_existing_refund.approval_status,
      'payout_status', v_existing_refund.payout_status,
      'status', v_existing_refund.status,
      'amount', v_existing_refund.amount,
      'is_duplicate', true
    );
  end if;

  if coalesce(v_order.order_kind, 'standard') <> 'standard' then
    raise exception 'Pesanan pengganti (replacement) tidak dapat diajukan refund kembali.';
  end if;

  if v_order.status = 'partially_paid' or v_order.payment_status = 'partially_paid' then
    raise exception 'Pesanan berstatus bayar sebagian (partially_paid) belum lunas dan tidak memenuhi syarat pengajuan refund baru.';
  end if;

  if v_order.status not in ('paid', 'completed') then
    raise exception 'Hanya pesanan yang sudah lunas (paid/completed) yang dapat diajukan refund (status saat ini: %).', v_order.status;
  end if;

  if v_order.paid_at is null then
    raise exception 'Pesanan belum memiliki timestamp pelunasan (paid_at) yang valid.';
  end if;

  if v_now > (v_order.paid_at + interval '24 hours') then
    raise exception 'Pengajuan refund ditolak: Batas waktu pengajuan maksimal 24 jam sejak transaksi lunas telah terlampaui.';
  end if;

  v_breakdown := public.calculate_refund_breakdown_internal(
    p_order_id,
    p_items,
    p_resolution_type,
    p_reason_category,
    p_duplicate_payment_amount
  );

  v_calc_amount := coalesce((v_breakdown ->> 'total_refund_amount')::integer, 0);

  if p_resolution_type = 'full_refund' and v_calc_amount <> (v_breakdown ->> 'available_refundable')::integer then
    raise exception 'Untuk Full Refund, total item/nominal (Rp %) harus mencakup seluruh sisa dana refundable (Rp %).',
      v_calc_amount, (v_breakdown ->> 'available_refundable')::integer;
  end if;

  -- Validasi kepemilikan & sisa refundable per payment_id pada Split Bill pasca row-lock
  if p_payment_id is not null then
    select * into v_target_pay
    from public.payments
    where id = p_payment_id
      and order_id = p_order_id
    for update;

    if not found or v_target_pay.payment_status <> 'success' then
      raise exception 'Pembayaran target tidak ditemukan pada transaksi ini atau sudah tidak berstatus success.';
    end if;

    if p_resolution_type <> 'replacement' then
      select coalesce(sum(a.amount), 0)::integer into v_pay_refunded
      from public.refund_payout_allocations a
      join public.refunds r2 on r2.id = a.refund_id
      where a.payment_id = p_payment_id
        and a.payout_status in ('pending', 'processing', 'completed', 'reconciliation_required')
        and r2.approval_status not in ('rejected', 'cancelled');

      v_pay_refunded := v_pay_refunded + coalesce((
        select sum(r2.amount)
        from public.refunds r2
        where r2.payment_id = p_payment_id
          and r2.status in ('completed', 'pending')
          and r2.approval_status not in ('rejected', 'cancelled')
          and not exists (select 1 from public.refund_payout_allocations ax where ax.refund_id = r2.id)
      ), 0);

      v_pay_remaining := v_target_pay.amount - v_pay_refunded;
      if v_calc_amount > v_pay_remaining then
        raise exception 'Nominal refund (Rp %) melebihi sisa refundable pada pembayaran % (Rp %).',
          v_calc_amount, p_payment_id, greatest(0, v_pay_remaining);
      end if;
    end if;
  end if;

  v_refund_number := public.generate_refund_number();
  v_legacy_refund_type := case p_resolution_type
    when 'full_refund' then 'full'
    when 'partial_refund' then 'partial'
    else 'replacement'
  end;

  -- Kebijakan baru: seluruh refund uang wajib TUNAI ('cash'), baik awal Tunai, Midtrans, maupun Split Bill
  if p_resolution_type = 'replacement' then
    v_legacy_method := 'none';
  else
    v_legacy_method := 'cash';
  end if;

  insert into public.refunds (
    order_id,
    payment_id,
    refund_number,
    refund_type,
    resolution_type,
    refund_method,
    payout_method,
    amount,
    subtotal_amount,
    discount_amount,
    service_charge_amount,
    tax_amount,
    reference_service_charge_amount,
    reference_tax_amount,
    rounding_adjustment,
    reason,
    reason_category,
    chronology,
    receipt_verified,
    status,
    approval_status,
    payout_status,
    requested_by,
    idempotency_key,
    metadata
  ) values (
    p_order_id,
    p_payment_id,
    v_refund_number,
    v_legacy_refund_type,
    p_resolution_type,
    v_legacy_method,
    v_legacy_method,
    v_calc_amount,
    coalesce((v_breakdown ->> 'subtotal_amount')::integer, 0),
    coalesce((v_breakdown ->> 'discount_amount')::integer, 0),
    coalesce((v_breakdown ->> 'service_charge_amount')::integer, 0),
    coalesce((v_breakdown ->> 'tax_amount')::integer, 0),
    coalesce((v_breakdown ->> 'reference_service_charge_amount')::integer, 0),
    coalesce((v_breakdown ->> 'reference_tax_amount')::integer, 0),
    coalesce((v_breakdown ->> 'rounding_adjustment')::integer, 0),
    pg_catalog.btrim(p_reason),
    p_reason_category,
    pg_catalog.btrim(p_chronology),
    true,
    'pending',
    'pending_approval',
    'not_required',
    v_user_id,
    pg_catalog.btrim(p_idempotency_key),
    pg_catalog.jsonb_build_object(
      'requested_by_role', v_user_role,
      'requested_by_username', v_username,
      'order_number', v_order.order_number,
      'paid_at', v_order.paid_at,
      'payout_policy', 'cash_only'
    )
  )
  returning id into v_refund_id;

  v_kds_snap := case
    when v_order.kds_status in ('queued', 'preparing', 'ready') then v_order.kds_status
    else null
  end;

  for v_item_el in select * from pg_catalog.jsonb_array_elements(v_breakdown -> 'items') loop
    v_item_id := (v_item_el ->> 'order_item_id')::uuid;

    v_inv_act := null;
    if p_resolution_type = 'replacement' then
      v_inv_act := 'replace';
    else
      select pg_catalog.lower(coalesce(nullif(pg_catalog.btrim(raw_it ->> 'inventory_action'), ''), ''))
      into v_inv_act
      from pg_catalog.jsonb_array_elements(p_items) raw_it
      where (raw_it ->> 'order_item_id')::uuid = v_item_id
      limit 1;

      -- Jangan melakukan restock otomatis hanya karena refund diajukan/disetujui
      if v_inv_act not in ('none', 'waste', 'restock') then
        v_inv_act := case
          when coalesce(v_kds_snap, '') in ('preparing', 'ready')
               and p_reason_category in ('food_quality', 'wrong_order') then 'waste'
          else 'none'
        end;
      end if;

      if v_inv_act = 'restock' and coalesce(v_kds_snap, '') in ('preparing', 'ready') then
        raise exception 'Item yang sudah diproses/siap di dapur (%) tidak dapat di-restock otomatis; catat sebagai waste atau none.', v_kds_snap;
      end if;
    end if;

    insert into public.refund_items (
      refund_id,
      order_item_id,
      product_name_snapshot,
      quantity,
      unit_price,
      subtotal_amount,
      discount_amount,
      order_discount_share,
      net_item_amount,
      service_charge_amount,
      tax_amount,
      reference_service_charge_amount,
      reference_tax_amount,
      rounding_adjustment,
      compensation_severity,
      compensation_percentage,
      is_full_item_refund,
      refund_amount,
      kds_status_snapshot,
      inventory_action,
      reason
    ) values (
      v_refund_id,
      v_item_id,
      v_item_el ->> 'product_name_snapshot',
      (v_item_el ->> 'quantity')::integer,
      (v_item_el ->> 'unit_price')::integer,
      (v_item_el ->> 'subtotal_amount')::integer,
      (v_item_el ->> 'discount_amount')::integer,
      (v_item_el ->> 'order_discount_share')::integer,
      (v_item_el ->> 'net_item_amount')::integer,
      (v_item_el ->> 'service_charge_amount')::integer,
      (v_item_el ->> 'tax_amount')::integer,
      coalesce((v_item_el ->> 'reference_service_charge_amount')::integer, 0),
      coalesce((v_item_el ->> 'reference_tax_amount')::integer, 0),
      (v_item_el ->> 'rounding_adjustment')::integer,
      v_item_el ->> 'compensation_severity',
      (v_item_el ->> 'compensation_percentage')::integer,
      coalesce((v_item_el ->> 'is_full_item_refund')::boolean, false),
      (v_item_el ->> 'refund_amount')::integer,
      v_kds_snap,
      v_inv_act,
      v_item_el ->> 'reason'
    );
  end loop;

  if p_resolution_type = 'replacement' then
    if v_order.table_id is not null then
      select name into v_table_name from public.dining_tables where id = v_order.table_id;
    end if;

    insert into public.order_replacements (
      original_order_id,
      refund_id,
      original_order_type,
      table_name_snapshot,
      status,
      items_summary,
      reason,
      created_by
    ) values (
      p_order_id,
      v_refund_id,
      v_order.order_type,
      v_table_name,
      'pending_approval',
      v_breakdown -> 'items',
      pg_catalog.btrim(p_reason),
      v_user_id
    );
  end if;

  insert into public.audit_logs (
    action,
    user_id,
    username,
    entity,
    entity_id,
    details
  ) values (
    'order.refund_requested',
    v_user_id,
    v_username,
    'refund',
    v_refund_id::text,
    pg_catalog.jsonb_build_object(
      'refund_id', v_refund_id,
      'refund_number', v_refund_number,
      'order_id', p_order_id,
      'order_number', v_order.order_number,
      'resolution_type', p_resolution_type,
      'reason_category', p_reason_category,
      'refund_method', v_legacy_method,
      'amount', v_calc_amount,
      'requested_by_role', v_user_role
    )
  );

  perform public.notify_role_users_internal(
    array['admin'],
    'refund_requested',
    pg_catalog.format('Pengajuan %s Baru (%s)', p_resolution_type, v_order.order_number),
    pg_catalog.format(
      '%s mengajukan %s tunai sebesar Rp %s untuk transaksi #%s (%s).',
      coalesce(v_full_name, v_username, 'Staf'),
      p_resolution_type,
      v_calc_amount,
      v_order.order_number,
      pg_catalog.btrim(p_reason)
    ),
    'refund',
    v_refund_id::text,
    pg_catalog.jsonb_build_object(
      'refund_id', v_refund_id,
      'refund_number', v_refund_number,
      'order_number', v_order.order_number,
      'resolution_type', p_resolution_type,
      'reason_category', p_reason_category,
      'payout_method', v_legacy_method,
      'amount', v_calc_amount
    ),
    case when p_auto_approve then v_user_id else null end
  );

  if p_auto_approve = true and v_user_role = 'admin' then
    v_approval_result := public.execute_refund_approval_internal(
      v_refund_id,
      v_user_id,
      v_user_role,
      p_payout_allocations,
      null::uuid,
      'Disetujui langsung saat pengajuan oleh Admin (menunggu penyerahan uang tunai)'
    );

    return v_approval_result || pg_catalog.jsonb_build_object('is_duplicate', false, 'auto_approved', true);
  end if;

  return pg_catalog.jsonb_build_object(
    'refund_id', v_refund_id,
    'refund_number', v_refund_number,
    'order_id', p_order_id,
    'order_number', v_order.order_number,
    'resolution_type', p_resolution_type,
    'refund_method', v_legacy_method,
    'approval_status', 'pending_approval',
    'payout_status', 'not_required',
    'status', 'pending',
    'amount', v_calc_amount,
    'breakdown', v_breakdown,
    'is_duplicate', false
  );
end;
$$;

revoke all on function public.request_order_refund_atomic(uuid, text, text, text, text, jsonb, text, uuid, boolean, integer, boolean, jsonb, uuid, text) from public, anon;
grant execute on function public.request_order_refund_atomic(uuid, text, text, text, text, jsonb, text, uuid, boolean, integer, boolean, jsonb, uuid, text) to authenticated, service_role;


-- -----------------------------------------------------------------------------
-- 4. RPC BARU: confirm_cash_refund_handover_atomic
--    Menyelesaikan penyerahan uang tunai fisik setelah pengajuan disetujui Admin.
--    - Aktor: Admin aktif ATAU Kasir aktif.
--    - Kasir wajib memiliki shift aktif (`status = 'open'`) milik sendiri; dilarang
--      memakai shift kasir lain atau `out_of_shift`.
--    - Admin HANYA boleh menggunakan shift aktif milik sendiri ATAU metode
--      `out_of_shift` (`p_use_out_of_shift = true`); DILARANG memilih atau
--      mengurangi saldo shift milik kasir lain.
--    - Mencatat `cash_movements ('cash_refund')`, `payout_completed_by`,
--      `payout_completed_at`, catatan opsional, audit_logs, dan notifikasi.
--    - Idempotent & anti konfirmasi ganda.
-- -----------------------------------------------------------------------------
create or replace function public.confirm_cash_refund_handover_atomic(
  p_refund_id uuid,
  p_shift_id uuid default null,
  p_use_out_of_shift boolean default false,
  p_handover_notes text default null,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_user_role text;
  v_is_active boolean;
  v_username text;
  v_full_name text;
  v_actor_display text;

  v_pre_refund record;
  v_pre_order record;
  v_refund record;
  v_order record;
  v_shift record;

  v_now timestamptz := pg_catalog.now();
  v_notes text := nullif(pg_catalog.btrim(coalesce(p_handover_notes, '')), '');
  v_idem text := nullif(pg_catalog.btrim(coalesce(p_idempotency_key, '')), '');

  v_target_shift_id uuid := null;
  v_is_out_of_shift boolean := false;
  v_balance_before integer := 0;
  v_balance_after integer := 0;

  v_new_refunded_total integer := 0;
  v_handover_amount integer := 0;
  v_is_full_refund boolean := false;
  v_new_order_status text;
  v_new_payment_status text;
  v_kds_status_after text;
  v_has_allocations boolean := false;
  v_payment record;
  v_payment_completed_after integer := 0;
begin
  -- 1. Validasi aktor (Admin atau Kasir aktif)
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Sesi pengguna tidak valid.';
  end if;

  select role, is_active, username, full_name
  into v_user_role, v_is_active, v_username, v_full_name
  from public.profiles
  where id = v_user_id;

  if not found or v_is_active is distinct from true or coalesce(v_user_role, '') not in ('admin', 'kasir') then
    raise exception 'Hanya admin atau kasir aktif yang berhak mengonfirmasi penyerahan uang tunai refund.';
  end if;

  v_actor_display := coalesce(nullif(pg_catalog.btrim(v_full_name), ''), v_username, 'Staf');

  if p_refund_id is null then
    raise exception 'ID pengajuan refund wajib diisi.';
  end if;

  if v_user_role = 'kasir' and coalesce(p_use_out_of_shift, false) = true then
    raise exception 'Kasir tidak diizinkan mencatat penyerahan tunai di luar shift. Buka atau gunakan shift aktif Anda.';
  end if;

  -- 2. Pre-read & guard cepat
  select * into v_pre_refund from public.refunds where id = p_refund_id;
  if not found then
    raise exception 'Data pengajuan refund tidak ditemukan.';
  end if;

  if v_pre_refund.resolution_type = 'replacement' then
    raise exception 'Pengajuan replacement menu tidak memerlukan penyerahan uang tunai.';
  end if;

  if v_pre_refund.approval_status <> 'approved' then
    raise exception 'Penyerahan uang tunai ditolak: pengajuan refund belum disetujui Admin (status: %).', v_pre_refund.approval_status;
  end if;

  if v_pre_refund.payout_status in ('processing', 'reconciliation_required') then
    raise exception 'Penyerahan tunai ditolak: Pengajuan % masih berstatus pencairan gateway (%) dan wajib direkonsiliasi terlebih dahulu sebelum tindakan manual.',
      v_pre_refund.refund_number, v_pre_refund.payout_status;
  end if;

  if v_pre_refund.payout_status = 'completed' or v_pre_refund.status = 'completed' then
    if v_idem is not null and (v_pre_refund.metadata ->> 'handover_idempotency_key') = v_idem then
      return pg_catalog.jsonb_build_object(
        'refund_id', v_pre_refund.id,
        'refund_number', v_pre_refund.refund_number,
        'order_id', v_pre_refund.order_id,
        'approval_status', v_pre_refund.approval_status,
        'payout_status', 'completed',
        'payout_method', 'cash',
        'status', 'completed',
        'amount', v_pre_refund.amount,
        'shift_id', v_pre_refund.shift_id,
        'payout_completed_at', v_pre_refund.payout_completed_at,
        'payout_completed_by', v_pre_refund.payout_completed_by,
        'is_duplicate', true
      );
    end if;
    raise exception 'Penyerahan uang tunai untuk refund % sudah dikonfirmasi sebelumnya.', v_pre_refund.refund_number;
  end if;

  if v_pre_refund.payout_status <> 'pending' then
    raise exception 'Penyerahan tunai ditolak: Status pencairan refund % (%) tidak valid untuk handover tunai.',
      v_pre_refund.refund_number, v_pre_refund.payout_status;
  end if;

  -- 3. Hierarchical Locking L1 -> L7
  select id, order_number, order_type, order_kind, table_id, dining_session_id
  into v_pre_order
  from public.orders
  where id = v_pre_refund.order_id;

  if not found then
    raise exception 'Pesanan terkait pengajuan refund tidak ditemukan.';
  end if;

  if v_pre_order.order_type = 'dine_in' and coalesce(v_pre_order.order_kind, 'standard') = 'standard' then
    if v_pre_order.table_id is not null then
      perform 1 from public.dining_tables where id = v_pre_order.table_id for update;
    end if;
    if v_pre_order.dining_session_id is not null then
      perform 1 from public.dining_sessions where id = v_pre_order.dining_session_id for update;
    end if;
  end if;

  select * into v_order from public.orders where id = v_pre_refund.order_id for update;
  perform 1 from public.order_allocations where order_id = v_pre_refund.order_id order by id asc for update;
  perform 1 from public.midtrans_transactions where order_id = v_pre_refund.order_id order by id asc for update;
  perform 1 from public.payments where order_id = v_pre_refund.order_id order by id asc for update;

  select * into v_refund from public.refunds where id = p_refund_id for update;
  perform 1 from public.refund_payout_allocations where refund_id = p_refund_id order by created_at asc, id asc for update;

  -- Re-check setelah lock (concurrency & anti konfirmasi ganda)
  if v_refund.approval_status <> 'approved' then
    raise exception 'Penyerahan uang tunai ditolak: pengajuan refund berstatus %.', v_refund.approval_status;
  end if;

  if v_refund.payout_status in ('processing', 'reconciliation_required')
     or exists (
       select 1
       from public.refund_payout_allocations a
       where a.refund_id = p_refund_id
         and a.payout_status in ('processing', 'reconciliation_required')
     ) then
    raise exception 'Penyerahan tunai ditolak: Refund historis % masih memiliki status pencairan gateway (processing/reconciliation_required) yang wajib direkonsiliasi terlebih dahulu.',
      v_refund.refund_number;
  end if;

  if v_refund.payout_status = 'completed' or v_refund.status = 'completed' then
    if v_idem is not null and (v_refund.metadata ->> 'handover_idempotency_key') = v_idem then
      return pg_catalog.jsonb_build_object(
        'refund_id', v_refund.id,
        'refund_number', v_refund.refund_number,
        'order_id', v_refund.order_id,
        'approval_status', v_refund.approval_status,
        'payout_status', 'completed',
        'payout_method', 'cash',
        'status', 'completed',
        'amount', v_refund.amount,
        'shift_id', v_refund.shift_id,
        'payout_completed_at', v_refund.payout_completed_at,
        'payout_completed_by', v_refund.payout_completed_by,
        'is_duplicate', true
      );
    end if;
    raise exception 'Penyerahan uang tunai untuk refund % sudah dikonfirmasi sebelumnya.', v_refund.refund_number;
  end if;

  if v_refund.payout_status <> 'pending' then
    raise exception 'Penyerahan tunai ditolak: Status pencairan refund % (%) tidak valid untuk handover tunai.',
      v_refund.refund_number, v_refund.payout_status;
  end if;

  if v_order.status in ('cancelled', 'refunded') then
    raise exception 'Pesanan #% sudah berstatus % dan tidak dapat mencatat penyerahan refund tambahan.', v_order.order_number, v_order.status;
  end if;

  select exists (
    select 1 from public.refund_payout_allocations where refund_id = p_refund_id
  ) into v_has_allocations;

  if v_has_allocations then
    select coalesce(sum(amount), 0)::integer
    into v_handover_amount
    from public.refund_payout_allocations
    where refund_id = p_refund_id
      and payout_status <> 'completed';
  else
    v_handover_amount := v_refund.amount;
  end if;

  if v_handover_amount <= 0 then
    raise exception 'Tidak ada sisa nominal pencairan tunai yang belum diserahkan pada refund %.', v_refund.refund_number;
  end if;

  -- 4. Lock & Validasi L8 (Shift Kasir / Out-of-Shift Admin)
  if v_user_role = 'kasir' then
    select * into v_shift
    from public.shifts
    where cashier_id = v_user_id
      and status = 'open'
    for update;

    if not found then
      raise exception 'Penyerahan tunai ditolak: Kasir harus memiliki shift aktif yang terbuka.';
    end if;

    if p_shift_id is not null and p_shift_id <> v_shift.id then
      raise exception 'Kasir hanya diperbolehkan mengeluarkan uang refund dari shift aktif miliknya sendiri.';
    end if;

    if v_shift.expected_cash < v_handover_amount then
      raise exception 'Saldo kas shift aktif tidak mencukupi untuk menyerahkan refund tunai (Tersedia: Rp %, Dibutuhkan: Rp %).',
        v_shift.expected_cash, v_handover_amount;
    end if;

    v_target_shift_id := v_shift.id;
    v_is_out_of_shift := false;
    v_balance_before := v_shift.expected_cash;
    v_balance_after := v_balance_before - v_handover_amount;

    update public.shifts
    set expected_cash = v_balance_after, updated_at = v_now
    where id = v_target_shift_id;

  else
    -- Admin: HANYA boleh menggunakan shift aktif miliknya sendiri ATAU metode out_of_shift
    -- (DILARANG keras memilih atau mengurangi saldo shift milik kasir lain).
    if coalesce(p_use_out_of_shift, false) = true then
      if p_shift_id is not null then
        raise exception 'Metode out_of_shift tidak dapat digabungkan dengan pemilihan shift_id tertentu.';
      end if;
      v_target_shift_id := null;
      v_is_out_of_shift := true;
    elsif p_shift_id is not null then
      select * into v_shift
      from public.shifts
      where id = p_shift_id
      for update;

      if not found then
        raise exception 'Shift dengan ID % tidak ditemukan.', p_shift_id;
      end if;

      if v_shift.cashier_id <> v_user_id then
        raise exception 'Admin tidak diperbolehkan memilih atau mengurangi saldo shift kasir lain. Gunakan shift aktif milik Anda sendiri atau metode out_of_shift.';
      end if;

      if v_shift.status <> 'open' then
        raise exception 'Shift % sudah ditutup. Tidak boleh mengubah saldo laci yang tidak aktif; buka shift sendiri atau pilih metode out_of_shift.', p_shift_id;
      end if;

      if v_shift.expected_cash < v_handover_amount then
        raise exception 'Saldo kas shift Admin tidak mencukupi untuk refund tunai (Tersedia: Rp %, Dibutuhkan: Rp %).',
          v_shift.expected_cash, v_handover_amount;
      end if;

      v_target_shift_id := v_shift.id;
      v_is_out_of_shift := false;
      v_balance_before := v_shift.expected_cash;
      v_balance_after := v_balance_before - v_handover_amount;

      update public.shifts
      set expected_cash = v_balance_after, updated_at = v_now
      where id = v_target_shift_id;
    else
      select * into v_shift
      from public.shifts
      where cashier_id = v_user_id
        and status = 'open'
      for update;

      if not found then
        raise exception 'Admin tidak memiliki shift aktif sendiri. Pilih metode out_of_shift secara eksplisit untuk mencatat pengeluaran kas di luar shift.';
      end if;

      if v_shift.expected_cash < v_handover_amount then
        raise exception 'Saldo kas shift Admin tidak mencukupi untuk refund tunai (Tersedia: Rp %, Dibutuhkan: Rp %).',
          v_shift.expected_cash, v_handover_amount;
      end if;

      v_target_shift_id := v_shift.id;
      v_is_out_of_shift := false;
      v_balance_before := v_shift.expected_cash;
      v_balance_after := v_balance_before - v_handover_amount;

      update public.shifts
      set expected_cash = v_balance_after, updated_at = v_now
      where id = v_target_shift_id;
    end if;
  end if;

  -- 5. Catat cash_movements (cash_refund) untuk laporan kas & rekonsiliasi shift
  insert into public.cash_movements (
    shift_id,
    movement_type,
    amount,
    balance_before,
    balance_after,
    reason,
    order_id,
    payment_id,
    refund_id,
    created_by
  ) values (
    v_target_shift_id,
    'cash_refund',
    v_handover_amount,
    v_balance_before,
    v_balance_after,
    case
      when v_target_shift_id is not null then
        'Penyerahan refund tunai pesanan ' || v_order.order_number || ': ' || pg_catalog.btrim(v_refund.reason)
      else
        'Penyerahan refund tunai di luar shift (Admin out_of_shift): ' || pg_catalog.btrim(v_refund.reason)
    end,
    v_order.id,
    v_refund.payment_id,
    p_refund_id,
    v_user_id
  );

  -- 6. Tuntaskan seluruh alokasi pencairan sebagai TUNAI ('cash')
  if v_has_allocations then
    update public.refund_payout_allocations
    set
      payout_method = 'cash',
      payout_status = 'completed',
      shift_id = v_target_shift_id,
      payout_completed_at = v_now,
      metadata = coalesce(metadata, '{}'::jsonb) || pg_catalog.jsonb_build_object(
        'cash_handed_over_by', v_user_id,
        'cash_handed_over_by_name', v_actor_display,
        'is_out_of_shift', v_is_out_of_shift
      ),
      updated_at = v_now
    where refund_id = p_refund_id
      and payout_status <> 'completed';
  end if;

  -- 7. Perbarui akumulasi order & payment status secara atomik
  v_new_refunded_total := coalesce(v_order.refunded_total, 0) + v_handover_amount;
  if v_new_refunded_total > v_order.paid_total then
    raise exception 'Konfirmasi gagal: Akumulasi refund (Rp %) melampaui total bayar pesanan (Rp %).',
      v_new_refunded_total, v_order.paid_total;
  end if;

  v_is_full_refund := (v_new_refunded_total = v_order.paid_total);

  if v_is_full_refund then
    if v_order.status in ('paid', 'completed') then
      v_new_order_status := 'refunded';
      v_new_payment_status := 'refunded';
    elsif v_order.status in ('awaiting_payment', 'partially_paid') then
      v_new_order_status := 'cancelled';
      v_new_payment_status := 'refunded';
    else
      v_new_order_status := 'refunded';
      v_new_payment_status := 'refunded';
    end if;

    v_kds_status_after := case
      when v_order.kds_status in ('queued', 'preparing', 'ready') then null
      else v_order.kds_status
    end;

    update public.payments
    set payment_status = 'refunded', updated_at = v_now
    where order_id = v_order.id and payment_status = 'success';
  else
    v_new_order_status := v_order.status;
    v_new_payment_status := 'partially_refunded';
    v_kds_status_after := v_order.kds_status;

    if v_has_allocations then
      update public.payments p
      set payment_status = 'refunded', updated_at = v_now
      where p.order_id = v_order.id
        and p.payment_status = 'success'
        and (
          select coalesce(sum(a.amount), 0)
          from public.refund_payout_allocations a
          where a.payment_id = p.id and a.payout_status = 'completed'
        ) >= p.amount;
    elsif v_refund.payment_id is not null then
      select * into v_payment from public.payments where id = v_refund.payment_id;
      if found then
        select coalesce(sum(amount), 0)::integer into v_payment_completed_after
        from public.refunds
        where payment_id = v_refund.payment_id and status = 'completed' and id <> p_refund_id;

        if (v_payment_completed_after + v_handover_amount) >= v_payment.amount then
          update public.payments set payment_status = 'refunded', updated_at = v_now where id = v_refund.payment_id;
        end if;
      end if;
    end if;
  end if;

  update public.orders
  set
    refunded_total = v_new_refunded_total,
    status = v_new_order_status,
    payment_status = v_new_payment_status,
    kds_status = v_kds_status_after,
    cancelled_by = case when v_is_full_refund then coalesce(cancelled_by, v_refund.approved_by, v_user_id) else cancelled_by end,
    cancelled_at = case when v_is_full_refund then coalesce(cancelled_at, v_now) else cancelled_at end,
    cancel_reason = case when v_is_full_refund then coalesce(cancel_reason, pg_catalog.btrim(v_refund.reason)) else cancel_reason end,
    updated_at = v_now
  where id = v_order.id;

  if v_order.order_type = 'dine_in' and v_order.table_id is not null and v_order.dining_session_id is not null then
    perform public.sync_dining_table_status_internal(v_order.table_id, v_order.dining_session_id, v_user_id);
  end if;

  -- 8. Selesaikan header refund beserta petugas & waktu penyerahan tunai
  update public.refunds
  set
    refund_method = 'cash',
    payout_method = 'cash',
    payout_status = 'completed',
    status = 'completed',
    shift_id = v_target_shift_id,
    payout_completed_at = v_now,
    payout_completed_by = v_user_id,
    metadata = coalesce(metadata, '{}'::jsonb) || pg_catalog.jsonb_build_object(
      'handover_notes', v_notes,
      'cash_handed_over_by', v_user_id,
      'cash_handed_over_by_name', v_actor_display,
      'cash_handed_over_by_role', v_user_role,
      'cash_handed_over_at', v_now,
      'is_out_of_shift', v_is_out_of_shift,
      'handover_idempotency_key', v_idem
    ),
    updated_at = v_now
  where id = p_refund_id;

  -- Jika refund ini merupakan tindak lanjut koreksi under_refund, tandai tindak lanjut selesai
  update public.refund_corrections
  set
    follow_up_status = 'resolved',
    updated_at = v_now
  where supplemental_refund_id = p_refund_id
    and follow_up_status = 'open';

  -- 9. Audit Trail & Notifikasi
  insert into public.audit_logs (
    action,
    user_id,
    username,
    entity,
    entity_id,
    details
  ) values (
    'order.refund_cash_handed_over',
    v_user_id,
    v_username,
    'refund',
    p_refund_id::text,
    pg_catalog.jsonb_build_object(
      'refund_id', p_refund_id,
      'refund_number', v_refund.refund_number,
      'order_id', v_order.id,
      'order_number', v_order.order_number,
      'payout_method', 'cash',
      'amount', v_refund.amount,
      'shift_id', v_target_shift_id,
      'is_out_of_shift', v_is_out_of_shift,
      'handed_over_by', v_user_id,
      'handed_over_by_name', v_actor_display,
      'handed_over_by_role', v_user_role,
      'handover_notes', v_notes,
      'is_full_refund', v_is_full_refund
    )
  );

  insert into public.audit_logs (
    action,
    user_id,
    username,
    entity,
    entity_id,
    details
  ) values (
    'order.refunded',
    v_user_id,
    v_username,
    'order',
    v_order.id::text,
    pg_catalog.jsonb_build_object(
      'refund_id', p_refund_id,
      'refund_number', v_refund.refund_number,
      'payout_method', 'cash',
      'amount', v_refund.amount,
      'shift_id', v_target_shift_id,
      'is_out_of_shift', v_is_out_of_shift,
      'handed_over_by', v_user_id,
      'is_full_refund', v_is_full_refund
    )
  );

  if v_refund.requested_by <> v_user_id then
    perform public.notify_user_internal(
      v_refund.requested_by,
      'refund_payout_completed',
      'Uang Tunai Refund Diserahkan',
      pg_catalog.format(
        'Refund tunai %s (#%s) sebesar Rp %s telah diserahkan oleh %s.',
        v_refund.refund_number,
        v_order.order_number,
        v_refund.amount,
        v_actor_display
      ),
      'refund',
      p_refund_id::text,
      pg_catalog.jsonb_build_object(
        'refund_number', v_refund.refund_number,
        'order_number', v_order.order_number,
        'payout_method', 'cash',
        'amount', v_refund.amount,
        'handed_over_by_name', v_actor_display
      )
    );
  end if;

  if v_user_role <> 'admin' then
    perform public.notify_role_users_internal(
      array['admin'],
      'refund_payout_completed',
      'Penyerahan Tunai Refund Selesai',
      pg_catalog.format(
        'Kasir %s telah menyerahkan refund tunai %s (#%s) sebesar Rp %s.',
        v_actor_display,
        v_refund.refund_number,
        v_order.order_number,
        v_refund.amount
      ),
      'refund',
      p_refund_id::text,
      pg_catalog.jsonb_build_object(
        'refund_number', v_refund.refund_number,
        'order_number', v_order.order_number,
        'payout_method', 'cash',
        'amount', v_refund.amount,
        'handed_over_by_name', v_actor_display
      ),
      v_user_id
    );
  end if;

  return pg_catalog.jsonb_build_object(
    'refund_id', p_refund_id,
    'refund_number', v_refund.refund_number,
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'approval_status', 'approved',
    'payout_status', 'completed',
    'payout_method', 'cash',
    'refund_method', 'cash',
    'status', 'completed',
    'amount', v_refund.amount,
    'shift_id', v_target_shift_id,
    'is_out_of_shift', v_is_out_of_shift,
    'payout_completed_at', v_now,
    'payout_completed_by', v_user_id,
    'handed_over_by_name', v_actor_display,
    'new_order_status', v_new_order_status,
    'new_payment_status', v_new_payment_status,
    'refunded_total', v_new_refunded_total,
    'is_duplicate', false
  );
end;
$$;

revoke all on function public.confirm_cash_refund_handover_atomic(uuid, uuid, boolean, text, text) from public, anon;
grant execute on function public.confirm_cash_refund_handover_atomic(uuid, uuid, boolean, text, text) to authenticated, service_role;


-- -----------------------------------------------------------------------------
-- 5. TUTUP TOTAL JALUR REFUND LAMA: process_order_refund_atomic
--    (Tidak boleh memproses refund baru, membuat status completed, atau memotong
--    saldo kas secara langsung. Replay read-only untuk baris historis dengan
--    idempotency_key yang sudah tercatat tetap aman tanpa mutasi apa pun.)
-- -----------------------------------------------------------------------------
create or replace function public.process_order_refund_atomic(
  p_order_id uuid,
  p_amount integer,
  p_refund_type text,
  p_refund_method text,
  p_reason text,
  p_payment_id uuid default null,
  p_idempotency_key text default null,
  p_shift_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_user_role text;
  v_is_active boolean;
  v_existing_refund record;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Sesi pengguna tidak valid.';
  end if;

  select role, is_active into v_user_role, v_is_active
  from public.profiles
  where id = v_user_id;

  if not found or v_is_active is distinct from true or coalesce(v_user_role, '') <> 'admin' then
    raise exception 'Hanya admin aktif yang berhak memproses pengembalian dana (refund).';
  end if;

  -- Jaga idempotent replay read-only khusus untuk data historis yang sudah tercatat sebelum R6
  if p_idempotency_key is not null and pg_catalog.btrim(p_idempotency_key) <> '' then
    select * into v_existing_refund
    from public.refunds
    where idempotency_key = pg_catalog.btrim(p_idempotency_key);

    if found then
      if v_existing_refund.order_id <> p_order_id
         or v_existing_refund.amount <> p_amount
         or v_existing_refund.refund_type <> p_refund_type
         or v_existing_refund.refund_method <> p_refund_method
         or coalesce(v_existing_refund.payment_id, '00000000-0000-0000-0000-000000000000'::uuid)
             <> coalesce(p_payment_id, '00000000-0000-0000-0000-000000000000'::uuid)
         or v_existing_refund.reason <> pg_catalog.btrim(coalesce(p_reason, '')) then
        raise exception 'Konflik idempotensi: Kunci "%" sudah dipakai untuk parameter refund yang berbeda.', pg_catalog.btrim(p_idempotency_key);
      end if;

      return pg_catalog.jsonb_build_object(
        'refund_id', v_existing_refund.id,
        'refund_number', v_existing_refund.refund_number,
        'order_id', v_existing_refund.order_id,
        'amount', v_existing_refund.amount,
        'refund_type', v_existing_refund.refund_type,
        'refund_method', v_existing_refund.refund_method,
        'status', v_existing_refund.status,
        'shift_id', v_existing_refund.shift_id,
        'is_duplicate', true
      );
    end if;
  end if;

  raise exception 'Jalur process_order_refund_atomic telah dinonaktifkan. Seluruh refund baru wajib melalui alur Pengajuan (request_order_refund_atomic) -> Persetujuan Admin (approve_order_refund_atomic) -> Konfirmasi Penyerahan Tunai (confirm_cash_refund_handover_atomic).';
end;
$$;

revoke all on function public.process_order_refund_atomic(uuid, integer, text, text, text, uuid, text, uuid) from public, anon;
grant execute on function public.process_order_refund_atomic(uuid, integer, text, text, text, uuid, text, uuid) to authenticated, service_role;


-- -----------------------------------------------------------------------------
-- 6. TUTUP JALUR BYPASS R5 LAINNYA:
--    - complete_refund_manual_fallback_atomic
--    - confirm_midtrans_refund_atomic
--    - mark_midtrans_refund_processing_atomic
--    - record_refund_correction_atomic (kunci supplemental ke tunai 2 tahap)
-- -----------------------------------------------------------------------------
create or replace function public.complete_refund_manual_fallback_atomic(
  p_refund_id uuid,
  p_allocation_id uuid default null,
  p_payout_reference text default null,
  p_reason text default null,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_user_role text;
  v_is_active boolean;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Sesi pengguna tidak valid.';
  end if;

  select role, is_active into v_user_role, v_is_active
  from public.profiles where id = v_user_id;

  if not found or v_is_active is distinct from true or coalesce(v_user_role, '') <> 'admin' then
    raise exception 'Hanya admin aktif yang berhak mengakses fungsi ini.';
  end if;

  raise exception 'Jalur Fallback Transfer Bank Manual (complete_refund_manual_fallback_atomic) telah dinonaktifkan. Seluruh refund uang wajib melalui konfirmasi penyerahan uang tunai (confirm_cash_refund_handover_atomic).';
end;
$$;

revoke all on function public.complete_refund_manual_fallback_atomic(uuid, uuid, text, text, text) from public, anon;
grant execute on function public.complete_refund_manual_fallback_atomic(uuid, uuid, text, text, text) to authenticated, service_role;


create or replace function public.confirm_midtrans_refund_atomic(
  p_refund_id uuid,
  p_gateway_refund_id text,
  p_expected_amount integer default null,
  p_gateway_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'Pengembalian dana via gateway Midtrans (confirm_midtrans_refund_atomic) telah dinonaktifkan. Seluruh refund uang wajib diselesaikan secara tunai.';
end;
$$;

revoke all on function public.confirm_midtrans_refund_atomic(uuid, text, integer, jsonb) from public, anon, authenticated;
grant execute on function public.confirm_midtrans_refund_atomic(uuid, text, integer, jsonb) to service_role;


create or replace function public.mark_midtrans_refund_processing_atomic(
  p_refund_id uuid,
  p_allocation_id uuid default null,
  p_payout_status text default 'processing',
  p_gateway_refund_id text default null,
  p_gateway_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'Pembaruan status proses refund Midtrans (mark_midtrans_refund_processing_atomic) telah dinonaktifkan sesuai kebijakan Refund Tunai.';
end;
$$;

revoke all on function public.mark_midtrans_refund_processing_atomic(uuid, uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.mark_midtrans_refund_processing_atomic(uuid, uuid, text, text, jsonb) to service_role;


create or replace function public.record_refund_correction_atomic(
  p_refund_id uuid,
  p_expected_amount integer,
  p_actual_amount integer,
  p_reason text,
  p_create_supplemental_refund boolean default false,
  p_supplemental_method text default 'cash',
  p_shift_id uuid default null,
  p_follow_up_notes text default null,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_user_role text;
  v_is_active boolean;
  v_existing record;
  v_refund record;
  v_order record;
  v_diff integer;
  v_type text;
  v_shortfall integer;
  v_available integer;
  v_pending_total integer;
  v_supp_id uuid := null;
  v_supp_number text := null;
  v_corr_id uuid;
  v_supp_res jsonb;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Sesi pengguna tidak valid.';
  end if;

  select role, is_active into v_user_role, v_is_active from public.profiles where id = v_user_id;
  if not found or v_is_active is distinct from true or coalesce(v_user_role, '') <> 'admin' then
    raise exception 'Hanya admin aktif yang berhak mencatat koreksi refund.';
  end if;

  if p_refund_id is null or p_expected_amount is null or p_actual_amount is null then
    raise exception 'Parameter koreksi refund tidak lengkap.';
  end if;

  if p_expected_amount < 0 or p_actual_amount < 0 or p_expected_amount = p_actual_amount then
    raise exception 'Nominal seharusnya dan nominal aktual harus valid serta memiliki selisih.';
  end if;

  if p_reason is null or pg_catalog.char_length(pg_catalog.btrim(p_reason)) < 3 then
    raise exception 'Alasan koreksi wajib diisi minimal 3 karakter.';
  end if;

  if p_idempotency_key is null or pg_catalog.char_length(pg_catalog.btrim(p_idempotency_key)) < 8 then
    raise exception 'Kunci idempotensi koreksi wajib diisi (minimal 8 karakter).';
  end if;

  if p_shift_id is not null then
    raise exception 'Parameter p_shift_id tidak digunakan saat mencatat koreksi refund; penyerahan tambahan wajib melalui confirm_cash_refund_handover_atomic.';
  end if;

  select * into v_existing from public.refund_corrections where idempotency_key = pg_catalog.btrim(p_idempotency_key);
  if found then
    if v_existing.refund_id <> p_refund_id
       or v_existing.expected_amount <> p_expected_amount
       or v_existing.actual_amount <> p_actual_amount
       or v_existing.reason <> pg_catalog.btrim(p_reason) then
      raise exception 'Konflik idempotensi koreksi: Kunci "%" telah dipakai untuk parameter koreksi yang berbeda.', pg_catalog.btrim(p_idempotency_key);
    end if;

    return pg_catalog.jsonb_build_object(
      'correction_id', v_existing.id,
      'correction_type', v_existing.correction_type,
      'difference_amount', v_existing.difference_amount,
      'supplemental_refund_id', v_existing.supplemental_refund_id,
      'is_duplicate', true
    );
  end if;

  select * into v_refund from public.refunds where id = p_refund_id;
  if not found then
    raise exception 'Data refund tidak ditemukan.';
  end if;

  if v_refund.approval_status <> 'approved' or v_refund.payout_status <> 'completed' then
    raise exception 'Koreksi hanya dapat dibuat untuk refund yang telah disetujui dan selesai diserahkan.';
  end if;

  select * into v_order from public.orders where id = v_refund.order_id for update;
  perform 1 from public.payments where order_id = v_order.id order by id asc for update;
  select * into v_refund from public.refunds where id = p_refund_id for update;

  select * into v_existing from public.refund_corrections where idempotency_key = pg_catalog.btrim(p_idempotency_key);
  if found then
    if v_existing.refund_id <> p_refund_id
       or v_existing.expected_amount <> p_expected_amount
       or v_existing.actual_amount <> p_actual_amount
       or v_existing.reason <> pg_catalog.btrim(p_reason) then
      raise exception 'Konflik idempotensi koreksi: Kunci "%" telah dipakai untuk parameter koreksi yang berbeda.', pg_catalog.btrim(p_idempotency_key);
    end if;

    return pg_catalog.jsonb_build_object(
      'correction_id', v_existing.id,
      'correction_type', v_existing.correction_type,
      'difference_amount', v_existing.difference_amount,
      'supplemental_refund_id', v_existing.supplemental_refund_id,
      'is_duplicate', true
    );
  end if;

  v_diff := p_actual_amount - p_expected_amount;
  v_type := case when v_diff < 0 then 'under_refund' else 'over_refund' end;

  if v_type = 'under_refund' and p_create_supplemental_refund = true then
    if coalesce(p_supplemental_method, 'cash') <> 'cash' then
      raise exception 'Seluruh refund tambahan wajib menggunakan metode tunai (cash).';
    end if;

    v_shortfall := pg_catalog.abs(v_diff);
    v_pending_total := public.get_order_pending_refund_amount_internal(v_order.id);
    v_available := coalesce(v_order.paid_total, 0) - (coalesce(v_order.refunded_total, 0) + v_pending_total);

    if v_shortfall > v_available then
      raise exception 'Kekurangan pengembalian (Rp %) melebihi sisa batas refundable pesanan (Rp %).', v_shortfall, v_available;
    end if;

    v_supp_number := public.generate_refund_number();

    insert into public.refunds (
      order_id,
      parent_refund_id,
      refund_number,
      refund_type,
      resolution_type,
      refund_method,
      payout_method,
      amount,
      reason,
      reason_category,
      chronology,
      receipt_verified,
      status,
      approval_status,
      payout_status,
      requested_by,
      idempotency_key,
      metadata
    ) values (
      v_order.id,
      p_refund_id,
      v_supp_number,
      case when v_shortfall = v_available and v_pending_total = 0 then 'full' else 'partial' end,
      case when v_shortfall = v_available and v_pending_total = 0 then 'full_refund' else 'partial_refund' end,
      'cash',
      'cash',
      v_shortfall,
      'Refund tambahan (koreksi under_refund ' || v_refund.refund_number || '): ' || pg_catalog.btrim(p_reason),
      v_refund.reason_category,
      'Koreksi kekurangan refund oleh Admin: ' || pg_catalog.btrim(p_reason),
      true,
      'pending',
      'pending_approval',
      'not_required',
      v_user_id,
      pg_catalog.btrim(p_idempotency_key) || '_supp',
      pg_catalog.jsonb_build_object('correction_parent_refund_id', p_refund_id)
    )
    returning id into v_supp_id;

    -- Tetapkan approved + payout_status = 'pending' tanpa memotong kas/shift saat koreksi;
    -- penyerahan tunai wajib dikonfirmasi terpisah lewat confirm_cash_refund_handover_atomic.
    v_supp_res := public.execute_refund_approval_internal(
      v_supp_id,
      v_user_id,
      v_user_role,
      null,
      null::uuid,
      'Refund tunai tambahan dari koreksi under_refund (menunggu penyerahan tunai)'
    );
  end if;

  insert into public.refund_corrections (
    refund_id,
    expected_amount,
    actual_amount,
    difference_amount,
    correction_type,
    supplemental_refund_id,
    follow_up_status,
    follow_up_notes,
    reason,
    idempotency_key,
    created_by
  ) values (
    p_refund_id,
    p_expected_amount,
    p_actual_amount,
    v_diff,
    v_type,
    v_supp_id,
    'open',
    nullif(pg_catalog.btrim(coalesce(p_follow_up_notes, '')), ''),
    pg_catalog.btrim(p_reason),
    pg_catalog.btrim(p_idempotency_key),
    v_user_id
  )
  returning id into v_corr_id;

  insert into public.audit_logs (
    action,
    user_id,
    entity,
    entity_id,
    details
  ) values (
    'order.refund_corrected',
    v_user_id,
    'refund_correction',
    v_corr_id::text,
    pg_catalog.jsonb_build_object(
      'correction_id', v_corr_id,
      'refund_id', p_refund_id,
      'refund_number', v_refund.refund_number,
      'order_id', v_order.id,
      'correction_type', v_type,
      'expected_amount', p_expected_amount,
      'actual_amount', p_actual_amount,
      'difference_amount', v_diff,
      'supplemental_refund_id', v_supp_id,
      'reason', pg_catalog.btrim(p_reason)
    )
  );

  return pg_catalog.jsonb_build_object(
    'correction_id', v_corr_id,
    'refund_id', p_refund_id,
    'correction_type', v_type,
    'expected_amount', p_expected_amount,
    'actual_amount', p_actual_amount,
    'difference_amount', v_diff,
    'supplemental_refund_id', v_supp_id,
    'supplemental_refund_number', v_supp_number,
    'is_duplicate', false
  );
end;
$$;

revoke all on function public.record_refund_correction_atomic(uuid, integer, integer, text, boolean, text, uuid, text, text) from public, anon;
grant execute on function public.record_refund_correction_atomic(uuid, integer, integer, text, boolean, text, uuid, text, text) to authenticated, service_role;


-- -----------------------------------------------------------------------------
-- 7. HIGH-02: LARANG PEMBATALAN SETELAH APPROVAL ADMIN (KEPUTUSAN FINAL)
--    Hanya pengajuan berstatus 'pending_approval' yang dapat dibatalkan:
--    - Kasir hanya dapat membatalkan pengajuan miliknya sendiri.
--    - Admin tidak dapat membatalkan pengajuan yang sudah 'approved'.
--    - Tidak membalik stok atau menghapus kds_item_cancellations.
-- -----------------------------------------------------------------------------
create or replace function public.cancel_order_refund_atomic(
  p_refund_id uuid,
  p_cancellation_reason text,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_user_role text;
  v_is_active boolean;
  v_pre_refund record;
  v_refund record;
  v_order record;
  v_now timestamptz := pg_catalog.now();
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Sesi pengguna tidak valid.';
  end if;

  select role, is_active into v_user_role, v_is_active
  from public.profiles
  where id = v_user_id;

  if not found or v_is_active is distinct from true or coalesce(v_user_role, '') not in ('admin', 'kasir') then
    raise exception 'Hanya admin atau kasir aktif yang dapat membatalkan pengajuan refund.';
  end if;

  if p_refund_id is null then
    raise exception 'ID pengajuan refund wajib diisi.';
  end if;

  if p_cancellation_reason is null or pg_catalog.char_length(pg_catalog.btrim(p_cancellation_reason)) < 3 then
    raise exception 'Alasan pembatalan wajib diisi minimal 3 karakter.';
  end if;

  select * into v_pre_refund from public.refunds where id = p_refund_id;
  if not found then
    raise exception 'Data pengajuan refund tidak ditemukan.';
  end if;

  -- Lock kanonikal L3 -> L7
  select id, order_number into v_order from public.orders where id = v_pre_refund.order_id for update;

  select * into v_refund
  from public.refunds
  where id = p_refund_id
  for update;

  if v_refund.approval_status = 'cancelled' then
    return pg_catalog.jsonb_build_object(
      'refund_id', v_refund.id,
      'refund_number', v_refund.refund_number,
      'approval_status', 'cancelled',
      'status', 'cancelled',
      'is_duplicate', true
    );
  end if;

  if v_refund.payout_status = 'completed' or v_refund.status = 'completed' then
    raise exception 'Refund yang sudah selesai dikembalikan tidak dapat dibatalkan atau dihapus.';
  end if;

  if v_refund.approval_status = 'approved' then
    raise exception 'Pembatalan ditolak: Persetujuan Admin bersifat final dan pengajuan % berstatus approved (pencairan: %). Gunakan mekanisme Koreksi Nominal setelah penyerahan tunai selesai bila diperlukan.',
      v_refund.refund_number, v_refund.payout_status;
  end if;

  if v_refund.approval_status <> 'pending_approval' then
    raise exception 'Pengajuan berstatus % tidak dapat dibatalkan.', v_refund.approval_status;
  end if;

  if v_user_role = 'kasir' and v_refund.requested_by <> v_user_id then
    raise exception 'Kasir hanya dapat membatalkan pengajuan refund miliknya sendiri.';
  end if;

  update public.refunds
  set
    approval_status = 'cancelled',
    payout_status = 'not_required',
    status = 'cancelled',
    cancellation_reason = pg_catalog.btrim(p_cancellation_reason),
    cancelled_by = v_user_id,
    cancelled_at = v_now,
    updated_at = v_now
  where id = p_refund_id;

  if v_refund.resolution_type = 'replacement' then
    update public.order_replacements
    set status = 'cancelled', updated_at = v_now
    where refund_id = p_refund_id
      and status = 'pending_approval';
  end if;

  if v_refund.requested_by <> v_user_id then
    perform public.notify_user_internal(
      v_refund.requested_by,
      'refund_cancelled',
      'Pengajuan Refund Dibatalkan Admin',
      pg_catalog.format('Pengajuan %s (#%s) dibatalkan. Alasan: %s', v_refund.refund_number, coalesce(v_order.order_number, '-'), pg_catalog.btrim(p_cancellation_reason)),
      'refund',
      p_refund_id::text,
      pg_catalog.jsonb_build_object('cancellation_reason', pg_catalog.btrim(p_cancellation_reason))
    );
  end if;

  insert into public.audit_logs (
    action,
    user_id,
    entity,
    entity_id,
    details
  ) values (
    'order.refund_cancelled',
    v_user_id,
    'refund',
    p_refund_id::text,
    pg_catalog.jsonb_build_object(
      'refund_id', p_refund_id,
      'refund_number', v_refund.refund_number,
      'previous_approval_status', v_refund.approval_status,
      'cancellation_reason', pg_catalog.btrim(p_cancellation_reason),
      'cancelled_by_role', v_user_role
    )
  );

  return pg_catalog.jsonb_build_object(
    'refund_id', p_refund_id,
    'refund_number', v_refund.refund_number,
    'approval_status', 'cancelled',
    'status', 'cancelled',
    'is_duplicate', false
  );
end;
$$;

revoke all on function public.cancel_order_refund_atomic(uuid, text, text) from public, anon;
grant execute on function public.cancel_order_refund_atomic(uuid, text, text) to authenticated, service_role;


-- -----------------------------------------------------------------------------
-- 8. MEDIUM-02: PENUTUPAN SESI MEJA & STATUS SESI PADA FULL REFUND
--    - Menahan penutupan sesi bila ada refund moneter approved yang menunggu
--      penyerahan uang tunai (atau status rekonsiliasi historis).
--    - Mengizinkan penutupan bila refund masih pending_approval, replacement,
--      atau sudah completed diserahkan.
--    - Menjaga sync_dining_table_status_internal menandai sesi sebagai 'closed'
--      (bukan 'cancelled') bila sesi pernah memiliki transaksi lunas/refunded.
-- -----------------------------------------------------------------------------
create or replace function public.sync_dining_table_status_internal(
  p_table_id uuid,
  p_session_id uuid,
  p_actor_id uuid
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_table record;
  v_session record;

  v_unpaid_count integer := 0;
  v_paid_count integer := 0;
  v_settled_history_count integer := 0;

  v_target_status text;
  v_closed_session_status text;
begin
  if p_table_id is null
     or p_session_id is null then
    return null;
  end if;

  -- Lock 1: dining_tables
  select *
  into v_table
  from public.dining_tables
  where id = p_table_id
  for update;

  if not found or not v_table.is_active then
    return null;
  end if;

  -- Lock 2: dining_sessions
  select *
  into v_session
  from public.dining_sessions
  where id = p_session_id
  for update;

  if not found
     or v_session.status <> 'open'
     or v_session.table_id <> p_table_id then
    return null;
  end if;

  -- Pesanan yang belum lunas
  select count(*)
  into v_unpaid_count
  from public.orders
  where dining_session_id = p_session_id
    and coalesce(order_kind, 'standard') = 'standard'
    and status in (
      'awaiting_payment',
      'partially_paid'
    );

  -- Pesanan yang masih aktif / sudah lunas / selesai
  select count(*)
  into v_paid_count
  from public.orders
  where dining_session_id = p_session_id
    and coalesce(order_kind, 'standard') = 'standard'
    and status in (
      'paid',
      'completed'
    );

  if v_unpaid_count > 0 then

    v_target_status := 'awaiting_payment';

  elsif v_paid_count > 0 then

    v_target_status := 'occupied';

  else

    -- Cek apakah sesi ini pernah memiliki pembayaran/pesanan selesai atau direfund penuh.
    -- Bila ya, sesi berstatus 'closed' (bukan 'cancelled'). Hanya sesi yang batal sebelum
    -- pernah lunas yang ditandai 'cancelled'.
    select count(*)
    into v_settled_history_count
    from public.orders
    where dining_session_id = p_session_id
      and coalesce(order_kind, 'standard') = 'standard'
      and (
        status = 'refunded'
        or coalesce(paid_total, 0) > 0
      );

    v_closed_session_status := case
      when v_settled_history_count > 0 then 'closed'
      else 'cancelled'
    end;

    v_target_status := 'empty';

    update public.dining_sessions
    set
      status = v_closed_session_status,
      closed_at = pg_catalog.now(),
      closed_by = p_actor_id,
      updated_at = pg_catalog.now()
    where id = p_session_id
      and status = 'open';

  end if;

  update public.dining_tables
  set
    status = v_target_status,
    updated_at = pg_catalog.now()
  where id = p_table_id;

  return v_target_status;
end;
$$;

revoke all
  on function public.sync_dining_table_status_internal(uuid, uuid, uuid)
  from public, anon, authenticated, service_role;


create or replace function public.get_dining_session_summary(
  p_table_id uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_role text;
  v_session record;
  v_table record;
  v_summary record;
  v_orders jsonb := '[]'::jsonb;
  v_reserved_alloc_count integer := 0;
  v_pending_trx_count integer := 0;
  v_processing_webhook_count integer := 0;
  v_pending_refund_count integer := 0;
  v_session_pending_refund_total integer := 0;
  v_can_close boolean := false;
  v_blocking_reason text := null;
begin
  v_user_role := public.current_user_role();
  if coalesce(v_user_role, '') not in ('admin', 'kasir') then
    raise exception 'Hanya admin atau kasir yang berhak mengakses ringkasan sesi meja.';
  end if;

  select * into v_table
  from public.dining_tables
  where id = p_table_id;

  if not found then
    return null;
  end if;

  select * into v_session
  from public.dining_sessions
  where table_id = p_table_id
    and status = 'open'
  limit 1;

  if not found or v_session.id is null then
    return pg_catalog.jsonb_build_object(
      'table_id', v_table.id,
      'table_name', v_table.name,
      'table_status', v_table.status,
      'has_active_session', false
    );
  end if;

  select pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object(
      'id', o.id,
      'order_number', o.order_number,
      'status', o.status,
      'payment_status', o.payment_status,
      'kds_status', o.kds_status,
      'subtotal', o.subtotal,
      'discount_total', o.discount_total,
      'tax_total', o.tax_total,
      'service_total', o.service_total,
      'grand_total', o.grand_total,
      'paid_total', o.paid_total,
      'refunded_total', coalesce(o.refunded_total, 0),
      'remaining_balance', (o.grand_total - o.paid_total),
      'created_at', o.created_at
    ) order by o.created_at asc
  ) into v_orders
  from public.orders o
  where o.dining_session_id = v_session.id
    and coalesce(o.order_kind, 'standard') = 'standard';

  select
    count(*) as total_orders,
    count(*) filter (where status in ('awaiting_payment', 'partially_paid')) as unpaid_orders_count,
    count(*) filter (where status = 'paid') as uncompleted_orders_count,
    count(*) filter (where kds_status in ('queued', 'preparing', 'ready')) as active_kds_count,
    count(*) filter (where status = 'completed') as completed_orders_count,
    count(*) filter (where status in ('cancelled', 'refunded')) as closed_orders_count,
    coalesce(sum(subtotal) filter (where status not in ('cancelled', 'refunded')), 0) as session_subtotal,
    coalesce(sum(discount_total) filter (where status not in ('cancelled', 'refunded')), 0) as session_discount_total,
    coalesce(sum(tax_total) filter (where status not in ('cancelled', 'refunded')), 0) as session_tax_total,
    coalesce(sum(service_total) filter (where status not in ('cancelled', 'refunded')), 0) as session_service_total,
    coalesce(sum(grand_total) filter (where status not in ('cancelled', 'refunded')), 0) as session_grand_total,
    coalesce(sum(paid_total) filter (where status not in ('cancelled', 'refunded')), 0) as session_paid_total,
    coalesce(sum(refunded_total), 0) as session_refunded_total
  into v_summary
  from public.orders
  where dining_session_id = v_session.id
    and coalesce(order_kind, 'standard') = 'standard';

  -- Refund moneter yang sudah disetujui (approval_status = 'approved') tetapi
  -- pencairannya belum selesai (handover tunai pending / status gateway historis)
  -- wajib menahan penutupan sesi meja.
  select
    count(*)::integer,
    coalesce(sum(
      case
        when exists (select 1 from public.refund_payout_allocations a where a.refund_id = r.id) then
          coalesce((
            select sum(a.amount)
            from public.refund_payout_allocations a
            where a.refund_id = r.id
              and a.payout_status in ('pending', 'processing', 'reconciliation_required')
          ), 0)
        else r.amount
      end
    ), 0)::integer
  into v_pending_refund_count, v_session_pending_refund_total
  from public.refunds r
  join public.orders o on o.id = r.order_id
  where o.dining_session_id = v_session.id
    and r.approval_status = 'approved'
    and r.resolution_type <> 'replacement'
    and r.status = 'pending'
    and r.payout_status in ('pending', 'processing', 'reconciliation_required');

  select count(*)::integer into v_reserved_alloc_count
  from public.order_allocations oa
  join public.orders o on o.id = oa.order_id
  where o.dining_session_id = v_session.id
    and oa.allocation_status = 'reserved';

  select count(*)::integer into v_pending_trx_count
  from public.midtrans_transactions mt
  join public.orders o on o.id = mt.order_id
  where o.dining_session_id = v_session.id
    and mt.lifecycle_status in (
      'initiated', 'token_created', 'pending', 'capture_challenge', 'reconciliation_required'
    );

  select count(*)::integer into v_processing_webhook_count
  from public.midtrans_webhook_events mwe
  join public.midtrans_transactions mt on mt.midtrans_order_id = mwe.midtrans_order_id
  join public.orders o on o.id = mt.order_id
  where o.dining_session_id = v_session.id
    and mwe.processing_result in ('received', 'processing');

  if coalesce(v_summary.unpaid_orders_count, 0) > 0 then
    v_can_close := false;
    v_blocking_reason := 'Terdapat pesanan yang belum lunas.';
  elsif (coalesce(v_summary.session_grand_total, 0) - coalesce(v_summary.session_paid_total, 0)) > 0 then
    v_can_close := false;
    v_blocking_reason := 'Masih ada sisa tagihan belum dibayar.';
  elsif v_reserved_alloc_count > 0 then
    v_can_close := false;
    v_blocking_reason := 'Terdapat alokasi pembayaran split bill yang masih berstatus reserved.';
  elsif v_pending_trx_count > 0 then
    v_can_close := false;
    v_blocking_reason := 'Terdapat transaksi gateway Midtrans yang masih aktif / belum selesai.';
  elsif v_processing_webhook_count > 0 then
    v_can_close := false;
    v_blocking_reason := 'Terdapat notifikasi pembayaran webhook Midtrans yang sedang diproses.';
  elsif v_pending_refund_count > 0 then
    v_can_close := false;
    v_blocking_reason := 'Terdapat refund tunai yang sudah disetujui dan masih menunggu penyerahan uang tunai kepada pelanggan.';
  elsif coalesce(v_summary.uncompleted_orders_count, 0) > 0 then
    v_can_close := false;
    v_blocking_reason := 'Terdapat pesanan lunas yang belum diserahkan ke pelanggan.';
  elsif coalesce(v_summary.active_kds_count, 0) > 0 then
    v_can_close := false;
    v_blocking_reason := 'Terdapat pesanan yang masih diproses dapur atau siap diambil.';
  else
    v_can_close := true;
    v_blocking_reason := null;
  end if;

  return pg_catalog.jsonb_build_object(
    'table_id', v_table.id,
    'table_name', v_table.name,
    'table_status', v_table.status,
    'has_active_session', true,
    'session_id', v_session.id,
    'opened_at', v_session.opened_at,
    'total_orders', coalesce(v_summary.total_orders, 0),
    'unpaid_orders_count', coalesce(v_summary.unpaid_orders_count, 0),
    'uncompleted_orders_count', coalesce(v_summary.uncompleted_orders_count, 0),
    'completed_orders_count', coalesce(v_summary.completed_orders_count, 0),
    'closed_orders_count', coalesce(v_summary.closed_orders_count, 0),
    'reserved_allocations_count', v_reserved_alloc_count,
    'pending_midtrans_transactions_count', v_pending_trx_count,
    'processing_webhooks_count', v_processing_webhook_count,
    'pending_refund_count', v_pending_refund_count,
    'session_subtotal', coalesce(v_summary.session_subtotal, 0),
    'session_discount_total', coalesce(v_summary.session_discount_total, 0),
    'session_tax_total', coalesce(v_summary.session_tax_total, 0),
    'session_service_total', coalesce(v_summary.session_service_total, 0),
    'session_grand_total', coalesce(v_summary.session_grand_total, 0),
    'session_paid_total', coalesce(v_summary.session_paid_total, 0),
    'session_refunded_total', coalesce(v_summary.session_refunded_total, 0),
    'session_pending_refund_total', v_session_pending_refund_total,
    'session_remaining_balance', greatest(0, (coalesce(v_summary.session_grand_total, 0) - coalesce(v_summary.session_paid_total, 0))),
    'can_close_session', v_can_close,
    'blocking_reason', v_blocking_reason,
    'orders', coalesce(v_orders, '[]'::jsonb)
  );
end;
$$;

revoke all on function public.get_dining_session_summary(uuid) from public, anon;
grant execute on function public.get_dining_session_summary(uuid) to authenticated, service_role;


create or replace function public.close_dining_session_atomic(
  p_table_id uuid,
  p_session_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_user_role text;
  v_table record;
  v_session record;
  v_unpaid_count integer := 0;
  v_remaining_balance integer := 0;
  v_reserved_alloc_count integer := 0;
  v_pending_trx_count integer := 0;
  v_processing_webhook_count integer := 0;
  v_pending_refund_count integer := 0;
  v_uncompleted_order_count integer := 0;
  v_active_kds_count integer := 0;
  v_total_orders integer := 0;
  v_now timestamptz := pg_catalog.now();
begin
  v_user_id := auth.uid();
  v_user_role := public.current_user_role();

  if v_user_id is null or coalesce(v_user_role, '') not in ('admin', 'kasir') then
    raise exception 'Hanya admin atau kasir yang berhak menutup kunjungan meja.';
  end if;

  if p_table_id is null or p_session_id is null then
    raise exception 'Parameter meja dan sesi kunjungan wajib diisi.';
  end if;

  -- Lock hierarkis kanonikal: L1 -> L2 -> L3 -> L4 -> L5 -> L7
  select * into v_table
  from public.dining_tables
  where id = p_table_id
  for update;

  if not found or not v_table.is_active then
    raise exception 'Meja tidak ditemukan atau sedang tidak aktif.';
  end if;

  select * into v_session
  from public.dining_sessions
  where id = p_session_id
  for update;

  if not found then
    raise exception 'Sesi kunjungan tidak ditemukan.';
  end if;

  if v_session.table_id <> p_table_id then
    raise exception 'Sesi kunjungan tidak sesuai dengan meja yang dipilih.';
  end if;

  if v_session.status <> 'open' then
    raise exception 'Sesi kunjungan sudah tidak aktif (status: %).', v_session.status;
  end if;

  perform 1
  from public.orders
  where dining_session_id = p_session_id
  order by id asc
  for update;

  perform 1
  from public.order_allocations oa
  join public.orders o on o.id = oa.order_id
  where o.dining_session_id = p_session_id
  order by oa.id asc
  for update;

  perform 1
  from public.midtrans_transactions mt
  join public.orders o on o.id = mt.order_id
  where o.dining_session_id = p_session_id
  order by mt.id asc
  for update;

  perform 1
  from public.refunds r
  join public.orders o on o.id = r.order_id
  where o.dining_session_id = p_session_id
  order by r.id asc
  for update;

  select count(*)::integer into v_unpaid_count
  from public.orders
  where dining_session_id = p_session_id
    and coalesce(order_kind, 'standard') = 'standard'
    and status in ('awaiting_payment', 'partially_paid');

  if v_unpaid_count > 0 then
    raise exception 'Tidak dapat menutup sesi: Terdapat % pesanan yang belum lunas pada meja ini.', v_unpaid_count;
  end if;

  select coalesce(sum(grand_total - paid_total), 0)::integer into v_remaining_balance
  from public.orders
  where dining_session_id = p_session_id
    and coalesce(order_kind, 'standard') = 'standard'
    and status not in ('cancelled', 'refunded');

  if v_remaining_balance > 0 then
    raise exception 'Tidak dapat menutup sesi: Masih terdapat sisa kewajiban pembayaran sebesar Rp % pada sesi ini.', v_remaining_balance;
  end if;

  select count(*)::integer into v_reserved_alloc_count
  from public.order_allocations oa
  join public.orders o on o.id = oa.order_id
  where o.dining_session_id = p_session_id
    and oa.allocation_status = 'reserved';

  if v_reserved_alloc_count > 0 then
    raise exception 'Tidak dapat menutup sesi: Terdapat alokasi pembayaran split bill yang masih berstatus reserved.';
  end if;

  select count(*)::integer into v_pending_trx_count
  from public.midtrans_transactions mt
  join public.orders o on o.id = mt.order_id
  where o.dining_session_id = p_session_id
    and mt.lifecycle_status in (
      'initiated', 'token_created', 'pending', 'capture_challenge', 'reconciliation_required'
    );

  if v_pending_trx_count > 0 then
    raise exception 'Tidak dapat menutup sesi: Terdapat transaksi gateway Midtrans yang masih aktif / belum mencapai status terminal.';
  end if;

  select count(*)::integer into v_processing_webhook_count
  from public.midtrans_webhook_events mwe
  join public.midtrans_transactions mt on mt.midtrans_order_id = mwe.midtrans_order_id
  join public.orders o on o.id = mt.order_id
  where o.dining_session_id = p_session_id
    and mwe.processing_result in ('received', 'processing');

  if v_processing_webhook_count > 0 then
    raise exception 'Tidak dapat menutup sesi: Terdapat notifikasi pembayaran webhook Midtrans yang sedang diproses.';
  end if;

  select count(*)::integer into v_pending_refund_count
  from public.refunds r
  join public.orders o on o.id = r.order_id
  where o.dining_session_id = p_session_id
    and r.approval_status = 'approved'
    and r.resolution_type <> 'replacement'
    and r.status = 'pending'
    and r.payout_status in ('pending', 'processing', 'reconciliation_required');

  if v_pending_refund_count > 0 then
    raise exception 'Tidak dapat menutup sesi: Terdapat % refund yang sudah disetujui tetapi belum selesai diserahkan kepada pelanggan.', v_pending_refund_count;
  end if;

  select count(*)::integer into v_uncompleted_order_count
  from public.orders
  where dining_session_id = p_session_id
    and coalesce(order_kind, 'standard') = 'standard'
    and status = 'paid';

  if v_uncompleted_order_count > 0 then
    raise exception 'Tidak dapat menutup sesi: Terdapat % pesanan yang sudah lunas tetapi belum selesai diserahkan ke pelanggan (status belum completed).',
      v_uncompleted_order_count;
  end if;

  select count(*)::integer into v_active_kds_count
  from public.orders
  where dining_session_id = p_session_id
    and coalesce(order_kind, 'standard') = 'standard'
    and kds_status in ('queued', 'preparing', 'ready');

  if v_active_kds_count > 0 then
    raise exception 'Tidak dapat menutup sesi: Terdapat pesanan yang masih dalam antrean dapur atau siap diambil (kds_status: queued/preparing/ready).';
  end if;

  select count(*)::integer into v_total_orders
  from public.orders
  where dining_session_id = p_session_id
    and coalesce(order_kind, 'standard') = 'standard';

  update public.dining_sessions
  set
    status = 'closed',
    closed_at = v_now,
    closed_by = v_user_id,
    updated_at = v_now
  where id = p_session_id;

  update public.dining_tables
  set
    status = 'empty',
    updated_at = v_now
  where id = p_table_id;

  insert into public.audit_logs (
    action,
    user_id,
    entity,
    entity_id,
    details
  ) values (
    'table.session_closed',
    v_user_id,
    'dining_session',
    p_session_id::text,
    pg_catalog.jsonb_build_object(
      'table_id', p_table_id,
      'table_name', v_table.name,
      'orders_count', v_total_orders
    )
  );

  return pg_catalog.jsonb_build_object(
    'table_id', p_table_id,
    'session_id', p_session_id,
    'session_status', 'closed',
    'table_status', 'empty',
    'orders_count', v_total_orders,
    'closed_at', v_now
  );
end;
$$;

revoke all on function public.close_dining_session_atomic(uuid, uuid) from public, anon;
grant execute on function public.close_dining_session_atomic(uuid, uuid) to authenticated, service_role;

commit;
