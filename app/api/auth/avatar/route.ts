import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import {
    AVATAR_BUCKET,
    AVATAR_MAX_SIZE_BYTES,
    AVATAR_USER_PREFIX,
    sanitizeAvatarFileName,
} from '@/lib/profile/avatar';
import { supabase } from '@/utils/supabase';

export const dynamic = 'force-dynamic';

const ALLOWED_AVATAR_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/**
 * GET /api/auth/avatar?path=avatars/users/… — показать аватар сотрудника.
 * Любой вошедший видит аватары коллег (они в меню и списках), но только из
 * папки аватаров пользователей — не произвольный файл хранилища.
 */
export async function GET(req: Request) {
    try {
        const session = await getSession();
        if (!session?.user) {
            return NextResponse.json({ error: 'Требуется вход' }, { status: 401 });
        }

        const filePath = new URL(req.url).searchParams.get('path') || '';
        if (!filePath.startsWith(AVATAR_USER_PREFIX) || filePath.includes('..')) {
            return NextResponse.json({ error: 'Неверный путь к аватару' }, { status: 400 });
        }

        const { data, error } = await supabase.storage.from(AVATAR_BUCKET).createSignedUrl(filePath, 60);
        if (error) throw error;

        return NextResponse.redirect(data.signedUrl, { status: 302 });
    } catch (error: unknown) {
        return NextResponse.json({ error: error instanceof Error ? error.message : 'Unknown error' }, { status: 500 });
    }
}

export async function POST(req: Request) {
    try {
        const session = await getSession();
        if (!session?.user) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }

        const body = await req.json();
        const fileName = typeof body?.file_name === 'string' ? body.file_name : '';
        const fileType = typeof body?.file_type === 'string' ? body.file_type : '';
        const fileSize = typeof body?.file_size === 'number' ? body.file_size : 0;

        if (!fileName || !ALLOWED_AVATAR_MIME_TYPES.has(fileType)) {
            return NextResponse.json({ error: 'Unsupported avatar type' }, { status: 400 });
        }

        if (fileSize <= 0 || fileSize > AVATAR_MAX_SIZE_BYTES) {
            return NextResponse.json({ error: 'Avatar file is too large' }, { status: 400 });
        }

        const safeFileName = sanitizeAvatarFileName(fileName);
        const filePath = `${AVATAR_USER_PREFIX}${session.user.id}/${Date.now()}_${safeFileName}`;

        const { data, error } = await supabase.storage
            .from(AVATAR_BUCKET)
            .createSignedUploadUrl(filePath, { upsert: true });

        if (error) {
            throw error;
        }

        return NextResponse.json({
            upload_url: data.signedUrl,
            file_path: filePath,
            token: data.token,
        });
    } catch (error: unknown) {
        return NextResponse.json({ error: error instanceof Error ? error.message : 'Unknown error' }, { status: 500 });
    }
}
