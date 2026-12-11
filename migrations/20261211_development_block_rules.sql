-- Кого ставить в «Развитие клиентов» — правила владельца (Андрей, 11.12.2026).
--
-- Повод: 11.12 Евгении Матвеевой в блок пришло ООО «КРЦ» — один отменённый
-- заказ 2024 года, ни ИНН, ни покупок. Отбор напоминаний о клиенте отдавал
-- половину мест тем, кто ни разу не купил, без всякого отсева.
--
-- Правила:
--   * покупавшие — берём, как и раньше;
--   * «считали» (посчитали, не купил) с ИНН — только если выручка компании по
--     ФНС не ниже `dev_schitali_min_revenue` (500 млн ₽);
--   * ИП (ИНН из 12 цифр или «ИП …» в названии) из «считали» не берём;
--   * «считали» без ИНН, а также компании, чья отчётность в ФНС закрыта
--     (Уралвагонзавод и т. п.), — только если просчёт не меньше
--     `dev_schitali_min_quote` (1 млн ₽);
--   * компанию с ИНН, которую ещё не проверили в ФНС, ждём проверки;
--   * «обращался» (до просчёта не дошло) — в блок не попадает;
--   * срока давности у просчёта нет.
--
-- Выручку приносит ночное обогащение (`/api/cron/rop-enrich`) из ФНС; пока
-- её нет — «считали» с ИНН в блок не идут.

ALTER TABLE public.sales_client_relation
    ADD COLUMN IF NOT EXISTS revenue_checked_at timestamptz;

INSERT INTO public.sales_rop_settings (key, value, comment) VALUES
    ('dev_schitali_min_revenue', '500000000',
     'Развитие клиентов: «считали» с ИНН берём при годовой выручке по ФНС от этой суммы, ₽'),
    ('dev_schitali_min_quote', '1000000',
     'Развитие клиентов: «считали» без ИНН берём при сумме просчёта от этой суммы, ₽')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.sales_client_touch_candidates(p_today date, p_per_group integer DEFAULT 5)
 RETURNS TABLE(client_key text, client_name text, manager_id bigint, stage text, orders_count integer, total_summ numeric, days_since integer, last_order_id bigint, last_order_number text, last_order_amount numeric, activity text, branches integer, potential numeric)
 LANGUAGE sql
 STABLE
AS $function$
    WITH cfg AS (
        SELECT
            coalesce((SELECT nullif(value, '')::numeric FROM public.sales_rop_settings
                       WHERE key = 'dev_schitali_min_revenue'), 500000000) AS min_revenue,
            coalesce((SELECT nullif(value, '')::numeric FROM public.sales_rop_settings
                       WHERE key = 'dev_schitali_min_quote'), 1000000) AS min_quote
    ),
    ranked AS (
        SELECT r.*,
               GREATEST(r.total_summ, r.last_order_amount) * r.potential AS weight,
               row_number() OVER (
                   PARTITION BY r.manager_id, (r.stage = 'kupil')
                   ORDER BY GREATEST(r.total_summ, r.last_order_amount) * r.potential DESC,
                            r.last_touch_at ASC NULLS LAST
               ) AS rn
          FROM public.sales_client_relation r
          CROSS JOIN cfg
          LEFT JOIN public.orders o ON o.order_id = r.last_order_id
         WHERE NOT r.muted
           AND NOT r.has_open_deal
           AND r.manager_id IS NOT NULL
           AND r.next_contact_at <= p_today
           -- Колонка, а не raw_payload: чтение JSON 15 тыс. заказов шло 7 с.
           AND (o.data_kontakta IS NULL OR o.data_kontakta <= p_today)
           AND (
               r.stage = 'kupil'
               OR (r.stage = 'schitali' AND CASE
                       -- ИП: бухотчётность не сдают, правило владельца — не берём.
                       WHEN btrim(r.inn) ~ '^\d{12}$' THEN false
                       -- ИП без ИНН в карточке — видно по названию.
                       WHEN lower(r.client_name) ~ '^\s*(ип\s|индивидуальный предприниматель)' THEN false
                       -- Выручка известна — решает она.
                       WHEN btrim(r.inn) ~ '^\d{10}$' AND r.revenue IS NOT NULL
                           THEN r.revenue >= cfg.min_revenue
                       -- Компания, в ФНС ещё не проверена: ждём проверки.
                       WHEN btrim(r.inn) ~ '^\d{10}$' AND r.revenue_checked_at IS NULL
                           THEN false
                       -- Без ИНН или отчётность закрыта — по сумме просчёта.
                       ELSE r.last_order_amount >= cfg.min_quote
                   END)
           )
    )
    SELECT client_key, client_name, manager_id, stage, orders_count, total_summ,
           EXTRACT(DAY FROM now() - last_touch_at)::int,
           last_order_id, last_order_number, last_order_amount,
           activity, branches, potential
      FROM ranked
     WHERE rn <= p_per_group
     ORDER BY weight DESC;
$function$;
