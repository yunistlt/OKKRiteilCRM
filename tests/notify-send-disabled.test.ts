import { beforeEach, describe, expect, it, vi } from 'vitest';

const deliver = vi.fn();
const route = { enabled: true, token: '', chatId: '' };

vi.mock('@/lib/notify/consultant-chat', () => ({ deliverToConsultantChat: (...a: unknown[]) => deliver(...a) }));
vi.mock('@/lib/notify/route', () => ({
    resolveRoute: async () => route,
    chatIdForTarget: async () => null,
}));

import { sendNotification } from '@/lib/notify/send';

describe('sendNotification: выключатель действует на все пути', () => {
    beforeEach(() => {
        deliver.mockReset();
        deliver.mockResolvedValue(true);
    });

    it('выключенный тип не уходит даже в чат с Семёном', async () => {
        route.enabled = false;
        const res = await sendNotification('sales.plan_daily_dm', 'план', { managerId: 10 } as any);
        expect(res).toEqual({ sent: false, skipped: 'disabled' });
        expect(deliver).not.toHaveBeenCalled();
    });

    it('включённый тип менеджеру уходит в чат с Семёном', async () => {
        route.enabled = true;
        const res = await sendNotification('sales.plan_daily_dm', 'план', { managerId: 10 } as any);
        expect(res).toEqual({ sent: true, channel: 'consultant_chat' });
        expect(deliver).toHaveBeenCalledTimes(1);
    });
});
