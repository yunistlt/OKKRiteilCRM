import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { clientDevForeignOrder } from '@/lib/own-crm/client-dev-guard';
import {
    loadProductionNote,
    saveProductionComment,
    setFileForProduction,
} from '@/lib/own-crm/tseh-production-notes';
import { productionFilesMissing } from '@/lib/own-crm/production-files-reminder';
import { historyActor } from '@/lib/own-crm/history-actor';

export const dynamic = 'force-dynamic';

/**
 * Вкладка «Для производства» в карточке заказа.
 *
 * Менеджер пишет здесь то, что нужно цеху, и отмечает файлы, которые уходят
 * вместе с заказом. Комментарий менеджера в производство не передаётся: в нём
 * договорённости по цене и заметки про конкурентов (решение владельца
 * 04.10.2026).
 *
 * Со схемой маршрут не работает — за хранение отвечает
 * `lib/own-crm/tseh-production-notes.ts`.
 */

/** Всё содержимое вкладки одним запросом. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const { id } = await params;
    try {
        const orderNumber = decodeURIComponent(String(id));
        const [note, filesMissing] = await Promise.all([
            loadProductionNote(orderNumber),
            // Карточка по этому флагу показывает окно «заказ в производстве,
            // а файлов для цеха нет» (доработка №85).
            productionFilesMissing(orderNumber).catch(() => false),
        ]);
        return NextResponse.json({ ...note, filesMissing });
    } catch (e: any) {
        console.error('[production] не прочиталось:', e?.message || e);
        return NextResponse.json({ error: 'Не удалось прочитать данные для производства' }, { status: 500 });
    }
}

const CommentSchema = z.object({
    // Пустую строку сохраняем как есть: менеджер стёр текст — это его решение.
    comment: z.string().max(5000),
});

/** Сохранить комментарий для цеха. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    { const deny = await clientDevForeignOrder(session, (await params).id); if (deny) return deny; }

    const { id } = await params;
    const parsed = CommentSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        return NextResponse.json({ error: 'Комментарий слишком длинный' }, { status: 400 });
    }

    const author = [session.user.first_name, session.user.last_name].filter(Boolean).join(' ')
        || session.user.email
        || session.user.role;

    try {
        await saveProductionComment(
            decodeURIComponent(String(id)),
            parsed.data.comment,
            author,
            historyActor(session.user),
        );
        return NextResponse.json({ ok: true });
    } catch (e: any) {
        console.error('[production] не сохранилось:', e?.message || e);
        return NextResponse.json({ error: 'Не удалось сохранить комментарий' }, { status: 500 });
    }
}

const FileSchema = z.object({
    fileId: z.number().int().positive(),
    forProduction: z.boolean(),
});

/** Отметить или снять файл для передачи в цех. */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    { const deny = await clientDevForeignOrder(session, (await params).id); if (deny) return deny; }

    const { id } = await params;
    const parsed = FileSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        return NextResponse.json({ error: 'Проверьте файл' }, { status: 400 });
    }

    const orderNumber = decodeURIComponent(String(id));

    try {
        /**
         * Отметка применяется только к файлу этого заказа — номер стоит в условии
         * запроса. Хранение отвечает, попала ли отметка; если файл чужой, говорим
         * человеку прямо, иначе галочка осталась бы стоять впустую.
         */
        const applied = await setFileForProduction(
            parsed.data.fileId,
            orderNumber,
            parsed.data.forProduction,
            historyActor(session.user),
        );
        if (!applied) {
            return NextResponse.json({ error: 'Этот файл относится к другому заказу' }, { status: 409 });
        }
        return NextResponse.json({ ok: true });
    } catch (e: any) {
        console.error('[production] отметка файла не сохранилась:', e?.message || e);
        return NextResponse.json({ error: 'Отметка не сохранилась' }, { status: 500 });
    }
}
