import { NextResponse } from 'next/server';
import { reopenSessionForLead, shouldReopenSessionForLead } from '@/lib/leads/reopen-session';
import { supabase } from '@/utils/supabase';
import nodemailer from 'nodemailer';
import { withOpenMarks } from '@/lib/email/open-marks';
import { catalogButtonHtml } from '@/lib/templates/signature';
import { checkRateLimit } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

function createTransporter() {
    return nodemailer.createTransport({
        host: 'smtp.yandex.ru',
        port: 465,
        secure: true,
        auth: {
            user: process.env.SMTP_USER,   // rop@zmktlt.ru
            pass: process.env.SMTP_PASS,   // пароль приложения Яндекс 360
        },
    });
}

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
};

export async function OPTIONS() {
    return NextResponse.json({}, { headers: CORS_HEADERS });
}

interface ProductItem {
    name: string;
    url?: string;
    img?: string;
}

function buildEmailHtml(products: (ProductItem | string)[]): string {
    const items: ProductItem[] = products.map(p =>
        typeof p === 'string' ? { name: p } : p
    );

    const rows = items.map(p => {
        const href = p.url ? (p.url.startsWith('http') ? p.url : `https://zmktlt.ru${p.url}`) : 'https://zmktlt.ru';
        const img = p.img
            ? `<td style="padding:8px;width:72px;vertical-align:middle;"><a href="${href}"><img src="${p.img}" width="64" height="64" style="object-fit:cover;border-radius:6px;display:block;border:0;" alt=""></a></td>`
            : `<td style="padding:8px;width:72px;vertical-align:middle;"><div style="width:64px;height:64px;background:#f1f5f9;border-radius:6px;"></div></td>`;
        return `<tr style="border-bottom:1px solid #f1f5f9;">
          ${img}
          <td style="padding:8px 12px 8px 4px;vertical-align:middle;">
            <a href="${href}" style="font-size:14px;color:#1e293b;text-decoration:none;font-weight:500;line-height:1.4;">${p.name}</a><br>
            <a href="${href}" style="font-size:12px;color:#10b981;text-decoration:none;margin-top:2px;display:inline-block;">Перейти к товару →</a>
          </td>
        </tr>`;
    }).join('');

    return `<!DOCTYPE html>
<html lang="ru">
<head><meta charset="UTF-8"><title>Список просмотренных товаров ЗМК</title></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,system-ui,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0">
    <tr><td align="center" style="padding:40px 20px;">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:16px;box-shadow:0 4px 24px rgba(0,0,0,0.08);overflow:hidden;">
        <!-- Header -->
        <tr>
          <td style="background:#10b981;padding:28px 32px;">
            <p style="margin:0;font-size:18px;font-weight:700;color:#fff;">Елена (ЗМК)</p>
            <p style="margin:4px 0 0;font-size:13px;color:#d1fae5;">Продуктолог • В сети</p>
          </td>
        </tr>
        <!-- Body -->
        <tr><td style="padding:28px 32px;">
          <p style="margin:0 0 16px;font-size:16px;color:#1e293b;line-height:1.5;">
            Здравствуйте!<br><br>
            Вы просматривали эти товары на сайте ЗМК и попросили сохранить список, чтобы не потерять.
          </p>
          <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;margin-bottom:24px;">
            <tbody>${rows}</tbody>
          </table>
          <a href="https://zmktlt.ru" style="display:inline-block;background:#10b981;color:#fff;text-decoration:none;padding:12px 28px;border-radius:10px;font-size:14px;font-weight:600;">
            Вернуться на сайт →
          </a>
          <p style="margin:16px 0 0;">${catalogButtonHtml}</p>
          <p style="margin:24px 0 0;font-size:13px;color:#94a3b8;line-height:1.6;">
            Если у вас есть технические вопросы или нужен расчёт — просто ответьте на это письмо, я подберу подходящие модели.<br><br>
            С уважением,<br><strong>Елена</strong><br>Продуктолог ЗМК
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export async function POST(req: Request) {
    const rateLimitResp = checkRateLimit(req, 'wishlist-email', { limit: 5, windowMs: 60_000 }, CORS_HEADERS);
    if (rateLimitResp) return rateLimitResp;

    try {
        const body = await req.json();
        const { visitorId, email, products, visitorData } = body;

        // Honeypot
        if (body._hp && String(body._hp).length > 0) {
            return NextResponse.json({ success: true }, { headers: CORS_HEADERS });
        }

        if (!email || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return NextResponse.json({ error: 'Invalid email' }, { status: 400, headers: CORS_HEADERS });
        }
        // Sanitize inputs
        const safeEmail = email.trim().toLowerCase().substring(0, 320);
        const sourceProducts = Array.isArray(products) ? products : [];
        const safeProducts: ProductItem[] = sourceProducts.slice(0, 50).map((p: unknown) => {
            if (typeof p === 'string') return { name: p.replace(/[<>]/g, '').substring(0, 200) };
            if (p && typeof p === 'object') {
                const o = p as Record<string, unknown>;
                return {
                    name: typeof o.name === 'string' ? o.name.replace(/[<>]/g, '').substring(0, 200) : '',
                    url: typeof o.url === 'string' ? o.url.replace(/[<>"']/g, '').substring(0, 500) : undefined,
                    img: typeof o.img === 'string' ? o.img.replace(/[<>"']/g, '').substring(0, 500) : undefined,
                };
            }
            return { name: '' };
        }
        ).filter(Boolean);

        // Fetch session id or create if doesn't exist.
        let sessionId: string | null = null;
        let reopenForLead = false;
        if (visitorId && typeof visitorId === 'string') {
            // Try to find existing session
            const { data: existingSession } = await supabase
                .from('widget_sessions')
                .select('id, is_lead_created, has_contacts, crm_order_id, crm_order_number, utm_campaign')
                .eq('visitor_id', visitorId)
                .maybeSingle();
            
            if (existingSession) {
                sessionId = existingSession.id;
                reopenForLead = shouldReopenSessionForLead(existingSession);
            } else {
                // Create new session if form was submitted before any chat message.
                const fallbackNickname = `Гость-${visitorId.substring(0, 8)}`;
                const { data: newSession, error: createError } = await supabase
                    .from('widget_sessions')
                    .insert({
                        visitor_id: visitorId,
                        domain: visitorData?.domain || null,
                        utm_source: visitorData?.utm?.source || null,
                        utm_medium: visitorData?.utm?.medium || null,
                        utm_campaign: visitorData?.utm?.campaign || null,
                        utm_content: visitorData?.utm?.content || null,
                        utm_term: visitorData?.utm?.term || null,
                        referrer: visitorData?.referrer || null,
                        landing_page: visitorData?.landingPage || null,
                        user_agent: visitorData?.userAgent || null,
                        interested_products: safeProducts.map(p => p.name).filter(Boolean),
                        nickname: fallbackNickname,
                    })
                    .select('id')
                    .single();

                if (!createError && newSession) {
                    sessionId = newSession.id;
                }
            }
        }

        // Save the request to DB
        const { data: request } = await supabase.from('widget_wishlist_requests').insert({
            visitor_id: visitorId ?? null,
            session_id: sessionId,
            email: safeEmail,
            products: safeProducts,
            status: 'pending',
        }).select('id').single();

        // Передаём email в чат и помечаем сессию — Семён-Архивариус создаст лид в RetailCRM
        if (sessionId) {
            if (reopenForLead) await reopenSessionForLead(supabase, sessionId);
            await Promise.all([
                // Записываем email в историю чата как сообщение пользователя — Семён его распознает
                supabase.from('widget_messages').insert({
                    session_id: sessionId,
                    role: 'user',
                    content: `Мой email для связи: ${safeEmail}`,
                }),
                // Флаг для lead-catcher cron — обработать эту сессию
                supabase.from('widget_sessions').update({
                    has_contacts: true,
                    updated_at: new Date().toISOString(),
                }).eq('id', sessionId),
            ]);
        }

        // Send email via Yandex SMTP if credentials are configured
        const smtpUser = process.env.SMTP_USER;
        const smtpPass = process.env.SMTP_PASS;
        if (smtpUser && smtpPass) {
            const transporter = createTransporter();
            await transporter.sendMail({
                from: `"Елена (ЗМК)" <${smtpUser}>`,
                to: safeEmail,
                subject: 'Ваш список просмотренных товаров ЗМК',
                // Запись не создалась — письмо всё равно уходит, просто без отметки об открытии.
                html: request ? withOpenMarks(buildEmailHtml(safeProducts), request.id) : buildEmailHtml(safeProducts),
            });

            await supabase
                .from('widget_wishlist_requests')
                .update({ status: 'sent' })
                .eq('email', safeEmail)
                .eq('status', 'pending');
            if (request) await supabase.from('widget_wishlist_requests').update({ tracked: true }).eq('id', request.id);
        }

        return NextResponse.json({ success: true }, { headers: CORS_HEADERS });
    } catch (error: any) {
        console.error('[wishlist-email] Error:', error);
        return NextResponse.json({ error: error.message }, { status: 500, headers: CORS_HEADERS });
    }
}
