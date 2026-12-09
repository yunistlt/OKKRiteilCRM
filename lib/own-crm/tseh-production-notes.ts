/**
 * Вкладка «Для производства» в карточке заказа: что именно уходит в цех.
 *
 * Решение владельца 04.10.2026. Раньше в ЦехУспех уезжал комментарий менеджера целиком, а там
 * бывает внутренняя кухня — договорённости по цене, переписка про согласование. Теперь менеджер
 * сам пишет, что сказать производству, и отмечает файлы (ТЗ заказчика), которые уедут с заказом.
 *
 * Файлы не дублируются: они уже лежат в `order_files`, здесь только отметка `for_production`.
 * Схема — migrations/20261004_tseh_production_notes.sql.
 *
 * Эти функции зовёт вкладка в карточке заказа, чтобы не знать про схему и не ходить в базу сама.
 */
import { supabase } from '@/utils/supabase';
import { logOrderFileHistory } from '@/lib/own-crm/order-file-history';
import type { HistoryActor } from '@/lib/own-crm/history-actor';

export type ProductionFile = {
    id: number;
    fileName: string;
    contentType: string | null;
    sizeBytes: number | null;
    forProduction: boolean;
};

export type ProductionNote = {
    orderNumber: string;
    comment: string;
    updatedBy: string | null;
    updatedAt: string | null;
    files: ProductionFile[];
};

/** Всё содержимое вкладки по номеру заказа: комментарий для цеха и файлы заказа с отметками. */
export async function loadProductionNote(orderNumber: string): Promise<ProductionNote> {
    const [{ data: note }, { data: files }] = await Promise.all([
        supabase.from('tseh_production_notes').select('comment, updated_by, updated_at').eq('order_number', orderNumber).maybeSingle(),
        supabase
            .from('order_files')
            .select('id, file_name, content_type, size_bytes, for_production')
            .eq('order_number', orderNumber)
            .is('deleted_at', null)
            // Архивные не показываем: это дубли, разобранные 14.10.2026
            // (migrations/20261014_order_files_no_dupes.sql), и их содержимое ЦехУспеху не
            // отдаётся — маршрут ./[id] требует archived_at IS NULL. Пока их показывали,
            // менеджер мог отметить файл, который в цех не уедет никогда.
            .is('archived_at', null)
            // Свежие сверху: менеджер приложил новый чертёж и должен увидеть
            // его сразу, а не искать в хвосте списка. Евгения Матвеева
            // 09.10.2026: «новые файлы не подтягиваются» — они подтягивались,
            // но уходили вниз под прокрутку.
            .order('created_at', { ascending: false }),
    ]);

    return {
        orderNumber,
        comment: String((note as any)?.comment ?? ''),
        updatedBy: (note as any)?.updated_by ?? null,
        updatedAt: (note as any)?.updated_at ?? null,
        files: ((files as any[]) || []).map((f) => ({
            id: Number(f.id),
            fileName: String(f.file_name ?? ''),
            contentType: f.content_type ?? null,
            sizeBytes: f.size_bytes ?? null,
            forProduction: Boolean(f.for_production),
        })),
    };
}

/** Сохраняет комментарий для цеха. Пустой текст — это тоже решение менеджера, строку оставляем. */
export async function saveProductionComment(
    orderNumber: string,
    comment: string,
    author: string | null,
    actor: HistoryActor = { actorId: null, actorName: null },
): Promise<void> {
    const { data: before } = await supabase
        .from('tseh_production_notes')
        .select('comment')
        .eq('order_number', orderNumber)
        .maybeSingle();
    const was = String((before as any)?.comment ?? '');

    const { error } = await supabase.from('tseh_production_notes').upsert(
        { order_number: orderNumber, comment, updated_by: author, updated_at: new Date().toISOString() },
        { onConflict: 'order_number' },
    );
    if (error) throw new Error(error.message);

    if (was.trim() !== String(comment ?? '').trim()) {
        await logOrderFileHistory(
            orderNumber,
            [{ field: 'production_comment', oldValue: was.trim() || null, newValue: String(comment ?? '').trim() || null }],
            actor,
        );
    }
}

/**
 * Отмечает или снимает отметку «передать в производство» с файла заказа.
 * Возвращает false, если такого файла у этого заказа нет — отметка тогда не применена.
 *
 * Номер заказа стоит в условии запроса, поэтому чужой файл отметку не получит. Но обновление
 * нуля строк в Postgres не ошибка, и раньше вызывающий не мог отличить «записал» от «не нашёл»:
 * галочка в интерфейсе осталась бы стоять, хотя в базе ничего не изменилось. Поэтому ответ
 * явный (нашла соседняя сессия на своей вкладке, 04.10.2026).
 */
export async function setFileForProduction(
    fileId: number,
    orderNumber: string,
    on: boolean,
    actor: HistoryActor = { actorId: null, actorName: null },
): Promise<boolean> {
    const { data, error } = await supabase
        .from('order_files')
        .update({ for_production: on })
        .eq('id', fileId)
        .eq('order_number', orderNumber)
        .select('id, file_name');
    if (error) throw new Error(error.message);
    const row = ((data as any[]) || [])[0];
    if (!row) return false;

    // Отметка для цеха — в историю заказа с автором (доработка 106).
    await logOrderFileHistory(
        orderNumber,
        [{
            field: 'order_file_for_production',
            oldValue: on ? null : String(row.file_name ?? ''),
            newValue: on ? String(row.file_name ?? '') : 'отметка снята',
        }],
        actor,
    );
    return true;
}

/** Файлы, отмеченные для производства. По ним ЦехУспех забирает вложения заказа. */
export async function productionFiles(orderNumber: string): Promise<ProductionFile[]> {
    const { data } = await supabase
        .from('order_files')
        .select('id, file_name, content_type, size_bytes, for_production')
        .eq('order_number', orderNumber)
        .eq('for_production', true)
        .is('deleted_at', null)
        // Те же архивные дубли: в списке они были, а содержимое отдать нельзя — ЦехУспех
        // получал 404 (заказы 54779 и 54623, поймано 27.10.2026).
        .is('archived_at', null)
        .order('created_at', { ascending: true });

    return ((data as any[]) || []).map((f) => ({
        id: Number(f.id),
        fileName: String(f.file_name ?? ''),
        contentType: f.content_type ?? null,
        sizeBytes: f.size_bytes ?? null,
        forProduction: true,
    }));
}

/** Комментарий для цеха — он уходит в заказ ЦехУспеха вместо переписки менеджера. */
export async function productionComment(orderNumber: string): Promise<string | null> {
    const { data } = await supabase.from('tseh_production_notes').select('comment').eq('order_number', orderNumber).maybeSingle();
    const text = String((data as any)?.comment ?? '').trim();
    return text.length > 0 ? text : null;
}
