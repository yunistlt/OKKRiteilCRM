// AI-секретарь Телфина: узел «Интерактивная обработка» дёргает этот эндпоинт во время звонка.
// Вход: CallerIDNum (АОН), voice_navigator_DTMF (набранный номер заказа), voice_navigator_STT
//       (распознанная речь), CallID. Ветка задаётся нашим параметром ?mode=existing|new в URL,
//       прописанном в схеме Телфина. Защита: ?token=<TELPHIN_SECRETARY_TOKEN>.
// Выход: XML <Response> (SetVar добавочного + TTS). Перевод делает следующий узел схемы
//       «Перевод на номер из переменной» (имя переменной — TELPHIN_TRANSFER_VAR).
import { NextRequest, NextResponse } from 'next/server';
import { supabase } from '@/utils/supabase';
import { findOrderByNumber, getManagerById, findOwnerByCallerPhone, findServiceRoute, transferTargetById } from '@/lib/secretary/core';
import { createSecretaryLead } from '@/lib/retailcrm/leads';
import { buildResponse, xmlSetVar, xmlTTS } from '@/lib/secretary/telphin-xml';
import { inboundBotExtension } from '@/lib/sales-rop/voicebot-inbound';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const TRANSFER_VAR = process.env.TELPHIN_TRANSFER_VAR || 'transferDestination';
const FALLBACK_EXT = process.env.TELPHIN_FALLBACK_EXTENSION || '';

function xmlResponse(body: string, status = 200): NextResponse {
    return new NextResponse(body, {
        status,
        headers: { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' },
    });
}

/** Считать параметры из query (GET) и тела (POST: form-urlencoded или JSON). */
async function readParams(req: NextRequest): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    req.nextUrl.searchParams.forEach((v, k) => { out[k] = v; });
    if (req.method === 'POST') {
        const ct = req.headers.get('content-type') || '';
        try {
            if (ct.includes('application/json')) {
                const j = await req.json();
                for (const [k, v] of Object.entries(j || {})) out[k] = v == null ? '' : String(v);
            } else {
                const text = await req.text();
                new URLSearchParams(text).forEach((v, k) => { out[k] = v; });
            }
        } catch {
            // тело может отсутствовать — это нормально
        }
    }
    return out;
}

/** Резервный сценарий: озвучить и (если задан) перевести на общую группу/оператора. */
function fallback(message: string): string[] {
    const actions: string[] = [];
    if (FALLBACK_EXT) actions.push(xmlSetVar(TRANSFER_VAR, FALLBACK_EXT));
    actions.push(xmlTTS(message));
    return actions;
}

