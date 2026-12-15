import { supabase } from '@/utils/supabase';
import { sendOrderEmail } from '@/lib/email';
import { recordOrderEmailSend } from '@/lib/order-email-log';
import { initiateManagerOutgoingCall } from '@/lib/telphin';
import { isClientDevManager } from '@/lib/client-dev-managers';
import { CLIENT_DEV_CALL, CLIENT_DEV_NO_MAIL } from '@/lib/own-crm/client-dev-guard';

/**
 * Выполнение подтверждённого действия помощника.
 *
 * Сюда попадают только те действия, которые менеджер увидел и подтвердил нажатием.
 * Модель вызвать это не может — у неё есть лишь инструменты подготовки.
 */
export async function runAssistantAction(actionId: string, managerId: number): Promise<{
    ok: boolean;
    message: string;
}> {
    const { data: action } = await supabase
        .from('assistant_actions')
        .select('*')
        .eq('id', actionId)
        .maybeSingle();

    if (!action) return { ok: false, message: 'Действие не найдено.' };

    // Чужое действие выполнить нельзя: письмо уйдёт от имени владельца, звонок поднимет
    // его аппарат.
    if (Number(action.manager_id) !== Number(managerId)) {
        return { ok: false, message: 'Это действие подготовлено для другого менеджера.' };
    }

    if (action.status !== 'pending') {
        return { ok: false, message: `Действие уже обработано: ${humanStatus(action.status)}.` };
    }

    const payload = action.payload || {};

    try {
        if (action.kind === 'email') {
            // Менеджер по развитию писем не отправляет — только заявка ИИ ОКК
            // из карточки клиента (владелец 15.12.2026).
            if (await isClientDevManager(managerId)) {
                await finish(actionId, 'failed', null, 'client_dev_mail');
                return { ok: false, message: CLIENT_DEV_NO_MAIL };
            }
            const result = await sendOrderEmail({
                to: payload.to,
                orderNumber: payload.orderNumber,
                subjectText: payload.subject,
                html: textToHtml(payload.body),
            });

            if (!result.sent) {
                await finish(actionId, 'failed', null, result.error || 'smtp_failed');
                return {
                    ok: false,
                    message: result.error === 'smtp_not_configured'
                        ? 'Почта не настроена в этом окружении — письмо не ушло. Отправка работает только с боевого сервера.'
                        : 'Письмо не удалось отправить.',
                };
            }

            await recordOrderEmailSend({
                orderNumber: String(payload.orderNumber),
                toEmail: payload.to,
                subject: result.subject,
                messageId: result.messageId,
                appendedToSent: result.appendedToSent || Boolean(result.appendQueued),
                sentBy: 'Помощник менеджера',
                bodyHtml: textToHtml(payload.body),
                bodyText: String(payload.body ?? ''),
            });

            await finish(actionId, 'done', {
                subject: result.subject,
                appendedToSent: result.appendedToSent,
            });

            return {
                ok: true,
                message: result.appendedToSent
                    ? 'Письмо отправлено и легло в «Отправленные».'
                    : result.appendQueued
                        ? 'Письмо отправлено. Копия в «Отправленные» уедет в ближайшую минуту.'
                        : 'Письмо отправлено, но копия не попала в «Отправленные» — в ящике его не будет видно.',
            };
        }

        if (action.kind === 'call') {
            // Менеджер по развитию звонит только из карточки клиента — иначе
            // разговор не привяжется к клиенту (владелец 15.12.2026).
            if (await isClientDevManager(managerId)) {
                await finish(actionId, 'failed', null, 'client_dev_call');
                return { ok: false, message: CLIENT_DEV_CALL };
            }
            const result = await initiateManagerOutgoingCall({
                managerId,
                targetPhone: payload.phone,
            });

            await finish(actionId, 'done', { callId: result.callId });
            return { ok: true, message: 'Звоню вам — снимите трубку, дальше АТС наберёт клиента.' };
        }

        await finish(actionId, 'failed', null, `unknown_kind:${action.kind}`);
        return { ok: false, message: 'Неизвестный тип действия.' };
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await finish(actionId, 'failed', null, message);
        return { ok: false, message: `Не удалось выполнить: ${message}` };
    }
}

export async function cancelAssistantAction(actionId: string, managerId: number): Promise<boolean> {
    const { error } = await supabase
        .from('assistant_actions')
        .update({ status: 'cancelled', decided_at: new Date().toISOString() })
        .eq('id', actionId)
        .eq('manager_id', managerId)
        .eq('status', 'pending');

    return !error;
}

async function finish(id: string, status: string, result: any = null, error: string | null = null) {
    await supabase
        .from('assistant_actions')
        .update({ status, result, error, decided_at: new Date().toISOString() })
        .eq('id', id);
}

function humanStatus(status: string): string {
    return { done: 'выполнено', cancelled: 'отменено', failed: 'не удалось выполнить' }[status] || status;
}

/** Текст письма от модели приходит абзацами — переводим в простую разметку. */
function textToHtml(text: string): string {
    const escaped = String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    return escaped
        .split(/\n{2,}/)
        .map((para) => `<p>${para.replace(/\n/g, '<br>')}</p>`)
        .join('\n');
}
