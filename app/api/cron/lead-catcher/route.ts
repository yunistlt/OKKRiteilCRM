import { isCronHeaderAuthorized } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import { supabase } from '@/utils/supabase';
import { createLeadInCrm, formatMatchedCatalogProducts } from '@/lib/retailcrm/leads';
import { sanitizeClientName } from '@/lib/leads/client-name';
import { editOrder, appendOrderNote } from '@/lib/own-crm/edit-order';
import { enrichWithLivePrice } from '@/lib/webasyst';
import { safeEnqueueSystemJob } from '@/lib/system-jobs';
import { callbackWindow, isDialablePhone } from '@/lib/callback-hours';
import { normalizePhone } from '@/lib/phone-utils';
import { recordAiUsage, AiAgent } from '@/lib/ai-usage';
import { getAssignmentContext, resolveAssignment } from '@/lib/email/assign';
import OpenAI from 'openai';
import { getOpenAIClient } from '@/utils/openai';
import { MODELS } from '@/lib/ai/models';

const openai = getOpenAIClient();

/**
 * Файлы, приложенные клиентом в чате, переносим в файлы заказа.
 *
 * Бинарь уже лежит в том же бакете `okk-assets` (виджет кладёт его в
 * `chat-attachments/…`), поэтому копию не делаем — заводим строку в
 * `order_files` на существующий путь. Иначе менеджер видит в заявке
 * «прикреплён файл», а вкладка «Файлы» пуста: она смотрит только на письма
 * и на ручные загрузки.
 */
async function attachChatFilesToOrder(
    orderNumber: string,
    sessionId: string,
    messages: Array<{ file_url?: string | null; file_name?: string | null }>,
): Promise<number> {
    const BUCKET = 'okk-assets';
    const files = (messages || []).filter((m) => m.file_url && m.file_name);
    if (!files.length) return 0;

    const { data: already } = await supabase
        .from('order_files')
        .select('storage_path')
        .eq('order_number', orderNumber)
        .is('deleted_at', null);
    const known = new Set(((already || []) as any[]).map((row) => row.storage_path));

    const rows = files
        .map((file) => {
            // publicUrl вида …/storage/v1/object/public/okk-assets/chat-attachments/…
            const marker = `/${BUCKET}/`;
            const at = String(file.file_url).indexOf(marker);
            if (at < 0) return null;
            const storagePath = decodeURIComponent(String(file.file_url).slice(at + marker.length));
            if (!storagePath || known.has(storagePath)) return null;
            known.add(storagePath);
            return {
                order_number: orderNumber,
                file_name: file.file_name,
                storage_bucket: BUCKET,
                storage_path: storagePath,
                uploaded_by: 'Елена (чат на сайте)',
                note: `Приложено клиентом в чате (сессия ${sessionId})`,
            };
        })
        .filter(Boolean) as any[];

    if (!rows.length) return 0;

    const { error } = await supabase.from('order_files').insert(rows);
    if (error) {
        console.error('[lead-catcher] файлы чата не доехали до заказа', orderNumber, error);
        return 0;
    }
    return rows.length;
}

function mapPurchaseForm(raw?: string): string {
    if (!raw) return 'trebuetsya-utochnit';
    const val = raw.toLowerCase();
    if (val.includes('прямая') || val.includes('внутренний')) {
        return 'dlya-sebya-pryamaya-zakupka-vnutrennij-tender';
    }
    if (val.includes('гос') || val.includes('44-фз') || val.includes('223-фз') || val.includes('государствен') || val.includes('тендер')) {
        return 'tender';
    }
    if (val.includes('смета')) {
        return 'dlya-sebya-smeta';
    }
    return 'trebuetsya-utochnit';
}

