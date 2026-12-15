import { describe, it, expect, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));
vi.mock('@/utils/openai', () => ({ getOpenAIClient: () => null, isOpenAIConfigured: () => false }));

const { stable, snapshotOf, keepContactOrder } = await import('@/lib/sales-rop/anna-client-dev');

describe('Анна: очередь клиентов развития', () => {
    it('снимок из базы с другим порядком полей не считается изменённым', () => {
        // База хранит jsonb в своём порядке ключей: без этого Анна каждый день
        // переписывала бы тысячи одинаковых строк на слабом диске.
        const ours = { client_key: '7710140679', card_ids: [1, 2], total_summ: 10, entity_names: ['А'] };
        const fromDb = { card_ids: [1, 2], client_key: '7710140679', entity_names: ['А'], total_summ: 10 };
        expect(stable(ours)).toBe(stable(fromDb));
        expect(stable({ ...ours, total_summ: 11 })).not.toBe(stable(fromDb));
        expect(stable({ ...ours, card_ids: [2, 1] })).not.toBe(stable(fromDb));
    });

    it('в снимке — дата последней покупки, а не «дней назад»', () => {
        // «Дней назад» устаревает каждый день; Роман считает их на день выдачи.
        const snap = snapshotOf({ client_key: 'k', days_since: 10 } as any, new Date('2026-12-14T09:00:00Z'));
        expect(snap.last_purchase_on).toBe('2026-12-04');
        expect('days_since' in snap).toBe(false);
        expect(snapshotOf({ client_key: 'k', days_since: null } as any, new Date()).last_purchase_on).toBeNull();
    });

    it('обновление снимка не меняет заказ, по которому решили звонить', () => {
        const next = keepContactOrder(
            { client_key: 'k', total_summ: 20, last_order_id: 2, last_order_number: '2' } as any,
            { client_key: 'k', total_summ: 10, last_order_id: 1, last_order_number: '1' } as any,
        );
        expect(next).toMatchObject({ total_summ: 20, last_order_id: 1, last_order_number: '1' });
    });
});
