/**
 * Невидимая картинка из письма клиенту: загрузилась — письмо открыли.
 *
 * Входа не требует: её грузит почта клиента. Всегда отдаёт одну и ту же
 * картинку, даже на чужой номер, — узнать по ответу ничего нельзя.
 */
import { markLetter } from '@/lib/email/open-marks-store';

export const dynamic = 'force-dynamic';

const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
    // HEAD шлют проверяльщики ссылок, а не человек с письмом.
    if (req.method === 'GET') await markLetter((await params).token, 'opened_at');

    return new Response(new Uint8Array(PIXEL), {
        headers: {
            'Content-Type': 'image/gif',
            'Content-Length': String(PIXEL.length),
            'Cache-Control': 'no-store, max-age=0',
        },
    });
}
