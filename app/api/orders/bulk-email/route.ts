/**
 * Письмо сразу по нескольким заказам и перенос даты следующего контакта.
 *
 * Владелец 05.10.2026: «нужна функция выделения нескольких заказов и
 * возможность отправить все сразу письма-шаблоны, перенос даты после отправки
 * писем». Менеджер обходит два десятка тендеров по одному — открыть карточку,
 * написать, поменять дату — и на это уходит час.
 *
 * Письмо на каждый заказ собирается отдельно: шаблон с заданием ИИ пишет текст
 * под этот заказ, обычный шаблон подставляет его данные. Общий текст на всех
 * тоже можно — тогда он уходит как есть.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { clientDevNoMail } from '@/lib/own-crm/client-dev-guard';
import { supabase } from '@/utils/supabase';
import { buildOrderContext, renderTemplate } from '@/lib/templates/render';
import { writeLetter } from '@/lib/templates/ai-letter';
import { stripOrderThreadTag } from '@/lib/email';
import { deliverOrderLetter, nextThreadSeq } from '@/lib/orders/deliver-letter';
import { editOrder } from '@/lib/own-crm/edit-order';
import { historyActor } from '@/lib/own-crm/history-actor';
import { senderSignature, withSignature } from '@/lib/templates/signature';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const bodySchema = z.object({
    /** Номера заказов, по которым пишем. */
    numbers: z.array(z.string().trim().min(1).max(20)).min(1).max(50),
    /** Код шаблона письма; пусто — берём свой текст. */
    templateCode: z.string().trim().max(100).optional().nullable(),
    subject: z.string().trim().max(300).optional().nullable(),
    body: z.string().max(20000).optional().nullable(),
    /** Дата следующего контакта, на которую двигаем заказы. */
    nextContact: z.string().trim().max(10).optional().nullable(),
    /**
     * Только собрать письма и показать, ничего не отправляя. Массовая отправка
     * уходит сразу и вслепую, поэтому человек должен иметь возможность сперва
     * прочитать, что именно уйдёт (решение владельца 05.10.2026).
     */
    preview: z.boolean().optional(),
});

type Result = { number: string; ok: boolean; to?: string; reason?: string };
type Preview = { number: string; to: string | null; client: string | null; subject: string; text: string; reason?: string };

