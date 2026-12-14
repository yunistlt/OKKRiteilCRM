import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Похожие заказы (просьба владельца 11.12.2026): подписи по-русски, окно 30
 * дней, совпадение по контакту выше совпадения только по составу.
 */

const rpc = vi.fn();
let cityRows: Array<{ order_id: number; city: string | null }> = [];
vi.mock('@/utils/supabase', () => ({
    supabase: {
        rpc: (...args: any[]) => rpc(...args),
        from: (table: string) => ({
            select: () => ({
                in: async () => (table === 'orders'
                    ? { data: cityRows }
                    : { data: [{ id: 7, first_name: 'Ирина', last_name: 'Гордеева' }] }),
            }),
        }),
    },
}));
vi.mock('@/lib/own-crm/status-code', () => ({
    loadStatusNames: async () => new Map([['dubl-zayavki', 'Дубль заявки'], ['tender', 'Тендер']]),
}));

import { loadDuplicateCandidates, describeMatch, compareCities, DUPLICATE_WINDOW_DAYS } from '@/lib/orders/duplicates';

describe('похожие заказы', () => {
    beforeEach(() => { rpc.mockReset(); cityRows = []; });

    it('окно поиска — 30 дней, и оно уходит в базу', async () => {
        rpc.mockResolvedValue({ data: [], error: null });
        await loadDuplicateCandidates([900000885]);
        expect(DUPLICATE_WINDOW_DAYS).toBe(30);
        expect(rpc).toHaveBeenCalledWith('order_duplicate_candidates_v2', { p_order_ids: [900000885], p_window_days: 30 });
    });

    it('без заказов в базу не ходим', async () => {
        await loadDuplicateCandidates([]);
        expect(rpc).not.toHaveBeenCalled();
    });

    it('совпадение по контакту стоит выше совпадения только по составу', async () => {
        rpc.mockResolvedValue({
            error: null,
            data: [
                { order_id: 1, dup_order_id: 2, dup_number: '900604', dup_status: 'tender', dup_manager_id: null, dup_created_at: '2026-12-01T10:00:00Z', dup_client: 'Транснефть', matched_by: ['items'] },
                { order_id: 1, dup_order_id: 3, dup_number: '900884', dup_status: 'dubl-zayavki', dup_manager_id: 7, dup_created_at: '2026-11-20T10:00:00Z', dup_client: 'ООО Пантес', matched_by: ['phone'] },
            ],
        });
        const found = (await loadDuplicateCandidates([1])).get(1)!;
        expect(found.map((c) => c.orderNumber)).toEqual(['900884', '900604']);
        expect(found[0]).toMatchObject({ statusName: 'Дубль заявки', manager: 'Ирина Гордеева', matchedText: 'тот же телефон' });
    });

    it('два вида: повтор заявки клиента и дубль на тендер с совпавшими позициями (владелец 11.12.2026)', async () => {
        rpc.mockResolvedValue({
            error: null,
            data: [
                { order_id: 1, dup_number: '900863', dup_status: 'tender', dup_created_at: '2026-12-01T10:00:00Z', matched_by: ['items'], kind: 'tender', matched_items: 'Шкаф сушильный ШРС-П-205 — 16 шт.' },
                { order_id: 1, dup_number: '900902', dup_status: 'tender', dup_created_at: '2026-12-02T10:00:00Z', matched_by: ['email'], kind: 'repeat', matched_items: null },
            ],
        });
        const found = (await loadDuplicateCandidates([1])).get(1)!;
        expect(found.find((c) => c.orderNumber === '900863')).toMatchObject({ kind: 'tender', matchedItems: 'Шкаф сушильный ШРС-П-205 — 16 шт.' });
        expect(found.find((c) => c.orderNumber === '900902')).toMatchObject({ kind: 'repeat' });
    });

    it('подписи совпадений — человеческим языком, без кодов', () => {
        expect(describeMatch(['client', 'inn', 'email', 'phone', 'items']))
            .toBe('та же карточка клиента, тот же ИНН, та же почта, тот же телефон, тот же товар и количество');
    });

    it('ошибка базы не прячется', async () => {
        rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
        await expect(loadDuplicateCandidates([1])).rejects.toThrow('Поиск дублей не сработал');
    });

    it('город доставки сравнивается по слову-названию, а не буква в букву', () => {
        expect(compareCities('г. Тюмень,', 'Тюмень.СНТ')).toBe('same');
        expect(compareCities('Санкт Петербург', 'Санкт Петербург, Кемерово')).toBe('same');
        expect(compareCities('Барнаул', 'Екатеринбург')).toBe('different');
        expect(compareCities('респ. Коми', 'Тюмень')).toBe('different');
        expect(compareCities('', 'Тюмень')).toBe('unknown');
        expect(compareCities(null, null)).toBe('unknown');
    });

    it('дубль на тендер: другой город — не дубль, пустой город — показываем с пометкой (владелец 14.12.2026)', async () => {
        cityRows = [
            { order_id: 1, city: 'Тюмень' },
            { order_id: 2, city: 'г. Тюмень,' },
            { order_id: 3, city: 'Барнаул' },
            { order_id: 4, city: null },
        ];
        const base = { order_id: 1, dup_status: 'tender', dup_created_at: '2026-12-01T10:00:00Z', matched_by: ['items'], kind: 'tender', matched_items: 'Шкаф ШС-4 — 2 шт.' };
        rpc.mockResolvedValue({
            error: null,
            data: [
                { ...base, dup_order_id: 2, dup_number: '900903' },
                { ...base, dup_order_id: 3, dup_number: '900654' },
                { ...base, dup_order_id: 4, dup_number: '900700' },
            ],
        });
        const found = (await loadDuplicateCandidates([1])).get(1)!;
        expect(found.map((c) => c.orderNumber).sort()).toEqual(['900700', '900903']);
        expect(found.find((c) => c.orderNumber === '900903')).toMatchObject({ cityMatch: 'same', deliveryCity: 'г. Тюмень,' });
        expect(found.find((c) => c.orderNumber === '900700')).toMatchObject({ cityMatch: 'unknown' });
    });
});

describe('кнопка «Поиск дубля» — по группе статуса', () => {
    it('открыта, пока заявка не решена', async () => {
        const { canSearchDuplicates } = await import('@/lib/orders/duplicates');
        expect(canSearchDuplicates('Новый')).toBe(true);
        expect(canSearchDuplicates('Согласование')).toBe(true);
        expect(canSearchDuplicates('Тендер')).toBe(true);
    });
    it('закрыта с оплаты и дальше и без группы', async () => {
        const { canSearchDuplicates } = await import('@/lib/orders/duplicates');
        expect(canSearchDuplicates('На оплате')).toBe(false);
        expect(canSearchDuplicates('Производство')).toBe(false);
        expect(canSearchDuplicates('Отменен')).toBe(false);
        expect(canSearchDuplicates(null)).toBe(false);
    });
});

describe('заготовка свободного поиска дубля', () => {
    it('позиция без скобок и город', async () => {
        const { suggestDuplicateQuery } = await import('@/lib/orders/duplicates');
        expect(suggestDuplicateQuery('Камерная электропечь с выкатным подом (1100 °C, садка 1000 кг)', 'Омск'))
            .toBe('Камерная электропечь с выкатным подом омск');
        expect(suggestDuplicateQuery('Печь СНОЛЭКС-900/1250', 'г. Тюмень,')).toBe('Печь СНОЛЭКС-900/1250 тюмень');
        expect(suggestDuplicateQuery(null, null)).toBe('');
    });
});
