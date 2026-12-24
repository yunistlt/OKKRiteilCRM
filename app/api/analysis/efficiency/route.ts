import { NextResponse } from 'next/server';
import { loadContactsReport } from '@/lib/analytics/contacts-report';

export const dynamic = 'force-dynamic';

/** «Детальный отчёт» экрана «Эффективность»: разговоры и письма за 30 дней. */
export async function GET() {
    try {
        const { from, to, rows } = await loadContactsReport();
        return NextResponse.json({ success: true, range: { from, to }, data: rows });
    } catch (error: any) {
        console.error('Efficiency API Error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
