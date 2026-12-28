import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { fileHeaders } from '@/lib/email/attachment-file';
import { loadOrderUpdFile } from '@/lib/own-crm/tseh-upd';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** Открыть документ Диадока: файл лежит в ЦехУспехе, у себя копию не держим. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string; fileId: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const { id, fileId } = await params;
    if (!/^\d+$/.test(fileId)) return NextResponse.json({ error: 'Документ не найден' }, { status: 404 });

    const bytes = await loadOrderUpdFile(decodeURIComponent(String(id)).trim(), Number(fileId));
    if (!bytes) return NextResponse.json({ error: 'Документ не открылся: документа нет или ЦехУспех не отвечает' }, { status: 404 });

    const name = new URL(request.url).searchParams.get('name') || 'Документ.pdf';
    const headers = new Headers(fileHeaders(name, bytes));
    // Файл прислал контрагент: разметку (html, svg, xml) в нашем адресе не исполняем — только скачать.
    if (/html|svg|xml$/.test(headers.get('Content-Type') ?? '')) {
        headers.set('Content-Type', 'application/octet-stream');
        headers.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    }
    return new NextResponse(bytes, { headers });
}
