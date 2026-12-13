import { describe, it, expect, vi } from 'vitest';

// Заказ 501 ведёт Лена (98), заказ 900 завёл менеджер развития (139).
const managerOf: Record<number, number> = { 501: 98, 900: 139 };
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: () => {
            let key = 0;
            const q: any = {
                select: () => q,
                or: (expr: string) => { key = Number(/order_id\.eq\.(\d+)/.exec(expr)?.[1]); return q; },
                limit: () => q,
                maybeSingle: async () => ({ data: managerOf[key] ? { manager_id: managerOf[key] } : null }),
            };
            return q;
        },
    },
}));

const { clientDevForeignOrder } = await import('@/lib/own-crm/client-dev-guard');
const dev = { user: { role: 'client_dev', retail_crm_manager_id: 139 } };

describe('менеджер развития не пишет в чужие заказы', () => {
    it('чужой заказ — отказ', async () => {
        const res = await clientDevForeignOrder(dev, 501);
        expect(res?.status).toBe(403);
    });
    it('свой заказ — можно', async () => {
        expect(await clientDevForeignOrder(dev, 900)).toBeNull();
    });
    it('менеджера ОП проверка не касается', async () => {
        expect(await clientDevForeignOrder({ user: { role: 'manager', retail_crm_manager_id: 10 } }, 501)).toBeNull();
    });
});