async function handle(req: NextRequest): Promise<NextResponse> {
    const p = await readParams(req);

    // Авторизация: общий секрет в URL (заголовки Телфин не поддерживает)
    if (process.env.TELPHIN_SECRETARY_TOKEN && p.token !== process.env.TELPHIN_SECRETARY_TOKEN) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    const mode = p.mode === 'existing' ? 'existing'
        : p.mode === 'new' ? 'new'
        : p.mode === 'by_caller' ? 'by_caller'
        : '';
    const caller = p.CallerIDNum || '';
    const dtmf = p.voice_navigator_DTMF || '';
    const stt = p.voice_navigator_STT || '';
    const callId = p.CallID || '';

    let decision = 'error';
    let orderNumber: string | null = null;
    let orderId: number | null = null;
    let managerId: number | null = null;
    let extension: string | null = null;
    let actions: string[] = [];

    try {
        // Все входящие первой берёт Василиса (владелец 21.12.2026): она сама переведёт своего
        // клиента на его менеджера, а не взял — поговорит и заведёт заявку. Выключена, её сервер
        // молчит или занят — звонок идёт как раньше.
        const bot = mode === 'by_caller' ? await inboundBotExtension() : { extension: null, reason: '' };
        if (bot.extension) {
            decision = 'to_vasilisa';
            extension = bot.extension;
            actions = [xmlSetVar(TRANSFER_VAR, bot.extension)];
        } else if (mode === 'by_caller') {
            // Заказ клиента в рекламации или в производстве / доставке — сразу
            // специалисту по рекламациям или логисту (владелец 14.12.2026).
            const { service, dealManagerId } = await findServiceRoute(caller);
            // Иначе узнали звонящего по АОН — переводим сразу его менеджеру, без вопросов.
            const owner = service ? null : await findOwnerByCallerPhone(caller, dealManagerId);
            if (service) {
                decision = service.service === 'complaint' ? 'routed_complaint' : 'routed_shipping';
                orderId = service.orderId;
                orderNumber = service.orderNumber;
                extension = service.extension;
                actions = [
                    xmlSetVar(TRANSFER_VAR, service.extension),
                    xmlTTS(service.service === 'complaint'
                        ? 'Соединяю вас со специалистом по рекламациям.'
                        : 'Соединяю вас с логистом.'),
                ];
            } else if (owner) {
                decision = 'routed_by_caller';
                managerId = owner.id;
                extension = owner.extension;
                actions = [
                    xmlSetVar(TRANSFER_VAR, owner.extension),
                    xmlTTS(`Соединяю вас с менеджером${owner.name ? ` ${owner.name}` : ''}.`),
                ];
            } else {
                // Незнакомый номер или перевод на хозяина не разрешён — в общую очередь.
                decision = 'not_a_target';
                actions = fallback('Соединяю вас с отделом продаж.');
            }
        } else if (mode === 'existing') {
            const order = await findOrderByNumber(dtmf);
            if (order && order.manager_id) {
                const m = await getManagerById(order.manager_id);
                const ext = m?.telphin_extension ? String(m.telphin_extension).trim() : '';
                if (ext) {
                    decision = 'routed_existing';
                    orderNumber = order.number;
                    orderId = order.id;
                    managerId = order.manager_id;
                    extension = ext;
                    const name = `${m?.first_name || ''} ${m?.last_name || ''}`.trim();
                    actions = [xmlSetVar(TRANSFER_VAR, ext), xmlTTS(`Соединяю вас с менеджером${name ? ` ${name}` : ''}.`)];
                } else {
                    decision = 'no_manager';
                    actions = fallback('Не удалось определить добавочный менеджера. Соединяю с оператором.');
                }
            } else {
                decision = order ? 'no_manager' : 'not_found';
                actions = fallback(order
                    ? 'У заказа не назначен менеджер. Соединяю с оператором.'
                    : 'Заказ с таким номером не найден. Соединяю с оператором.');
            }
        } else if (mode === 'new') {
            // Менеджера выбирает общее правило всех потоков заявок, звонок
            // переводим на того же человека, что стал хозяином заказа.
            const created = await createSecretaryLead({ phone: caller, summary: stt });
            orderNumber = created.number;
            orderId = created.id;
            managerId = created.managerId;
            const target = await transferTargetById(created.managerId);
            if (target) {
                decision = 'created_new';
                extension = target.extension;
                actions = [xmlSetVar(TRANSFER_VAR, target.extension), xmlTTS(`Заявка создана. Соединяю вас с менеджером${target.name ? ` ${target.name}` : ''}.`)];
            } else {
                // Хозяин заказа назначен, но перевод на него не разрешён
                // (нет добавочного или галочки «принимает перевод») — в очередь ОП.
                decision = 'created_no_transfer';
                actions = fallback('Заявка создана. Соединяю вас с отделом продаж.');
            }
        } else {
            return xmlResponse(buildResponse([xmlTTS('Извините, произошла ошибка маршрутизации.')]));
        }
    } catch (e: any) {
        console.error('[secretary] error:', e?.message || e);
        decision = 'error';
        actions = fallback('Извините, временная ошибка. Соединяю с оператором.');
    }

    // Журнал (не должен ломать ответ звонящему)
    try {
        await supabase.from('secretary_calls').insert({
            call_id: callId || null,
            caller: caller || null,
            mode: mode || null,
            dtmf: dtmf || null,
            stt: stt || null,
            decision,
            order_number: orderNumber,
            order_id: orderId,
            manager_id: managerId,
            extension,
            raw: p,
        });
    } catch (e: any) {
        console.error('[secretary] log insert failed:', e?.message || e);
    }

    return xmlResponse(buildResponse(actions));
}

export async function GET(req: NextRequest) { return handle(req); }
export async function POST(req: NextRequest) { return handle(req); }
