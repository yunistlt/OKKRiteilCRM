import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { fileHeaders } from '@/lib/email/attachment-file';
import { loadOrderUpdFile } from '@/lib/own-crm/tseh-upd';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** Открыть УПД заказа: PDF лежит в ЦехУспехе, у себя копию не держим. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string; fileId: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const { id, fileId } = await params;
    if (!/^\d+$/.test(fileId)) return NextResponse.json({ error: 'Документ не найден' }, { status: 404 });

    const bytes = await loadOrderUpdFile(decodeURIComponent(String(id)).trim(), Number(fileId));
    if (!bytes) return NextResponse.json({ error: 'УПД не открылся: документа нет или ЦехУспех не отвечает' }, { status: 404 });

    const name = new URL(request.url).searchParams.get('name') || 'УПД';
    return new NextResponse(bytes, { headers: fileHeaders(`${name}.pdf`, bytes, 'application/pdf') });
}
