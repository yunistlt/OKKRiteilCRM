import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';
import { listOkkRoles } from '@/lib/salary/roles';

export const dynamic = 'force-dynamic';

// GET /api/salary/groups — справочник ролей ОКК для создания роли в конструкторе
// зарплаты. Группы RetailCRM больше не используются (13.12.2026).
export async function GET() {
    try {
        const session = await getSession();
        if (!hasAnyRole(session, ['admin', 'rop'])) {
            return NextResponse.json({ error: 'Доступ запрещен' }, { status: 403 });
        }
        return NextResponse.json({ groups: listOkkRoles() });
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
