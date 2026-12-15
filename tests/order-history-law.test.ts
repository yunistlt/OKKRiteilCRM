/**
 * ЗАКОН: любая правка заказа оставляет след в истории.
 *
 * Владелец 15.12.2026: «у нас же пишется вся история». Массовая рассылка писала
 * дату контакта прямо в таблицу заказов, и у 32 заказов было не узнать, кто её
 * сдвинул. Править заказ можно только через `editOrder` — она пишет историю сама.
 *
 * Новое место с прямой записью роняет этот тест. Добавлять его в список ниже
 * можно, только если рядом пишется история или поле служебное.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..');

const ALLOWED: Record<string, string> = {
    'lib/own-crm/own-orders.ts': 'сама дверь правки: пишет историю',
    'lib/own-crm/edit-order.ts': 'единица срока и причина отмены: история пишется рядом',
    'lib/own-crm/merge-clients.ts': 'объединение карточек клиента: история пишется рядом',
    'app/api/orders/[id]/status/route.ts': 'причина смены статуса: история пишется рядом',
    'lib/own-crm/takeover.ts': 'служебная отметка «свой заказ»',
    'lib/retailcrm/reconcile-deleted.ts': 'служебная отметка сверки с архивом',
    'app/api/cron/system-jobs/retailcrm-history-delta/route.ts': 'дата входа в статус из самой истории',
    'app/api/rules/test/route.ts': 'временный заказ для проверки правил',
};

function walk(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) return [];
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return walk(full);
        return /\.tsx?$/.test(entry.name) ? [full] : [];
    });
}

const DIRECT_WRITE = /from\(\s*['"`]orders['"`]\s*\)\s*\.(update|upsert|delete)\(/;

describe('правка заказа всегда в истории (ЗАКОН)', () => {
    it('заказ не меняют мимо editOrder', () => {
        const offenders = ['lib', 'app', 'utils']
            .flatMap((dir) => walk(path.join(ROOT, dir)))
            .filter((file) => DIRECT_WRITE.test(fs.readFileSync(file, 'utf8')))
            .map((file) => path.relative(ROOT, file))
            .filter((file) => !ALLOWED[file]);
        expect(offenders).toEqual([]);
    });
});