// Наши собственные адреса (менеджеры тестируют виджет со своей рабочей почты). Домен берём из
// почтового ящика компании, а не хардкодом, — так же, как у секретаря Катерины.
function isOurOwnEmail(email?: string | null): boolean {
    if (!email) return false;
    const our = (process.env.IMAP_USER || process.env.SMTP_USER || '').split('@')[1]?.trim().toLowerCase();
    if (!our) return false;
    return email.trim().toLowerCase().endsWith('@' + our);
}

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
    try {
        // Simple security check for CRON
        if (!isCronHeaderAuthorized(req)) {
            // In development, we might skip this
        }

        // 1. Find sessions that need processing (any session that isn't a lead yet)
        const { data: sessions, error: sessionsError } = await supabase
            .from('widget_sessions')
            .select('*')
            .eq('is_lead_created', false)
            .or('has_contacts.eq.true,utm_campaign.not.is.null') // Берем те, где есть контакты ИЛИ пришли с UTM кампанией заказа
            .order('updated_at', { ascending: false })
            .limit(10);

        // Закрываем старые сессии (> 3 дней без движения) у которых has_contacts = false и нет utm_campaign,
        // чтобы они не крутились вечно
        const cutoff3d = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
        await supabase
            .from('widget_sessions')
            .update({ is_lead_created: true })
            .eq('is_lead_created', false)
            .eq('has_contacts', false)
            .is('utm_campaign', null)
            .lt('updated_at', cutoff3d);

        if (sessionsError) throw sessionsError;
        if (!sessions || sessions.length === 0) {
            return NextResponse.json({ message: 'No sessions to process' });
        }

        const assignmentCtx = await getAssignmentContext();

        const results = [];

        for (const session of sessions) {
            const { data: messages, error: msgsError } = await supabase
                .from('widget_messages')
                // Файлы берём вместе с перепиской: клиент прикладывает ТЗ прямо в чат,
                // и без них менеджер видит «прикреплён файл», а в заказе пусто.
                .select('role, content, created_at, file_url, file_name')
                .eq('session_id', session.id)
                .order('created_at', { ascending: true });

            // Заказ по этой сессии уже заведён — второй не создаём ни при каких условиях.
            if (session.crm_order_id || session.crm_order_number) {
                await supabase
                    .from('widget_sessions')
                    .update({ is_lead_created: true })
                    .eq('id', session.id);
                continue;
            }

            if (msgsError || !messages || messages.length === 0) continue;

            // 1. Проверяем, ответил ли вообще клиент хоть раз
            const hasUserMsg = messages.some((m: any) => m.role === 'user');
            if (!hasUserMsg) continue;

            // 2. Проверяем неактивность (ждем завершения диалога)
            const isSimulation = session.visitor_id && session.visitor_id.startsWith('v_lc_sim_');
            const lastMsg = messages[messages.length - 1];
            const lastMsgTime = new Date(lastMsg.created_at || new Date()).getTime();
            const timeSinceLastMsg = Date.now() - lastMsgTime;
            
            // Если это не симуляция и последнее сообщение было менее 2 минут назад - даем клиенту договорить
            if (!isSimulation && timeSinceLastMsg < 2 * 60 * 1000) {
                continue;
            }

            // 3. ЗАХВАТ сессии до тяжёлой работы. Крон идёт раз в минуту, а обработка одной сессии
            // (OpenAI + живой фетч цен + создание заказа в CRM) занимает дольше — соседние запуски
            // брали ту же сессию и плодили заказы (инцидент 02.09.2026: один чат = 10 заказов
            // 54501…54516). Флаг ставим ПЕРЕД работой и возвращаем обратно, если заявка не создана.
            const { data: claimed, error: claimError } = await supabase
                .from('widget_sessions')
                .update({ is_lead_created: true })
                .eq('id', session.id)
                .eq('is_lead_created', false)
                .select('id');

            if (claimError) {
                console.error(`[lead-catcher] session ${session.id}: claim failed`, claimError);
                continue;
            }
            if (!claimed || claimed.length === 0) {
                // Сессию уже забрал параллельный запуск крона.
                continue;
            }

            const releaseSession = async () => {
                await supabase
                    .from('widget_sessions')
                    .update({ is_lead_created: false })
                    .eq('id', session.id);
            };

            const chatLog = messages.map((m: any) => `${m.role === 'user' ? 'Клиент' : 'ИИ'}: ${m.content}`).join('\n');

            let extractionResponse;
            try {
                extractionResponse = await openai.chat.completions.create({
                model: MODELS.fast,
                messages: [
                    { 
                        role: 'system', 
                        content: `Ты — Семён, профессиональный бизнес-аналитик завода ЗМК. Твоя задача — проанализировать диалог и составить КРАТКОЕ, но ЕМКОЕ саммри для менеджера по продажам.
                        
                        В поле query_summary напиши:
                        1. Что именно ищет клиент (модели, размеры).
                        2. Ключевые требования (материал, сроки).
                        3. Куда нужна доставка (город).
                        4. Были ли прикреплены файлы (ТЗ).

                        Верни строго JSON:
                        {
                            "name": "Имя клиента",
                            "phone": "Телефон (только цифры)",
                            "email": "Email",
                            "telegram": "Ник в Telegram",
                            "query_summary": "Структурированная выжимка потребностей клиента",
                            "corporate_details": {
                                "is_corporate": true/false, // true, если в диалоге есть упоминание названия компании, ИНН или реквизитов
                                "company_name": "Название компании (например: ООО «Нейровет»)", // null, если нет
                                "inn": "ИНН компании (только цифры)", // null, если нет
                                "kpp": "КПП компании (только цифры)", // null, если нет
                                "address": "Адрес компании/доставки", // null, если нет
                                "contact_name": "Имя контактного лица", // null, если нет
                                "contact_phone": "Телефон контактного лица (только цифры)", // null, если нет
                                "bank": "Название банка для реквизитов", // null, если нет
                                "bik": "БИК банка (только цифры)", // null, если нет
                                "bank_account": "Расчетный счет (только цифры)", // null, если нет
                                "corr_account": "Корреспондентский счет (только цифры)" // null, если нет
                            },
                            "qualification": {
                                "delivery_timing": "Когда нужно чтобы стояло оборудование (желаемая дата/месяц/срок, например 'до сентября' или 'в течение 2 месяцев')", // null, если нет
                                "budget": "Бюджет в рублях (число или null, если не назван)", // null, если нет
                                "decision_drivers": "Что принципиально важно для принятия решения (цена, сроки, качество, характеристики и т.д.)", // null, если нет
                                "inn": "ИНН компании, если указан (9-12 цифр, или null)", // null, если нет
                                "has_tz": true/false/null, // true, если клиент прикрепил ТЗ или сказал, что ТЗ есть; false, если ТЗ точно нет; null, если вопрос не обсуждался
                                "competitors": "С кем будут сравнивать наше предложение (названия конкурентов, или null)", // null, если нет
                                "purchase_form_raw": "Прямая закупка | Тендер на гос площадке | Внутренний тендер | Смета | другое" // null, если нет
                            }
                        }`
                    },
                    { role: 'user', content: `Лог диалога:\n${chatLog}` }
                ],
                    response_format: { type: 'json_object' }
                });
            } catch (aiError: any) {
                // Транзиентная ошибка ИИ не должна съедать сессию — вернём её в очередь.
                console.error(`[lead-catcher] session ${session.id}: extraction failed`, aiError);
                await releaseSession();
                results.push({ sessionId: session.id, status: 'extraction_error', error: aiError.message });
                continue;
            }
            await recordAiUsage({ agentId: AiAgent.ELENA, model: extractionResponse.model, usage: extractionResponse.usage, purpose: 'lead_extraction' });

            const extractedData = JSON.parse(extractionResponse.choices[0].message.content || '{}');

            let existingOrderId: number | null = null;
            if (session.utm_campaign) {
                const m = session.utm_campaign.match(/\d+/);
                if (m) {
                    existingOrderId = parseInt(m[0]);
                }
            }

            // Менеджер тестирует виджет со своей рабочей почты — это не лид, заказ не заводим.
            if (isOurOwnEmail(extractedData.email) && !existingOrderId) {
                await supabase.from('widget_messages').insert([{
                    session_id: session.id,
                    role: 'system',
                    content: 'ℹ️ Заявка не создана: контакт — внутренний адрес компании (проверка виджета).'
                }]);
                results.push({ sessionId: session.id, status: 'internal_contact_skipped' });
                continue;
            }

            if (extractedData.phone || extractedData.email || extractedData.telegram || existingOrderId) {
                try {
                    const contacts = { email: extractedData.email || undefined, phone: extractedData.phone || undefined };
                    const assignment = await resolveAssignment(contacts, assignmentCtx);
                    const managerId = assignment.managerId;

                    // Добираем АКТУАЛЬНУЮ цену найденных товаров прямо с сайта (Webasyst getInfo по ID).
                    // Живой фетч здесь, в кроне: клиент цену не видит, запрос идёт только для реального лида.
                    const enrichedCatalog = await enrichWithLivePrice(
                        Array.isArray(session.matched_catalog_products) ? session.matched_catalog_products : []
                    );

                    // Имя клиента: без имён наших ботов и заглушек (доработка №35).
                    const clientName = sanitizeClientName(extractedData.name, session.nickname);

                    const corpDetails = extractedData.corporate_details ? {
                        isCorporate: Boolean(extractedData.corporate_details.is_corporate),
                        companyName: extractedData.corporate_details.company_name || null,
                        inn: extractedData.corporate_details.inn || null,
                        kpp: extractedData.corporate_details.kpp || null,
                        address: extractedData.corporate_details.address || null,
                        contactName: sanitizeClientName(extractedData.corporate_details.contact_name),
                        contactPhone: extractedData.corporate_details.contact_phone || null,
                        bank: extractedData.corporate_details.bank || null,
                        bik: extractedData.corporate_details.bik || null,
                        bankAccount: extractedData.corporate_details.bank_account || null,
                        corrAccount: extractedData.corporate_details.corr_account || null,
                    } : null;

                    let orderNumber: string;
                    if (existingOrderId) {
                        const qualification = extractedData.qualification || {};
                        const managerComment = `🔥 ИНФОРМАЦИЯ ИЗ ИИ-ЧАТА (КВАЛИФИКАЦИЯ)

📍 ГЕО: ${session.geo_city || 'не определен'}
📱 КОНТАКТЫ: ${extractedData.telegram ? `Telegram: ${extractedData.telegram}` : ''} ${extractedData.phone || ''} ${extractedData.email || ''}

📝 СУТЬ ЗАПРОСА (Анализ от Семёна):
${extractedData.query_summary}

-------------------------------------------
❓ ОТВЕТЫ НА ВОПРОСЫ КВАЛИФИКАЦИИ:
1. Срок установки: ${qualification.delivery_timing || 'не указан'}
2. Бюджет: ${qualification.budget ? `${qualification.budget} руб.` : 'не указан'}
3. Критично при выборе: ${qualification.decision_drivers || 'не указано'}
4. ИНН: ${qualification.inn || extractedData.corporate_details?.inn || 'не указан'}
5. Наличие ТЗ: ${qualification.has_tz === true ? 'Да (запрошено/прикреплено)' : qualification.has_tz === false ? 'Нет (требуется составить)' : 'не обсуждалось'}
6. С кем сравнивают (конкуренты): ${qualification.competitors || 'не указаны'}
7. Форма закупки: ${qualification.purchase_form_raw || 'не указана'}

-------------------------------------------
🔎 ДЕТАЛИ:
- Товары: ${session.interested_products?.join(', ') || 'не указаны'}
${formatMatchedCatalogProducts(enrichedCatalog)}
📜 КРАТКИЙ ЛОГ ДИАЛОГА:
${chatLog.split('\n').slice(-10).join('\n')}`;

                        const customFields: Record<string, any> = {
                            kogda_vam_nuzhno_chtoby_oborudovanie_uzhe_stoyalo: qualification.delivery_timing || null,
                            typ_customer_margin: mapPurchaseForm(qualification.purchase_form_raw)
                        };
                        if (qualification.budget) {
                            customFields.expected_amount = Number(qualification.budget) || null;
                            customFields.ozhidaemaya_summa = Number(qualification.budget) || null;
                        }

                        const nameToUpdate = sanitizeClientName(extractedData.name, session.nickname);

                        await editOrder(existingOrderId, {
                            statusCode: 'zapros-kontaktov',
                            customFields,
                            ...(nameToUpdate ? { contact: { firstName: nameToUpdate } } : {}),
                        });
                        await appendOrderNote(existingOrderId, managerComment, 'Елена');
                        orderNumber = String(existingOrderId);
                    } else {
                        // Если у сессии есть заявка на обратный звонок — заказ в CRM
                        // должен идти каналом «Заказ обратного звонка с сайта» (missed-call),
                        // а не общим live-chat.
                        const { data: callbackReq } = await supabase
                            .from('widget_callback_requests')
                            .select('id')
                            .eq('session_id', session.id)
                            .limit(1)
                            .maybeSingle();
                        const orderMethod = callbackReq ? 'missed-call' : 'live-chat';

                        const crmResult = await createLeadInCrm({
                            name: clientName || undefined,
                            phone: extractedData.phone,
                            email: extractedData.email,
                            telegram: extractedData.telegram,
                            query_summary: extractedData.query_summary,
                            domain: 'zmktlt.ru',
                            city: session.geo_city,
                            history: messages,
                            visitedPages: [],
                            managerId: managerId,
                            corporateDetails: corpDetails,
                            matchedCatalogProducts: enrichedCatalog,
                            orderMethod
                        });
                        orderNumber = crmResult.order?.number || crmResult.id?.toString();
                    }
                    // Compatibility: different environments may have either crm_order_id or crm_order_number,
                    // and some may not yet have contact_* columns.
                    const primaryPayload: any = {
                        is_lead_created: true,
                        crm_order_id: parseInt(orderNumber) || null,
                        contact_phone: extractedData.phone,
                        contact_email: extractedData.email,
                        contact_name: clientName,
                        assigned_manager_id: managerId
                    };

                    let { error: updateError } = await supabase
                        .from('widget_sessions')
                        .update(primaryPayload)
                        .eq('id', session.id);

                    if (updateError) {
                        const fallbackPayload: any = {
                            is_lead_created: true,
                            crm_order_number: orderNumber,
                            assigned_manager_id: managerId
                        };
                        const fallbackResult = await supabase
                            .from('widget_sessions')
                            .update(fallbackPayload)
                            .eq('id', session.id);
                        updateError = fallbackResult.error;
                    }

                    if (updateError) throw updateError;

                    const attached = await attachChatFilesToOrder(orderNumber, session.id, messages as any[]);
                    if (attached) {
                        console.log(`[lead-catcher] заказ ${orderNumber}: приложено файлов из чата — ${attached}`);
                    }

                    await supabase.from('widget_messages').insert([
                        {
                            session_id: session.id,
                            role: 'system',
                            content: `✅ Заказ #${orderNumber} успешно создан в CRM (Семён-Архивариус)`
                        },
                        {
                            session_id: session.id,
                            role: 'system',
                            content: `👤 Распределено ИИ: ${assignmentCtx.managerNames[managerId!] || managerId} (${assignment.reason})`
                        },
                        {
                            session_id: session.id,
                            role: 'system',
                            content: `🗣️ Передаю сделку Артему для голосовой квалификации...`
                        }
                    ]);

                    // Инициируем звонок через очередь задач — только валидный РФ-мобильный,
                    // вне рабочих часов откладываем на утро (гейт), ночью очередь не дёргаем.
                    // Телефон нормализуем тем же normalizePhone, что и путь формы (chat/route),
                    // чтобы ключ идемпотентности и предохранитель воркера совпадали по формату (+7…).
                    const dialPhone = normalizePhone(extractedData.phone);
                    if (dialPhone && isDialablePhone(dialPhone)) {
                        // Антидубль между источниками: если по этой сессии дозвон уже инициирован
                        // формой обратного звонка (воркер перевёл заявку из pending в calling_*/completed),
                        // второй набор не ставим — иначе клиенту, с которым уже говорят, уходит повторный звонок.
                        const { data: alreadyDialed } = await supabase
                            .from('widget_callback_requests')
                            .select('id')
                            .eq('session_id', session.id)
                            .in('status', ['calling_manager', 'calling_customer', 'completed'])
                            .limit(1)
                            .maybeSingle();

                        if (alreadyDialed) {
                            console.log(`[lead-catcher] session ${session.id}: callback already initiated by form, skipping duplicate dial`);
                        } else {
                            const win = callbackWindow();
                            await safeEnqueueSystemJob({
                                jobType: 'telphin_callback',
                                payload: {
                                    visitorId: session.visitor_id,
                                    phone: dialPhone,
                                    sessionId: session.id,
                                    crm_order_id: parseInt(orderNumber) || null
                                },
                                priority: 15,
                                idempotencyKey: `telphin_callback:${dialPhone}:${session.id}`,
                                availableAt: win.withinHours ? undefined : win.availableAtIso
                            });
                        }
                    }

                    results.push({ sessionId: session.id, status: 'success', data: extractedData });
                } catch (crmError: any) {
                    console.error(`CRM Error for session ${session.id}:`, crmError);
                    await releaseSession();
                    results.push({ sessionId: session.id, status: 'crm_error', error: crmError.message });
                }
            } else {
                // GPT не смог извлечь контакты из диалога — НЕ помечаем как обработанную,
                // чтобы при следующем запуске попробовать снова (пользователь может написать позже)
                await releaseSession();
                results.push({ sessionId: session.id, status: 'no_contacts_found' });
            }
        }

        return NextResponse.json({ results });

    } catch (error: any) {
        console.error('Lead Catcher Error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