export async function POST(request: Request) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    { const deny = clientDevNoMail(session); if (deny) return deny; }

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
        return NextResponse.json({ error: 'Выберите заказы и напишите письмо' }, { status: 400 });
    }

    const { numbers, templateCode, subject, body, nextContact, preview } = parsed.data;
    if (!templateCode && !(subject && body)) {
        return NextResponse.json({ error: 'Либо выберите шаблон, либо напишите тему и текст' }, { status: 400 });
    }

    const template = templateCode
        ? (await supabase
            .from('email_templates')
            .select('name, subject, body, mode, prompt')
            .eq('code', templateCode)
            .maybeSingle()).data as any
        : null;

    if (templateCode && !template) {
        return NextResponse.json({ error: 'Такого шаблона нет' }, { status: 404 });
    }

    const results: Result[] = [];
    const previews: Preview[] = [];
    const actorLabel = session.user.email || session.user.username || session.user.role;
    /** Одна пачка писем — один ключ: тема + текст/шаблон + день. */
    const batchKey = [
        templateCode ?? '',
        (subject ?? '').slice(0, 60),
        String(body ?? '').length,
        new Date().toISOString().slice(0, 10),
    ].join('|');

    for (const number of numbers) {
        try {
            const context = await buildOrderContext(number);
            if (!context) {
                const reason = 'заказ не найден';
                if (preview) previews.push({ number, to: null, client: null, subject: '', text: '', reason });
                else results.push({ number, ok: false, reason });
                continue;
            }

            // Адрес клиента лежит в самом заказе — там же, где его берёт форма
            // ответа по одному заказу.
            const order: any = (context as any).order ?? {};
            const to = String(order.email || order.customer?.email || order.contact?.email || '').trim();
            if (!to) {
                const reason = 'у заказа нет почты клиента';
                if (preview) previews.push({ number, to: null, client: null, subject: '', text: '', reason });
                else results.push({ number, ok: false, reason });
                continue;
            }

            let letterSubject = subject ?? '';
            let letterHtml = body ?? '';

            if (template) {
                if (template.mode === 'ai' && template.prompt) {
                    const letter = await writeLetter(String(template.prompt), context);
                    letterSubject = letter.subject;
                    // ИИ пишет обычным текстом — переводим в абзацы письма.
                    letterHtml = letter.text
                        .split(/\n{2,}/)
                        .map((part) => `<p>${part.replace(/\n/g, '<br>')}</p>`)
                        .join('');
                } else {
                    const subjectRender = renderTemplate(String(template.subject ?? ''), context);
                    const bodyRender = renderTemplate(String(template.body ?? ''), context);
                    if (!subjectRender.ok || !bodyRender.ok) {
                        results.push({ number, ok: false, reason: subjectRender.error || bodyRender.error || 'шаблон не собрался' });
                        continue;
                    }
                    letterSubject = subjectRender.output ?? '';
                    letterHtml = bodyRender.output ?? '';
                }
            }

            if (!letterSubject || !letterHtml) {
                results.push({ number, ok: false, reason: 'письмо не собралось' });
                continue;
            }

            /**
             * Подпись и кнопка каталога — как в письме по одному заказу.
             *
             * Рассылка уходила вовсе без подписи: клиент получал текст без
             * имени и телефона, и было непонятно, кто написал (доработка 81,
             * 05.11.2026). Подписывает того, КТО ШЛЁТ: по отгрузкам пишет
             * логист, и звонить клиент должен ему, а не менеджеру заказа.
             */
            const signature = await senderSignature(
                session.user?.retail_crm_manager_id ?? null,
                order.manager_id ?? order.managerId ?? null,
            );
            letterHtml = withSignature(letterHtml, signature, true);

            if (preview) {
                previews.push({
                    number,
                    to,
                    client: order.contragent?.legalName || order.customer?.nickName || null,
                    subject: stripOrderThreadTag(letterSubject),
                    // Показываем текстом: читать вёрстку письма человеку незачем.
                    // Абзацы письма — пустой строкой: иначе текст слипается
                    // в одну простыню и прочитать его нельзя.
                    text: letterHtml
                        .replace(/<br\s*\/?>/gi, '\n')
                        .replace(/<\/(p|div)>/gi, '\n\n')
                        .replace(/<[^>]+>/g, '')
                        .replace(/\n{3,}/g, '\n\n')
                        .trim(),
                });
                continue;
            }

            /**
             * Через ту же дверь, что и письмо из карточки заказа.
             *
             * Раньше рассылка слала голым `sendOrderEmail` и не писала журнал
             * отправок: письма не было в переписке заказа, а «Мой день» не видел,
             * что тендер отработан письмом (владелец 14.12.2026). Ключ письма —
             * чтобы повтор той же пачки не ушёл клиенту дважды.
             */
            const orderId = Number(order.id) || null;
            const delivery = await deliverOrderLetter({
                orderNumber: number,
                orderId,
                to,
                // Номер заказа в тему ставит отправка — здесь только человеческая часть.
                subjectText: stripOrderThreadTag(letterSubject),
                html: letterHtml,
                fromName: 'ЗМК',
                seq: await nextThreadSeq(number),
                clientKey: `bulk:${number}:${batchKey}`,
            }, actorLabel);

            results.push(delivery.ok
                ? { number, ok: true, to }
                : { number, ok: false, reason: delivery.result.error || 'почта не приняла письмо' });
        } catch (e: any) {
            const reason = e?.message?.slice(0, 120) || 'ошибка';
            if (preview) previews.push({ number, to: null, client: null, subject: '', text: '', reason });
            else results.push({ number, ok: false, reason });
        }
    }

    // Предпросмотр: ничего не отправляли и дату не двигали.
    if (preview) {
        return NextResponse.json({ ok: true, preview: true, letters: previews });
    }

    /**
     * Дату двигаем только у тех, кому письмо ушло: иначе заказ пропадёт из
     * плана дня, а клиент письма так и не получил.
     */
    let moved = 0;
    const notMoved: Array<{ number: string; reason: string }> = [];
    const sentNumbers = results.filter((r) => r.ok).map((r) => r.number);
    if (nextContact && sentNumbers.length) {
        for (const number of sentNumbers) {
            const { data: order } = await supabase
                .from('orders')
                .select('id')
                .eq('number', number)
                .maybeSingle();
            if (!order) continue;

            // Через единственную дверь правки заказа: она пишет историю
            // («Дата контакта: … → …») от имени человека, и «Мой день» видит
            // следующий шаг. Прямой update истории не оставлял.
            const edited = await editOrder(Number((order as any).id), {
                customFields: { data_kontakta: nextContact },
                ...historyActor(session.user),
            });
            if (edited.ok) moved += 1;
            else notMoved.push({ number, reason: edited.reason });
        }
    }

    return NextResponse.json({
        ok: true,
        sent: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok),
        moved,
        notMoved,
    });
}
