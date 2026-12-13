import { NextResponse } from 'next/server';
import { supabase } from '@/utils/supabase';

// Force dynamic to ensure we always get partial updates
export const dynamic = 'force-dynamic';

type ManagerRow = {
    id: number;
    [key: string]: unknown;
};

export async function GET() {
    try {
        const { data, error } = await supabase
            .from('managers')
            .select('*')
            // Только работающие (ЗАКОН владельца: неактивных сущностей RetailCRM
            // не показываем нигде). Уволенные и «удалён из RetailCRM» остаются
            // в базе — на них ссылаются старые заказы и зарплата.
            .eq('active', true)
            .order('last_name', { ascending: true, nullsFirst: false });

        if (error) throw error;

        const managerIds = ((data || []) as ManagerRow[]).map((manager) => manager.id);
        const { data: users, error: usersError } = managerIds.length
            ? await supabase
                .from('users')
                .select('username, avatar_url, retail_crm_manager_id')
                .in('retail_crm_manager_id', managerIds)
            : { data: [], error: null };

        if (usersError) throw usersError;

        const accessByManagerId = new Map<number, { username: string | null; avatar_url: string | null }>();
        for (const user of users || []) {
            if (typeof user.retail_crm_manager_id === 'number') {
                accessByManagerId.set(user.retail_crm_manager_id, {
                    username: user.username || null,
                    avatar_url: typeof user.avatar_url === 'string' ? user.avatar_url : null,
                });
            }
        }

        return NextResponse.json(((data || []) as ManagerRow[]).map((manager) => ({
            ...manager,
            has_okk_access: accessByManagerId.has(manager.id),
            okk_username: accessByManagerId.get(manager.id)?.username || null,
            avatar_url: accessByManagerId.get(manager.id)?.avatar_url || null,
        })));
    } catch (e: any) {
        console.error('Error fetching managers:', e);
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
