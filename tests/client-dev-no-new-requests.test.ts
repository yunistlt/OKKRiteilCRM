import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Менеджеру по развитию клиентов новые заявки не назначаются ни в каком
 * случае (решение владельца 13.12.2026): при любом составе пула, по правилу
 * «менеджер последнего заказа клиента», с почты, с сайта и со звонка с
 * незнакомого номера.
 *
 * Гоняем настоящую цепочку распределения (lib/email/assign.ts →
 * lib/own-crm/assign-manager.ts) на базе в памяти.
 */

const DEV = 139; // Ярослав — менеджер по развитию клиентов
const OP = [10, 98, 249];

type Row = Record<string, any>;
const db: Record<string, Row[]> = {};

function reset(pool: number[], lastOrderManager: number | null) {
    db.users = [
        { role: 'client_dev', retail_crm_manager_id: DEV },
        { role: 'manager', retail_crm_manager_id: 10 },
    ];
    db.profiles = [];
    db.email_intake_pool = pool.map((manager_id) => ({ manager_id }));
    db.email_intake_absences = [];
    db.email_intake_config = [{ balance_window_days: 7 }];
    db.incoming_emails = [];
    db.widget_sessions = [];
    db.managers = [DEV, ...OP].map((id) => ({ id, first_name: `М${id}`, last_name: '', active: true, raw_data: { id } }));
    db.orders = lastOrderManager ? [{ manager_id: lastOrderManager, created_at: '2025-01-01', phone: '+79001234567', email: 'client@example.com' }] : [];
}

function query(table: string) {
    let rows = [...(db[table] ?? [])];
    const builder: any = {
        select: () => builder,
        eq: (col: string, val: unknown) => {
            rows = rows.filter((r) => !(col in r) || String(r[col]) === String(val));
            return builder;
        },
        in: (col: string, vals: unknown[]) => {
            rows = rows.filter((r) => !(col in r) || vals.map(String).includes(String(r[col])));
            return builder;
        },
        not: () => builder,
        is: () => builder,
        gte: () => builder,
        lte: () => builder,
        ilike: () => builder,
        like: () => builder,
        order: () => builder,
        limit: (n: number) => {
            rows = rows.slice(0, n);
            return builder;
        },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null }),
    };
    return builder;
}

vi.mock('@/utils/supabase', () => ({ supabase: { from: (t: string) => query(t) } }));

const { assignManagerForNewOrder } = await import('@/lib/own-crm/assign-manager');
const { getAssignmentContext, resolveAssignment } = await import('@/lib/email/assign');
const { resetClientDevCache } = await import('@/lib/client-dev-managers');

// Все составы пула из четырёх менеджеров, где есть хотя бы один.
const pools: number[][] = [];
const all = [DEV, ...OP];
for (let mask = 1; mask < 1 << all.length; mask++) {
    pools.push(all.filter((_, i) => mask & (1 << i)));
}

describe('менеджер по развитию клиентов не получает новых заявок', () => {
    beforeEach(() => resetClientDevCache());

    it.each(pools.map((p) => [p.join(',')] as [string]))('пул [%s]: письмо и чат с сайта — не ему', async (poolStr) => {
        const pool = poolStr.split(',').map(Number);
        for (const owner of [null, DEV, 10]) {
            reset(pool, owner);
            resetClientDevCache();
            const ctx = await getAssignmentContext();
            expect(ctx.pool).not.toContain(DEV);

            const byMail = await resolveAssignment('client@example.com', ctx);
            expect(byMail.managerId).not.toBe(DEV);
            const byWidget = await resolveAssignment({ phone: '+79001234567' }, ctx);
            expect(byWidget.managerId).not.toBe(DEV);
        }
    });

    it.each(pools.map((p) => [p.join(',')] as [string]))('пул [%s]: заказ-заявка (почта, сайт, звонок) — не ему', async (poolStr) => {
        const pool = poolStr.split(',').map(Number);
        for (const owner of [null, DEV]) {
            for (const asked of [null, DEV]) {
                reset(pool, owner);
                resetClientDevCache();
                const onlyDev = pool.every((id) => id === DEV);
                const attempt = assignManagerForNewOrder({ managerId: asked, phone: '+79001234567' });
                if (onlyDev) {
                    // Назначить некому — отказ, но не ему.
                    await expect(attempt).rejects.toThrow(/некому назначить/i);
                } else {
                    expect((await attempt).managerId).not.toBe(DEV);
                }
            }
        }
    });

    it('свой заказ, заведённый им самим, остаётся за ним', async () => {
        reset(OP, null);
        const result = await assignManagerForNewOrder({ managerId: DEV, allowClientDev: true });
        expect(result.managerId).toBe(DEV);
    });
});
