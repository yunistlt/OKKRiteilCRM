/**
 * Менеджер по развитию не создаёт и не отправляет счета и КП Ловца лидов —
 * это новые заявки и чужие заказы (владелец 13.12.2026, 14.12.2026).
 */
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { clientDevNoLeads } from '@/lib/own-crm/client-dev-guard';

const WRITE_ROUTES = [
    'app/api/lead-catcher/invoices/route.ts',
    'app/api/lead-catcher/invoices/[id]/route.ts',
    'app/api/lead-catcher/invoices/[id]/send/route.ts',
    'app/api/lead-catcher/proposals/route.ts',
    'app/api/lead-catcher/proposals/[id]/send/route.ts',
];

describe('Ловец лидов закрыт для менеджера по развитию', () => {
    it('client_dev получает 403, менеджер ОП — проходит', () => {
        expect(clientDevNoLeads({ user: { role: 'client_dev' } })?.status).toBe(403);
        expect(clientDevNoLeads({ user: { role: 'manager' } })).toBeNull();
    });

    it.each(WRITE_ROUTES)('%s проверяет роль в каждом пишущем методе', (file) => {
        const src = fs.readFileSync(path.join(process.cwd(), file), 'utf8');
        const handlers = src.split(/export async function /).slice(1)
            .filter((part) => /^(POST|PATCH|PUT|DELETE)\b/.test(part));
        expect(handlers.length).toBeGreaterThan(0);
        for (const h of handlers) expect(h).toContain('clientDevNoLeads(');
    });
});
