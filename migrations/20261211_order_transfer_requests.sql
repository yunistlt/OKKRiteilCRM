-- Просьбы менеджеров перевести заказ — и решение Семёна по каждой.
--
-- Решение владельца 11.12.2026: менеджеры больше не переводят заказы сами.
-- Пишут обоснование, Семён сверяет его с базой и переводит только если оно
-- подтверждается. Принимает три причины: постоянный клиент того, кому
-- переводят; дубль / дело по другому заказу этого клиента; та, кому переводят,
-- уже работала с клиентом. «По очереди» не принимается — очереди в базе нет,
-- проверить нечем.
--
-- Здесь лежат ВСЕ просьбы, включая отказы: по отказам видно, где менеджеры
-- спорят с раздачей. Сам состоявшийся перевод, как и раньше, пишется ещё и в
-- order_manager_transfers.
CREATE TABLE IF NOT EXISTS public.order_transfer_requests (
    id              bigserial PRIMARY KEY,
    order_id        bigint NOT NULL,
    order_number    text,
    from_manager_id bigint,
    to_manager_id   bigint NOT NULL,
    reason          text NOT NULL,
    requested_by    text,
    -- 'accepted' | 'rejected'
    decision        text NOT NULL,
    -- Ответ Семёна человеку, по-русски.
    answer          text,
    -- На что сослалась менеджер: permanent_client | order_ref | first_contact
    claimed         text[] NOT NULL DEFAULT '{}',
    -- Какие факты нашлись в базе.
    evidence        jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS order_transfer_requests_order_idx
    ON public.order_transfer_requests (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS order_transfer_requests_created_idx
    ON public.order_transfer_requests (created_at DESC);

COMMENT ON TABLE public.order_transfer_requests IS
    'Просьбы менеджеров перевести заказ и решение Семёна (принял / отказал) с фактами';
