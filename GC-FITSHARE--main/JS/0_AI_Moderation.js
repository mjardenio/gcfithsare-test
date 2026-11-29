/**
 * GC FITSHARE — Content moderation client
 *
 * Primary path: direct Gemini API call using AI_CONFIG.gemini.key
 * (the key already ships client-side in 0_AI_Config.js).
 * Fallback path: Supabase Edge Function `moderate-content`.
 *
 * DEPENDS ON: AI_CONFIG from 0_AI_Config.js, getSupabaseClient() from 0_Utilities.js
 */

const EDGE_MOD_TIMEOUT_MS = 45000;



// Local hard-block list — kept deliberately narrow: only unambiguous severe terms.
// Mild profanity (fuck, shit, bitch, idiota, etc.) is left to the AI prompt so
// harmless fitness talk using curse words for emphasis is not false-positived.
const MOD_PROFANITY_PATTERNS = [
    /\b(cunt|motherfucker)\b/i,
    /\b(putangina|tangina|puta|bwisit|ulol|tarantado|lecheng?|punyeta|gago|gaga)\b/i,
];

function findLocalProfanityHit(text) {
    const normalized = String(text || '').normalize('NFKC');
    for (const pattern of MOD_PROFANITY_PATTERNS) {
        const match = normalized.match(pattern);
        if (match?.[1] || match?.[0]) return (match[1] || match[0]).toLowerCase();
    }
    return null;
}


/** Edge function fallback — used if direct Gemini fails. */
async function callModerationEdgeFunction(payload, accessToken) {
    const supabase = getSupabaseClient();
    if (!supabase) {
        throw new Error('Supabase client unavailable');
    }

    const { data, error } = await Promise.race([
        supabase.functions.invoke('moderate-content', {
            body: payload,
            headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined
        }),
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Moderation request timed out')), EDGE_MOD_TIMEOUT_MS)
        )
    ]);

    if (error) {
        throw new Error(error.message || 'Edge function invocation failed');
    }

    if (!data || typeof data.approved !== 'boolean') {
        throw new Error('Invalid moderation response');
    }

    return {
        approved: data.approved === true,
        reason: data.reason || '',
        flags: Array.isArray(data.flags) ? data.flags : [],
        source: data.source || 'edge-function',
        debug: typeof data.debug === 'string' ? data.debug : undefined
    };
}

async function analyzeContentWithGemini(title, body, hashtags, options = {}) {
    try {
        const contentType = options.contentType === 'comment' ? 'comment' : 'post';
        const safeHashtags = Array.isArray(hashtags) ? hashtags : [];
        const payload = {
            title: title || '',
            body: body || '',
            hashtags: safeHashtags,
            contentType
        };

        // Local profanity blocklist first (severe terms only — no network call).
        const combinedText = contentType === 'comment'
            ? String(body || '')
            : `${title || ''}\n${body || ''}`;
        const hit = findLocalProfanityHit(combinedText);
        if (hit) {
            return {
                approved: false,
                reason: 'Please keep language respectful — remove insults or vulgar words.',
                flags: ['profanity', 'local_blocklist'],
                source: 'local-blocklist'
            };
        }

        // All AI moderation runs in the edge function — API keys stay server-side.
        let accessToken = '';
        try {
            const supabase = getSupabaseClient();
            const { data: sessionData } = await supabase.auth.getSession();
            accessToken = sessionData?.session?.access_token || '';
        } catch (_) { /* no session — invoke without auth header */ }

        return await callModerationEdgeFunction(payload, accessToken);
    } catch (err) {
        console.error('Secure moderation error:', err);
        const detail = err instanceof Error ? err.message : String(err || '');
        return {
            approved: false,
            reason: detail ? `AI moderation is currently unavailable. (${detail})` : 'AI moderation is currently unavailable. Please try again later.',
            flags: ['ai_unavailable', 'invoke_error'],
            source: 'edge-function-fallback',
            debug: detail
        };
    }
}

/**
 * Log a blocked moderation attempt into ai_moderation_attempts for admin review.
 * content_type distinguishes 'post' vs 'comment'. Tolerates schemas missing the
 * newer columns (retries without content_type on column errors).
 */
async function logAiModerationAttempt({ userId, preview, reason, contentType } = {}) {
    try {
        const supabase = (typeof getSupabaseClient === 'function') ? getSupabaseClient() : null;
        if (!supabase || !userId) return;
        const row = {
            user_id: userId,
            title_preview: String(preview || '').slice(0, 300),
            reason: String(reason || '').slice(0, 2000),
            content_type: contentType === 'comment' ? 'comment' : 'post'
        };
        let { error } = await supabase.from('ai_moderation_attempts').insert(row);
        if (error && /column|content_type|is_seen|seen_at|seen_by/i.test(error.message || '')) {
            delete row.content_type;
            ({ error } = await supabase.from('ai_moderation_attempts').insert(row));
        }
        if (error) console.warn('ai_moderation_attempts insert failed:', error.message || error);
    } catch (e) {
        console.warn('logAiModerationAttempt skipped:', e?.message || e);
    }
}
