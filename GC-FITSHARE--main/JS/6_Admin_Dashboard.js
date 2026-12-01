/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 6_Admin_Dashboard.js — ADMIN CONSOLE (moderation, experts, flags)  
 * ═══════════════════════════════════════════════════════════════════════════   
 *
 * PURPOSE
 *   Gate access via public.admins + users.is_admin; expert applications;    
 *   user-reported flags; AI moderation summary; suspend/ban; revoke expert.
 * 
 * DEPENDS ON
 *   0_Utilities.js, 0_Footer.js, Supabase CDN; HTML gate #adminAccessGate.
 *
 * SECTIONS (search for these `// ───` headers)
 *   Page gate & layout | Auth read | Flag review modal | Expert review modal
 *   DOM setup | ensureAdminAccess | Expert lists | AI panel | Accordion
 *   loadAdminDashboard | Active experts / revoke | Flagged content & purge
 *
 * ═══════════════════════════════════════════════════════════════════════════
 */

// ─── State & caches ──────────────────────────────────────────────────────────

let supabase;
let currentUser;

const flaggedRowsById = new Map();
const expertApplicationsById = new Map();
const approvedExpertsById = new Map();
/** User-reported flags (not AI) older than this are purged on each admin dashboard load, and via SQL (see 012). */
const USER_REPORT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
let flagReviewContext = null;
let adminRecordId = null;
let expertReviewAppId = null;
let revokeExpertPendingUserId = null;

// ─── Page gate & mobile sidebar ──────────────────────────────────────────────

function hideAdminAccessGate() {
    document.getElementById('adminAccessGate')?.classList.add('hidden');
}

function applyAdminMobileSidebarDefaults() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar || !window.matchMedia) return;
    if (window.matchMedia('(max-width: 768px)').matches) {
        sidebar.classList.add('hidden');
    }
}

function syncAdminSidebarDesktopBreakpoint() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar || !window.matchMedia) return;
    if (window.matchMedia('(min-width: 769px)').matches) {
        sidebar.classList.remove('hidden');
    }
}

async function resolveAuthenticatedUser() {
    const client = (typeof getSupabaseClient === 'function') ? getSupabaseClient() : null;
    if (!client) return null;

    let user = null;
    let authError = null;

    for (let attempt = 0; attempt < 2; attempt++) {
        const { data, error } = await client.auth.getUser();
        if (!error && data?.user) {
            user = data.user;
            authError = null;
            break;
        }
        authError = error || null;
        await new Promise((resolve) => setTimeout(resolve, 150));
    }

    if (!user) {
        const { data: sessionData } = await client.auth.getSession();
        user = sessionData?.session?.user || null;
    }

    if (!user && authError) {
        console.warn('Admin auth read skipped:', authError?.message || authError);
    }
    return user;
}

// ─── User-reported posts: flag review modal & author moderation ─────────────

function closeFlagReviewModal() {
    const modal = document.getElementById('flaggedReviewModal');
    if (modal) modal.classList.add('hidden');
    flagReviewContext = null;
}

function setFlagModalLoading(msg) {
    const note = document.getElementById('flaggedReviewLoadNote');
    const content = document.getElementById('flaggedReviewContent');
    if (note) note.textContent = msg || '';
    if (content) {
        if (msg) {
            content.classList.add('hidden');
        } else {
            content.classList.remove('hidden');
        }
    }
}

/** User-reported queue: not AI flags, not closed as dismissed (hidden from list). */
function isUserReportModerationQueueRow(row) {
    if (!row) return false;
    if (String(row.flagged_by || '').toLowerCase().includes('ai')) return false;
    if (String(row.status || '').toLowerCase().trim() === 'dismissed') return false;
    return true;
}

function formatUserSuspensionLine(author) {
    if (!author) return '';
    if (!author.is_suspended) return 'Posting: allowed';
    if (author.suspended_until) {
        const t = new Date(author.suspended_until);
        if (!Number.isNaN(t.getTime()) && t.getTime() > Date.now()) {
            return `Suspended from posting until ${t.toLocaleString()}`;
        }
    }
    return 'Suspended from posting (indefinite ban)';
}

function adminUsername(person) {
    const handle = String(person?.username || '').trim().replace(/^@+/, '');
    return handle ? `@${handle}` : 'Username not set';
}

async function resolveReporterLabel(flaggedBy) {
    const raw = String(flaggedBy || 'unknown');
    if (!/^[0-9a-f-]{36}$/i.test(raw)) {
        if (String(raw).toLowerCase().includes('ai') && !raw.includes('@')) return 'AI moderation';
        if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(raw)) {
            const { data } = await supabase.from('users').select('username').eq('email', raw).maybeSingle();
            return adminUsername(data);
        }
        return raw;
    }
    const { data, error } = await supabase
        .from('users')
        .select('username, full_name')
        .eq('id', raw)
        .maybeSingle();
    if (error || !data) return raw;
    return adminUsername(data);
}

async function openFlagReviewModal(flagId) {
    const row = flaggedRowsById.get(flagId);
    if (!row) {
        showAppAlert('Review', 'This flag is no longer in the list. Refresh the page.', 'info');
        return;
    }

    setFlagModalLoading('Loading post and author…');
    const modal = document.getElementById('flaggedReviewModal');
    if (modal) modal.classList.remove('hidden');

    const isCommentReport = row.content_type === 'comment' && !!row.comment_id;
    const { data: parentPost, error: postErr } = await supabase
        .from('posts')
        .select('id, title, body, image_url, hashtags, category, user_id, created_at')
        .eq('id', row.post_id)
        .maybeSingle();

    let comment = null;
    let commentErr = null;
    if (isCommentReport) {
        const result = await supabase.from('comments').select('id,body,user_id').eq('id', row.comment_id).maybeSingle();
        comment = result.data;
        commentErr = result.error;
    }
    const post = isCommentReport && comment
        ? { ...(parentPost || {}), id: row.post_id, user_id: comment.user_id || row.reported_user_id, title: 'Reported comment', body: comment.body || '' }
        : parentPost;

    if ((postErr && !isCommentReport) || (!post && !isCommentReport) || (isCommentReport && !comment)) {
        flagReviewContext = { row, post: null, author: null };
        document.getElementById('flaggedReviewHeading').textContent = 'Review flag (post missing)';
        document.getElementById('flaggedReviewMeta').textContent =
            `Flag id: ${row.id} • Reported: ${formatDate(row.created_at)} • Current: ${row.status || 'pending'}`;
        document.getElementById('flaggedReviewPostTitle').textContent = '—';
        document.getElementById('flaggedReviewCategory').textContent = isCommentReport
            ? 'This comment may have been deleted. You can still update flag status.'
            : (postErr ? `Could not load post: ${postErr.message}` : 'This post may have been deleted. You can still update flag status.');
        document.getElementById('flaggedReviewPostBody').textContent = '';
        document.getElementById('flaggedReviewImageWrap')?.classList.add('hidden');
        document.getElementById('flaggedReviewHashtags').style.display = 'none';
        document.getElementById('flaggedReviewAuthor').textContent = '—';
        document.getElementById('flaggedReviewAuthorStatus').textContent = '';
        document.getElementById('flaggedReviewReason').textContent = row.reason || 'No reason provided';
        const sel = document.getElementById('flagStatusSelect');
        if (sel) {
            const v = (row.status || 'pending').toLowerCase();
            const allowed = ['pending', 'in_review', 'resolved', 'dismissed'];
            sel.value = allowed.includes(v) ? v : 'pending';
        }
        document.getElementById('deletePostAdminBtn').disabled = true;
        document.getElementById('suspendUserBtn').disabled = true;
        document.getElementById('banUserBtn').disabled = true;
        document.getElementById('liftSuspensionBtn').disabled = true;
        setFlagModalLoading('');
        return;
    }

    document.getElementById('deletePostAdminBtn').disabled = isCommentReport;
    document.getElementById('suspendUserBtn').disabled = false;
    document.getElementById('banUserBtn').disabled = false;
    document.getElementById('liftSuspensionBtn').disabled = false;

    const { data: author, error: authorErr } = await supabase
        .from('users')
        .select('id, username, full_name, is_suspended, suspended_until')
        .eq('id', post.user_id)
        .maybeSingle();

    if (authorErr) {
        console.warn('Author load:', authorErr);
    }

    const reporterLabel = await resolveReporterLabel(row.flagged_by);
    const isAi = String(row.flagged_by || '').toLowerCase().includes('ai');
    const heading = document.getElementById('flaggedReviewHeading');
    if (heading) {
        heading.textContent = isCommentReport
            ? 'Review user-reported comment'
            : (isAi ? 'Review AI-flagged post' : 'Review user-reported post');
    }

    document.getElementById('flaggedReviewMeta').textContent =
        `Flag id: ${row.id} • Reported: ${formatDate(row.created_at)} • By: ${reporterLabel} • Current: ${row.status || 'pending'}`;

    document.getElementById('flaggedReviewPostTitle').textContent = isCommentReport
        ? `Comment on: ${parentPost?.title || 'Post'}`
        : (post.title || 'Untitled');
    const catEl = document.getElementById('flaggedReviewCategory');
    if (catEl) {
        const bits = isCommentReport
            ? ['Reported comment', `Post id: ${row.post_id}`]
            : [post.category, post.created_at ? `Posted ${formatDate(post.created_at)}` : ''].filter(Boolean);
        catEl.textContent = bits.join(' · ');
    }

    const bodyEl = document.getElementById('flaggedReviewPostBody');
    if (bodyEl) {
        bodyEl.textContent = post.body && String(post.body).trim() ? post.body : '(No body text)';
    }

    const imgWrap = document.getElementById('flaggedReviewImageWrap');
    const img = document.getElementById('flaggedReviewImage');
    if (!isCommentReport && post.image_url && img && imgWrap) {
        img.src = post.image_url;
        img.alt = 'Post image';
        imgWrap.classList.remove('hidden');
    } else if (imgWrap) {
        imgWrap.classList.add('hidden');
    }

    const ht = document.getElementById('flaggedReviewHashtags');
    if (ht) {
        ht.textContent = !isCommentReport && post.hashtags ? String(post.hashtags).trim() : '';
        ht.style.display = !isCommentReport && post.hashtags ? 'block' : 'none';
    }

    const authorLine = author
        ? `${author.full_name || 'User'} (${adminUsername(author)})`
        : `User id: ${post.user_id}`;
    document.getElementById('flaggedReviewAuthor').textContent = authorLine;
    document.getElementById('flaggedReviewAuthorStatus').textContent = formatUserSuspensionLine(author || {});

    document.getElementById('flaggedReviewReason').textContent = row.reason || 'No reason provided';

    const sel = document.getElementById('flagStatusSelect');
    if (sel) {
        const v = (row.status || 'pending').toLowerCase();
        const allowed = ['pending', 'in_review', 'resolved', 'dismissed'];
        sel.value = allowed.includes(v) ? v : 'pending';
    }

    flagReviewContext = { row, post, author: author || { id: post.user_id } };
    setFlagModalLoading('');
}

async function saveFlagStatusFromModal() {
    if (!flagReviewContext?.row?.id) return;
    const status = document.getElementById('flagStatusSelect')?.value || 'pending';
    const { error } = await supabase
        .from('flagged_content')
        .update({ status })
        .eq('id', flagReviewContext.row.id);
    if (error) {
        showAppAlert('Update failed', error.message || 'Could not save status', 'error');
        return;
    }
    recordActivityAction('Post report marked '+status,flagReviewContext.post?.user_id||flagReviewContext.row.reported_user_id,flagReviewContext.post?.title);
    flagReviewContext.row.status = status;
    showAppAlert('Saved', 'Flag status updated.', 'success');
    await loadAdminDashboard();
    closeFlagReviewModal();
}

async function adminDeletePostById(postId) {
    const { error } = await supabase.from('posts').delete().eq('id', postId);
    if (error) throw error;
}

async function deletePostFromModal() {
    if (!flagReviewContext?.post?.id) return;
    let proceed = true;
    if (typeof CustomAlert !== 'undefined' && typeof CustomAlert.confirm === 'function') {
        proceed = await CustomAlert.confirm(
            'Delete post',
            'Delete this post permanently? This cannot be undone.',
            { confirmText: 'Delete', cancelText: 'Cancel', danger: true }
        );
    } else if (typeof confirm === 'function') {
        proceed = confirm('Delete this post permanently? This cannot be undone.');
    }
    if (!proceed) return;
    try {
        await adminDeletePostById(flagReviewContext.post.id);
        recordActivityAction('Post deleted',flagReviewContext.post?.user_id,flagReviewContext.post?.title);
        showAppAlert('Deleted', 'The post was removed.', 'success');
        await loadAdminDashboard();
        closeFlagReviewModal();
    } catch (err) {
        showAppAlert('Delete failed', err?.message || String(err), 'error');
    }
}

async function suspendAuthorFromModal() {
    const authorId = flagReviewContext?.post?.user_id;
    if (!authorId) return;
    if (authorId === currentUser?.id) {
        showAppAlert('Not allowed', 'You cannot suspend your own account from here.', 'error');
        return;
    }
    const days = parseInt(document.getElementById('suspendDurationSelect')?.value || '7', 10);
    const until = new Date();
    until.setDate(until.getDate() + days);
    const { error } = await supabase
        .from('users')
        .update({ is_suspended: true, suspended_until: until.toISOString() })
        .eq('id', authorId);
    if (error) {
        showAppAlert('Suspend failed', error.message || 'Check database column suspended_until (see SQL/004_admin_moderation.sql).', 'error');
        return;
    }
    recordActivityAction('Posting suspended',flagReviewContext.post?.user_id,flagReviewContext.post?.title);
    showAppAlert('Suspended', `User cannot create new posts until ${until.toLocaleString()}.`, 'success');
    await openFlagReviewModal(flagReviewContext.row.id);
}

async function banAuthorFromModal() {
    const authorId = flagReviewContext?.post?.user_id;
    if (!authorId) return;
    if (authorId === currentUser?.id) {
        showAppAlert('Not allowed', 'You cannot ban your own account from here.', 'error');
        return;
    }
    let banProceed = true;
    if (typeof CustomAlert !== 'undefined' && typeof CustomAlert.confirm === 'function') {
        banProceed = await CustomAlert.confirm(
            'Ban from posting',
            'Ban this user from posting indefinitely? They can still browse unless you add more rules later.',
            { confirmText: 'Ban', cancelText: 'Cancel', danger: true }
        );
    } else if (typeof confirm === 'function') {
        banProceed = confirm('Ban this user from posting indefinitely? They can still browse unless you add more rules later.');
    }
    if (!banProceed) return;
    const { error } = await supabase
        .from('users')
        .update({ is_suspended: true, suspended_until: null })
        .eq('id', authorId);
    if (error) {
        showAppAlert('Ban failed', error.message || String(error), 'error');
        return;
    }
    recordActivityAction('Posting ban applied',flagReviewContext.post?.user_id,flagReviewContext.post?.title);
    showAppAlert('Banned', 'User is blocked from creating new posts.', 'success');
    await openFlagReviewModal(flagReviewContext.row.id);
}

async function liftAuthorFromModal() {
    const authorId = flagReviewContext?.post?.user_id;
    if (!authorId) return;
    let liftProceed = true;
    if (typeof CustomAlert !== 'undefined' && typeof CustomAlert.confirm === 'function') {
        liftProceed = await CustomAlert.confirm(
            'Lift suspension',
            'Lift posting suspension / ban for this user?',
            { confirmText: 'Lift ban', cancelText: 'Cancel' }
        );
    } else if (typeof confirm === 'function') {
        liftProceed = confirm('Lift posting suspension / ban for this user?');
    }
    if (!liftProceed) return;
    let error = null;
    ({ error } = await supabase
        .from('users')
        .update({ is_suspended: false, suspended_until: null })
        .eq('id', authorId));
    if (error && /suspended_until|column/i.test(String(error.message || ''))) {
        ({ error } = await supabase.from('users').update({ is_suspended: false }).eq('id', authorId));
    }
    if (error) {
        showAppAlert('Update failed', error.message || String(error), 'error');
        return;
    }
    recordActivityAction('Posting suspension lifted',flagReviewContext.post?.user_id,flagReviewContext.post?.title);
    showAppAlert('OK', 'User may create posts again (if no other blocks apply).', 'success');
    await openFlagReviewModal(flagReviewContext.row.id);
}

// ─── Expert application: approve / reject modal ─────────────────────────────

function renderExpertCredentialLinks(element, value) {
    if (!element) return;

    const text = String(value || 'Not provided');
    const urlPattern = /https?:\/\/[^\s<>"']+/gi;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    let match;

    while ((match = urlPattern.exec(text))) {
        const rawMatch = match[0];
        const url = rawMatch.replace(/[),.;!?]+$/g, '');
        if (!url) continue;

        let parsed;
        try {
            parsed = new URL(url);
        } catch {
            continue;
        }

        if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) continue;

        const start = match.index;
        const end = start + url.length;
        fragment.append(document.createTextNode(text.slice(cursor, start)));

        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = url;
        fragment.append(link);

        cursor = end;
        // Keep punctuation outside the link as ordinary submitted text.
        fragment.append(document.createTextNode(rawMatch.slice(url.length)));
        cursor += rawMatch.length - url.length;
    }

    fragment.append(document.createTextNode(text.slice(cursor)));
    element.replaceChildren(fragment);
}

function closeExpertReviewModal() {
    document.getElementById('expertReviewModal')?.classList.add('hidden');
    expertReviewAppId = null;
    const ta = document.getElementById('expertDecisionNote');
    if (ta) ta.value = '';
}

function openExpertReviewModal(appId) {
    const app = expertApplicationsById.get(appId);
    if (!app) {
        showAppAlert('Application', 'Could not load this application. Refresh the page.', 'info');
        return;
    }
    expertReviewAppId = appId;
    const noteEl = document.getElementById('expertDecisionNote');
    if (noteEl) noteEl.value = '';
    const meta = `${app.full_name || 'Applicant'} · ${adminUsername(app.userRow)} · ${app.course || '—'} · Submitted: ${app.submitted_at ? formatDate(app.submitted_at) : '—'}`;
    document.getElementById('expertReviewMeta').textContent = meta;
    document.getElementById('expertReviewWhy').textContent = expertWhyText(app) || '—';
    renderExpertCredentialLinks(document.getElementById('expertReviewCredentials'), app.credentials);
    const st = String(app.status || 'pending').toLowerCase();
    const pending = st === 'pending';
    document.getElementById('expertReviewStatusLine').textContent = pending
        ? 'Status: pending review.'
        : `Status: ${escapeHtml(app.status || '')} — decisions are final from this screen (refresh list after changes).`;
    const actions = document.getElementById('expertReviewActions');
    if (actions) actions.style.display = pending ? 'flex' : 'none';
    const noteWrap = document.getElementById('expertDecisionNoteWrap');
    if (noteWrap) noteWrap.style.display = pending ? 'block' : 'none';
    document.getElementById('expertReviewModal').classList.remove('hidden');
}

function buildExpertDecisionNotificationMessage(approved, noteRaw) {
    const note = (noteRaw || '').trim();
    const base = approved
        ? 'Congratulations! Your wellness expert application was approved. Thank you for contributing to GC FitShare.'
        : 'Your expert application was not approved at this time. You may apply again later if your qualifications change.';
    if (!note) return base;
    return `${base}\n\nMessage from the team:\n${note}`;
}

async function finalizeExpertApplication(appId, approved) {
    const app = expertApplicationsById.get(appId);
    if (!app) {
        showAppAlert('Error', 'Missing application.', 'error');
        return;
    }
    if (!adminRecordId) {
        const { data: selfAdm, error: selfErr } = await supabase
            .from('users')
            .select('is_admin')
            .eq('id', currentUser.id)
            .maybeSingle();
        if (selfErr || !selfAdm?.is_admin) {
            showAppAlert(
                'Error',
                'Missing admin reviewer id. Add your user to public.admins in Supabase, or ensure users.is_admin is set.',
                'error'
            );
            return;
        }
    }
    const st = String(app.status || 'pending').toLowerCase();
    if (st !== 'pending') {
        showAppAlert('Already decided', 'This application is no longer pending.', 'info');
        return;
    }

    let noteToApplicant = '';
    if (appId === expertReviewAppId) {
        noteToApplicant = (document.getElementById('expertDecisionNote')?.value || '').trim();
    }

    if (approved) {
        let okApprove = true;
        if (typeof CustomAlert !== 'undefined' && typeof CustomAlert.confirm === 'function') {
            okApprove = await CustomAlert.confirm(
                'Approve expert',
                'Approve this applicant as a wellness expert? They will get an in-app notification.',
                { confirmText: 'Approve', cancelText: 'Cancel' }
            );
        } else if (typeof confirm === 'function') {
            okApprove = confirm('Approve this applicant as a wellness expert? They will get an in-app notification.');
        }
        if (!okApprove) return;
    } else {
        let okReject = true;
        if (typeof CustomAlert !== 'undefined' && typeof CustomAlert.confirm === 'function') {
            okReject = await CustomAlert.confirm(
                'Reject application',
                'Reject this application? The applicant will be notified.',
                { confirmText: 'Reject', cancelText: 'Cancel', danger: true }
            );
        } else if (typeof confirm === 'function') {
            okReject = confirm('Reject this application? The applicant will be notified.');
        }
        if (!okReject) return;
    }

    try {
        const updatePayload = {
            status: approved ? 'approved' : 'rejected'
        };
        if (adminRecordId) updatePayload.reviewed_by = adminRecordId;
        if (noteToApplicant) {
            updatePayload.decision_note = noteToApplicant;
        }

        if (approved) {
            if (!app.user_id) {
                throw new Error('Application is missing user_id — cannot set expert status.');
            }
            // Preferred: SECURITY DEFINER RPC (SQL/013). Fallback: direct update (needs SQL/011 policies).
            let { error: euErr } = await supabase.rpc('gcfs_admin_grant_expert', { p_user_id: app.user_id });
            const grantMissing = euErr && /function|routine|does not exist|schema cache/i.test(String(euErr.message || ''));
            if (grantMissing) {
                ({ error: euErr } = await supabase
                    .from('users')
                    .update({ is_expert: true })
                    .eq('id', app.user_id));
            }
            if (euErr) {
                showAppAlert(
                    'Expert status blocked (database)',
                    'Could not set users.is_expert — Row Level Security is blocking the update.\n\n'
                        + 'Run SQL/013_admin_expert_rpc.sql in the Supabase SQL Editor, then approve again.\n\n'
                        + `Details: ${euErr.message || euErr}`,
                    'error'
                );
                return;
            }
        }

        let { error: uErr } = await supabase
            .from('expert_applications')
            .update(updatePayload)
            .eq('id', appId);

        if (uErr && noteToApplicant && /decision_note|column/i.test(String(uErr.message || ''))) {
            delete updatePayload.decision_note;
            ({ error: uErr } = await supabase.from('expert_applications').update(updatePayload).eq('id', appId));
            console.warn('decision_note column missing — add SQL/008_expert_decision_note.sql. Note still sent in notification.');
        }
        if (uErr) {
            if (approved && app.user_id) {
                await supabase.rpc('gcfs_admin_revoke_expert', { p_user_id: app.user_id })
                    .then(() => {}, () => supabase.from('users').update({ is_expert: false }).eq('id', app.user_id));
            }
            throw uErr;
        }

        recordActivityAction(approved ? 'Expert application approved' : 'Expert application rejected',app.user_id,app.full_name);
        const message = buildExpertDecisionNotificationMessage(approved, noteToApplicant);

        const { error: nErr } = await supabase.from('notifications').insert({
            user_id: app.user_id,
            actor_id: currentUser.id,
            type: 'expert_application_result',
            title: approved ? 'Expert application approved' : 'Expert application decision',
            message,
            is_read: false
        });
        if (nErr) console.warn('Applicant notification:', nErr.message || nErr);

        showAppAlert(
            approved ? 'Approved' : 'Rejected',
            approved
                ? 'The user is now a wellness expert and has been notified in-app.'
                : 'The applicant has been notified in-app.',
            'success'
        );
        closeExpertReviewModal();
        await loadAdminDashboard();
    } catch (err) {
        showAppAlert('Update failed', err?.message || String(err), 'error');
    }
}

// ─── Bind modal buttons & delegated dashboard clicks ─────────────────────────

function setupExpertReviewModalEvents() {
    document.getElementById('closeExpertReviewModal')?.addEventListener('click', closeExpertReviewModal);
    document.getElementById('expertReviewModal')?.addEventListener('click', (e) => {
        if (e.target.id === 'expertReviewModal') closeExpertReviewModal();
    });
    document.getElementById('expertApproveBtn')?.addEventListener('click', () => {
        if (expertReviewAppId) finalizeExpertApplication(expertReviewAppId, true);
    });
    document.getElementById('expertRejectBtn')?.addEventListener('click', () => {
        if (expertReviewAppId) finalizeExpertApplication(expertReviewAppId, false);
    });
}

function setupFlagReviewModalEvents() {
    document.getElementById('closeFlaggedReviewModal')?.addEventListener('click', closeFlagReviewModal);
    document.getElementById('flaggedReviewModal')?.addEventListener('click', (e) => {
        if (e.target.id === 'flaggedReviewModal') closeFlagReviewModal();
    });
    document.getElementById('saveFlagStatusBtn')?.addEventListener('click', saveFlagStatusFromModal);
    document.getElementById('deletePostAdminBtn')?.addEventListener('click', deletePostFromModal);
    document.getElementById('suspendUserBtn')?.addEventListener('click', suspendAuthorFromModal);
    document.getElementById('banUserBtn')?.addEventListener('click', banAuthorFromModal);
    document.getElementById('liftSuspensionBtn')?.addEventListener('click', liftAuthorFromModal);

    document.addEventListener('click', (e) => {
        const view = e.target.closest('.btn-expert-view');
        if (view) {
            openExpertReviewModal(view.getAttribute('data-app-id'));
            return;
        }
        const btn = e.target.closest('.btn-review-flag');
        if (!btn) return;
        const fid = btn.getAttribute('data-flag-id');
        if (fid) openFlagReviewModal(fid);
    });
}

// ─── App entry (DOM ready) ───────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
    const uidEarly = typeof tryGetSessionUserIdSync === 'function' ? tryGetSessionUserIdSync() : null;
    const showFromCache = uidEarly && typeof getCachedAdminNavVisibility === 'function' && getCachedAdminNavVisibility(uidEarly) === true;
    if (showFromCache) hideAdminAccessGate();

    setupExpertReviewModalEvents();
    setupFlagReviewModalEvents();
    setupRevokeExpertModalEvents();
    setupActiveExpertDetailModal();
    // Initialize admin tool cards
    try {
        initAdminToolCards();
    } catch (error) {
        console.warn('Admin tool cards initialization failed:', error);
    }
    try {
        supabase = (typeof getSupabaseClient === 'function') ? getSupabaseClient() : null;

        if (!supabase) {
            for (let i = 0; i < 8 && !supabase; i++) {
                await new Promise((resolve) => setTimeout(resolve, 150));
                supabase = (typeof getSupabaseClient === 'function') ? getSupabaseClient() : null;
            }
        }

        currentUser = await resolveAuthenticatedUser();
        if (!supabase || !currentUser) {
            window.location.href = '/HTML/1_LogIn_Page.html';
            return;
        }

        if (await redirectIncompleteProfileSetup(currentUser)) return;

        const isAdmin = await ensureAdminAccess();
        if (!isAdmin) return;
        initUserDirectory();
        initActivityControls();
        initStudentControls();
        initAdminExports();
        setupCounsellingAnalyticsModal();
        hideAdminAccessGate();
        applyAdminMobileSidebarDefaults();
        window.addEventListener('resize', syncAdminSidebarDesktopBreakpoint);

        await loadAdminDashboard();
    } catch (err) {
        console.error('Admin dashboard init failed:', err);
        showAppAlert('Admin Dashboard Error', 'Admin dashboard failed to load. Redirecting to Home.', 'error');
        window.location.href = '/HTML/2_Main_Feed.html';
    }
});

// ─── Admin access (admins table or users.is_admin) ───────────────────────────

async function ensureAdminAccess() {
    try {
        const { data, error } = await supabase
            .from('admins')
            .select('id')
            .eq('user_id', currentUser.id)
            .maybeSingle();

        if (!error && data?.id) {
            adminRecordId = data.id;
            cacheAdminNavVisibility(true, currentUser.id);
            return true;
        }

        const { data: urow, error: uerr } = await supabase
            .from('users')
            .select('is_admin')
            .eq('id', currentUser.id)
            .maybeSingle();

        if (!uerr && urow?.is_admin) {
            adminRecordId = null;
            cacheAdminNavVisibility(true, currentUser.id);
            return true;
        }

        adminRecordId = null;
        cacheAdminNavVisibility(false, currentUser.id);
        showAppAlert('Access Denied', 'Access denied. Admin only.', 'error');
        window.location.href = '/HTML/2_Main_Feed.html';
        return false;
    } catch (_err) {
        adminRecordId = null;
        cacheAdminNavVisibility(false, currentUser?.id);
        showAppAlert('Verification Failed', 'Unable to verify admin access.', 'error');
        window.location.href = '/HTML/2_Main_Feed.html';
        return false;
    }
}

// ─── Expert application queue: list UI ───────────────────────────────────────

function expertWhyText(row) {
    const v = row.why_apply
        ?? row.field_of_expertise
        ?? row.motivation
        ?? row.reason
        ?? row.apply_reason
        ?? '';
    return String(v || 'Not specified');
}

function renderExpertApplicationRow(row) {
    const whyFull = expertWhyText(row);
    const credFull = String(row.credentials || 'Not provided');
    const name = escapeHtml(row.full_name || 'Applicant');
    const course = escapeHtml(row.course || 'No course');
    const st = escapeHtml(row.status || 'pending');
    const when = row.submitted_at ? formatDate(row.submitted_at) : '';
    const why = escapeHtml(whyFull.slice(0, 220));
    const cred = escapeHtml(credFull.slice(0, 220));
    const pending = String(row.status || 'pending').toLowerCase() === 'pending';
    const actions = `
        <div class="row-actions expert-app-actions">
            <button type="button" class="btn-expert-view" data-app-id="${row.id}">
                ${pending ? 'Review / accept or reject' : 'View full submission'}
            </button>
        </div>`;
    return `
        <article class="row" data-app-id="${row.id}">
            <p class="row-title">${name}</p>
            <p class="row-meta">${escapeHtml(adminUsername(row.userRow))} • ${course} • ${st}${when ? ` • ${when}` : ''}</p>
            <p class="row-text"><strong>Why / motivation:</strong> ${why}${whyFull.length > 220 ? '…' : ''}</p>
            <p class="row-text"><strong>Credentials (preview):</strong> ${cred}${credFull.length > 220 ? '…' : ''}</p>
            ${actions}
        </article>`;
}

function isExpertApplicationDecidedApproved(row) {
    const s = String(row?.status || '').toLowerCase().trim();
    return s === 'approved' || s === 'accepted';
}

async function loadExpertApplications() {
    const container = document.getElementById('expertApplicationsList');
    try {
        const rows = await analyticsRows('expert_applications','*');
        rows.sort((a,b)=>String(b.submitted_at||'').localeCompare(String(a.submitted_at||'')));
        const people=await adminPeopleFor(rows.map(r=>r.user_id));
        expertApplicationsById.clear();
        rows.forEach(row=>{row.userRow=people.get(row.user_id);expertApplicationsById.set(row.id,row);});
        renderExpertApplicationsQueue(rows);
        return rows;
    } catch(err) {
        container.innerHTML=`<p class="empty">Failed to load expert applications: ${escapeHtml(err?.message||'Unknown error')}</p>`;
        return null;
    }
}
function renderExpertApplicationsQueue(rows) {
    const page=adminToolPage('expertApplicationsList',rows,queueDecisionOptions,adminStatus,expertQueueSearch,()=>renderExpertApplicationsQueue(rows));
    document.getElementById('expertApplicationsList').innerHTML=page.length?page.map(renderExpertApplicationRow).join(''):'<p class="empty">No matching applications.</p>';
}

// ─── AI moderation summary panel ─────────────────────────────────────────────

async function loadAiModerationDashboardData() {
    try {
        const rows=await analyticsRows('ai_moderation_attempts','id,title_preview,reason,created_at,user_id');
        const people=await adminPeopleFor(rows.map(r=>r.user_id));
        rows.forEach(r=>r.user=people.get(r.user_id));
        rows.sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
        return {total:rows.length,rows};
    } catch(e) {return {total:null,rows:[],errorMessage:e.message};}
}
function renderAiBlockAttemptsList(rows,errorMessage='') {
    const container=document.getElementById('aiBlockAttemptsList');
    const page=adminToolPage('aiBlockAttemptsList',rows,queueAllOptions,()=> 'all',r=>adminSearchText(r.title_preview,r.reason,adminPersonText(r.user)),()=>renderAiBlockAttemptsList(rows,errorMessage));
    container.innerHTML=page.length?page.map(r=>`<article class="row"><p class="row-title">${escapeHtml(r.title_preview||'(No title)')}</p><p class="row-meta">${formatDate(r.created_at)} · ${escapeHtml(r.user?.full_name||'Unknown user')} · ${escapeHtml(adminUsername(r.user))}</p><p class="row-text"><strong>AI reason:</strong> ${escapeHtml(r.reason||'—')}</p></article>`).join(''):`<p class="empty">${escapeHtml(errorMessage?'Could not load AI attempts: '+errorMessage:'No matching AI block attempts.')}</p>`;
}

// ─── Admin Tool Cards & Modals ───────────────────────────────────────────────

const toolModalMap = {
    'total-users': 'directoryModal',
    'pending-posts': 'pendingPostsModal',
    'expert-apps': 'expertAppsModal',
    'active-experts': 'activeExpertsModal',
    'expert-history': 'expertHistoryModal',
    'reports': 'reportsModal',
    'reported-accounts': 'reportedAccountsModal',
    'ai-blocks': 'aiBlocksModal',
    'counselling-analytics': 'counsellingAnalyticsModal'
};
// Each tool keeps independent search/status/page state; filter the full fetched data before paging.
const adminToolViews = new Map();
const adminToolPageSize = 6;
function adminStatus(row) {
    const status = String(row?.status || 'pending').trim().toLowerCase();
    return status === 'accepted' ? 'approved' : status;
}
function adminSearchText(...parts) {
    return parts.flat(Infinity).filter(v => v != null).join(' ').toLowerCase();
}
function adminPersonText(person) { return [person?.full_name,person?.username,person?.course]; }
function filterAdminRecords(rows, state, statusOf, searchOf) {
    const term = state.search.trim().toLowerCase().replace(/^@/, '');
    return rows.filter(row => (state.status === 'all' || statusOf(row) === state.status) && (!term || searchOf(row).includes(term)));
}
function adminToolPage(id, rows, options, statusOf, searchOf, redraw) {
    const list = document.getElementById(id);
    let state = adminToolViews.get(id);
    if (!state) {
        state = {search:'',status:options[0][0],page:0};
        adminToolViews.set(id,state);
        const controls = document.createElement('div');
        controls.className = 'admin-queue-controls';
        const label = document.createElement('label');
        label.textContent = 'Search records';
        const search = document.createElement('input');
        search.type = 'search'; search.placeholder = 'Search name, username, title or details…'; search.className = 'expert-search-input';
        label.append(search); controls.append(label);
        const tabs = document.createElement('div'); tabs.className = 'admin-queue-tabs'; tabs.setAttribute('role','group'); tabs.setAttribute('aria-label','Filter by status');
        for (const [value,text] of options) {
            const button = document.createElement('button'); button.type = 'button'; button.dataset.status = value; button.textContent = text;
            button.onclick = () => {state.status=value; state.page=0; state.redraw();}; tabs.append(button);
        }
        if (options.length > 1) controls.append(tabs);
        const count = document.createElement('p'); count.className='row-meta'; count.setAttribute('role','status'); controls.append(count);
        list.before(controls);
        const pager = document.createElement('nav'); pager.className='activity-pages admin-queue-pager'; pager.setAttribute('aria-label','Record pages');
        const prev=document.createElement('button'), next=document.createElement('button'), page=document.createElement('span');
        prev.type=next.type='button'; prev.textContent='Previous'; next.textContent='Next'; page.setAttribute('role','status');
        pager.append(prev,page,next); list.after(pager);
        prev.onclick=()=>{state.page--;state.redraw();}; next.onclick=()=>{state.page++;state.redraw();};
        search.oninput=()=>{state.search=search.value;state.page=0;state.redraw();};
        Object.assign(state,{tabs,count,prev,next,pageLabel:page});
    }
    state.redraw=()=>{redraw();list.scrollTop=0;};
    const matching=filterAdminRecords(rows,state,statusOf,searchOf);
    const pages=Math.max(1,Math.ceil(matching.length/adminToolPageSize));
    state.page=Math.max(0,Math.min(state.page,pages-1));
    for(const button of state.tabs.children) button.setAttribute('aria-pressed',String(button.dataset.status===state.status));
    state.count.textContent=`${matching.length} of ${rows.length} records`;
    state.pageLabel.textContent=`Page ${state.page+1} of ${pages}`;
    state.prev.disabled=state.page===0;state.next.disabled=state.page===pages-1;
    return matching.slice(state.page*adminToolPageSize,(state.page+1)*adminToolPageSize);
}
const queueDecisionOptions=[['pending','Pending'],['approved','Approved'],['rejected','Rejected'],['all','All']];
const queueReportOptions=[['pending','Pending'],['in_review','In review'],['resolved','Resolved'],['dismissed','Dismissed'],['all','All']];
const queueAllOptions=[['all','All']];
function postQueueStatus(row) {return adminStatus(row)==='published'?'approved':adminStatus(row);}
function postQueueSearch(row) {return adminSearchText(row.title,row.body,row.category,row.hashtags,row.ai_moderation_reason,adminPersonText(row.user));}
function expertQueueSearch(row) {return adminSearchText(row.full_name,row.course,row.credentials,expertWhyText(row),adminPersonText(row.userRow));}
async function adminPeopleFor(ids, fields='id,full_name,username,course') {
    const people=new Map(); const unique=[...new Set(ids.filter(Boolean))];
    for(let start=0;start<unique.length;start+=80) {
        const {data,error}=await supabase.from('users').select(fields).in('id',unique.slice(start,start+80));
        if(error) throw error;
        for(const row of data||[]) people.set(row.id,row);
    }
    return people;
}
function initUserDirectory() {
  const card = document.querySelector('[data-tool="total-users"]');
  const badge = document.getElementById('directoryCount');
  const search = document.getElementById('directorySearch');
  const department = document.getElementById('directoryDepartment');
  for (const code of [...Object.keys(colleges),'Unspecified']) {
    const option=document.createElement('option');
    option.value=code;
    option.textContent=colleges[code] ? code+' — '+colleges[code] : code;
    department.append(option);
  }
  const status = document.getElementById('directoryStatus');
  const list = document.getElementById('directoryList');

  let profiles = [];
  let loading = false;
  let directoryPage=0;
  const role=document.createElement('select');role.className='expert-search-input';role.setAttribute('aria-label','Filter user role');
  for(const [v,t] of [['all','All roles'],['admin','Admin'],['expert','Wellness expert'],['student','Student']]){const o=document.createElement('option');o.value=v;o.textContent=t;role.append(o);}
  search.after(role);
  const pager=document.createElement('nav');pager.className='activity-pages';pager.setAttribute('aria-label','User pages');
  const prev=document.createElement('button'),next=document.createElement('button'),pageLabel=document.createElement('span');
  prev.type=next.type='button';prev.textContent='Previous';next.textContent='Next';pager.append(prev,pageLabel,next);list.after(pager);
  prev.onclick=()=>{directoryPage--;renderList();};next.onclick=()=>{directoryPage++;renderList();};
  role.onchange=()=>{directoryPage=0;renderList();};

  function renderList() {
    const term = search.value.trim().toLowerCase();
    const matches = profiles.filter(user =>
      (!department.value || studentDepartment(user) === department.value) && (role.value==='all'||role.value===(user.is_admin?'admin':user.is_expert?'expert':'student')) &&
      [user.full_name, user.username].some(value =>
        (value || '').toLowerCase().includes(term)
      )
    );

    const items = document.createDocumentFragment();
      const pages=Math.max(1,Math.ceil(matches.length/10));directoryPage=Math.max(0,Math.min(directoryPage,pages-1));
      prev.disabled=directoryPage===0;next.disabled=directoryPage===pages-1;pageLabel.textContent=`Page ${directoryPage+1} of ${pages}`;
      for (const user of matches.slice(directoryPage*10,(directoryPage+1)*10)) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      const name = user.full_name?.trim() || 'Unnamed user';
      const username = user.username?.trim();

      button.type = 'button';
      button.className = 'directory-user-button';
      button.setAttribute('aria-haspopup', 'dialog');
      const roleLabel = user.is_admin ? 'Admin' : (user.is_expert ? 'Verified Expert' : 'Student');
      button.textContent = username ? `${name} (@${username}) • ${roleLabel}` : `${name} • ${roleLabel}`;
      button.prepend(createDirectoryAvatar(user));

            button.addEventListener('click', () => {
        const dialog = document.getElementById('directoryProfileDialog');
        const frame = document.getElementById('directoryProfileFrame');
        const url = new URL('/HTML/3_Profile.html', window.location.origin);

        url.searchParams.set('user', user.id);
        url.searchParams.set('view', 'directory');

        frame.title = `Profile of ${name}`;
        frame.src = url.href;
        dialog.showModal();
      });

      item.append(button);
      items.append(item);
    }

    list.replaceChildren(items);
    status.textContent = term || department.value
      ? `${matches.length} of ${profiles.length} users match your search.`
      : `${profiles.length} registered users.`;
  }

  async function loadList() {
    if (loading) return;
    loading = true;
    search.value = '';
    department.value = '';role.value='all';directoryPage=0;
    department.disabled = true;
    search.disabled = true;
    list.replaceChildren();
    status.textContent = 'Loading users…';

    try {
      let adminIds = new Set();
      try {
        const { data: admList } = await supabase.from('admins').select('user_id');
        if (admList) admList.forEach(a => { if (a.user_id) adminIds.add(a.user_id); });
      } catch (_) {}

      const users = await analyticsProfiles('id,full_name,username,course,avatar_url,is_expert,is_admin');
      for (const u of users) u.is_admin = !!u.is_admin || adminIds.has(u.id);
      profiles = users.sort((a, b) =>
        (a.full_name || a.username || '').localeCompare(b.full_name || b.username || '')
      );

      badge.textContent = String(profiles.length);
      renderList();
      department.disabled = false;
      search.disabled = false;
    } catch (error) {
      console.warn('User directory failed to load:', error);
      status.textContent = 'Could not load users. Reopen the tool to retry.';
    } finally {
      loading = false;
    }
  }

  search.disabled = true;
  department.disabled = true;
  department.addEventListener('change',()=>{directoryPage=0;renderList();});
  search.addEventListener('input',()=>{directoryPage=0;renderList();});
  card.addEventListener('click', loadList, { capture: true });

  supabase.from('users')
    .select('id', { count: 'exact', head: true })
    .then(({ count, error }) => {
      if (!error && count !== null && list.childElementCount === 0) {
        badge.textContent = String(count);
      }
    });
}
function initAdminToolCards() {
    try {
        // Card click handlers
        document.querySelectorAll('.admin-tool-card').forEach(card => {
            card.addEventListener('click', (e) => {
                // Don't open modal if clicking the button itself
                if (e.target.closest('.btn-open-tool')) {
                    e.stopPropagation();
                }
                
                const tool = card.dataset.tool;
                const modalId = toolModalMap[tool];
                if (modalId) {
                    const modal = document.getElementById(modalId);
                    if (modal) {
                        modal.classList.remove('hidden');
                    }
                }
            });
        });

        // Modal close handlers
        document.querySelectorAll('[data-close-modal]').forEach(btn => {
            btn.addEventListener('click', () => {
                const modalId = btn.dataset.closeModal;
                const modal = document.getElementById(modalId);
                if (modal) {
                    modal.classList.add('hidden');
                }
            });
        });

        // Close modal on backdrop click
        document.querySelectorAll('.modal').forEach(modal => {
            modal.addEventListener('click', (e) => {
                if (e.target === modal) {
                    modal.classList.add('hidden');
                }
            });
        });

        // Expert search
        const expertSearchBtn = document.getElementById('expertSearchBtn');
        const expertSearchInput = document.getElementById('expertSearchInput');
        
        if (expertSearchBtn && expertSearchInput) {
            expertSearchBtn.addEventListener('click', () => {
                filterExperts(expertSearchInput.value);
            });
            
            expertSearchInput.addEventListener('keypress', (e) => {
                if (e.key === 'Enter') {
                    filterExperts(expertSearchInput.value);
                }
            });
        }
    } catch (error) {
        console.warn('Admin tool cards initialization failed:', error);
    }
}

function filterExperts(searchTerm) {
    try {
        const term = searchTerm.toLowerCase();
        const expertsList = document.getElementById('approvedExpertsList');
        if (!expertsList) return;

        const expertRows = expertsList.querySelectorAll('.row');
        expertRows.forEach(row => {
            const text = row.textContent.toLowerCase();
            row.style.display = text.includes(term) ? '' : 'none';
        });
    } catch (error) {
        console.warn('Expert filter failed:', error);
    }
}

let analyticsRunning = false;
let analyticsQueued = false;
let analyticsStarted = false;
const analyticsInterval = 30000;

// Read only the columns needed by analytics. Keyset pagination also works
// when the server caps a response below the requested page size.
async function analyticsRows(table, columns, filter = query => query) {
    // Keyset pagination needs the primary key even when the export hides it.
    // All analytics tables use id; existing nested selects start with id as well.
    const selection = columns.trim();
    const pagedColumns = /^(?:id|\*)(?:\s*,|\s*$)/.test(selection)
        ? selection : `id,${selection}`;
    const rows = [];
    let lastId = null;
    while (true) {
        let query = filter(supabase.from(table).select(pagedColumns)).order('id').limit(500);
        if (lastId !== null) query = query.gt('id', lastId);
        const { data, error } = await query;
        if (error) throw error;
        if (!data.length) return rows;
        const nextId = data[data.length - 1]?.id;
        if (nextId == null || nextId === '' || nextId === 'undefined' || nextId === lastId) {
            throw new Error('Report pagination returned an invalid record ID. Please refresh and retry.');
        }
        rows.push(...data);
        lastId = nextId;
    }
}

async function analyticsCount(query) {
    const { count, error } = await query;
    if (error) throw error;
    return count;
}

async function recentEvents(table) {
    const rows = await analyticsRows(table, 'id,created_at');
    return { rows, count: rows.length };
}

function applicationOutcomes(rows) {
    if (!rows) return null;
    const counts = { Approved: 0, Pending: 0, Rejected: 0, Other: 0 };
    for (const row of rows) {
        const status = String(row.status || 'pending').trim().toLowerCase();
        if (isExpertApplicationDecidedApproved(row)) counts.Approved++;
        else if (status === 'pending') counts.Pending++;
        else if (status === 'rejected') counts.Rejected++;
        else counts.Other++;
    }
    return counts;
}

const activityPageSize = 8;
let activity = [];
let activityPage = 0;
let clearedThrough = 0;
let activityPartial = false;

let liveEvents = [];
let hiddenActivity = new Set();
let lastClear = [];
const localActions = new Map();
let sharedAuditAvailable=false;

function activityStorageKey() {
    return 'gcfs:activity-view:' + currentUser.id;
}

function readActivityView() {
    try {
        const saved = JSON.parse(localStorage.getItem(activityStorageKey()) || '{}');
        hiddenActivity = new Set(saved.hidden || []);
        lastClear = saved.lastClear || [];
    } catch { /* Keep the current view if browser storage is unavailable. */ }
}

function saveActivityView() {
    try {
        localStorage.setItem(activityStorageKey(), JSON.stringify({hidden:[...hiddenActivity], lastClear}));
    } catch { /* Clear and Undo also work in memory for this visit. */ }
    activityPage = 0;
    mergeActivity();
}

function recordActivityAction(label,target_id=null,detail='') {
    if(sharedAuditAvailable){refreshDashboardAnalytics();return;}
    const id = globalThis.crypto?.randomUUID?.() || Date.now().toString(36)+'-'+Math.random().toString(36).slice(2);
    const event = {id,label,actor_id:currentUser.id,target_id,detail,created_at:new Date().toISOString()};
    localActions.set(event.id,event);
    try { localStorage.setItem('gcfs:action:'+currentUser.id+':'+event.id, JSON.stringify(event)); } catch {}
    refreshDashboardAnalytics();
}

function initActivityControls() {
    const storageKey = 'gcfs:cleared-activity:' + currentUser.id;
    try { clearedThrough = Number(localStorage.getItem(storageKey)) || 0; } catch {}
    for (const [id, offset] of [['previousActivity', -1], ['nextActivity', 1]]) {
        document.getElementById(id).addEventListener('click', () => {
            activityPage += offset;
            drawActivityPage();
            document.getElementById('activityEvents').scrollTop = 0;
        });
    }
    readActivityView();
    const actionPrefix='gcfs:action:'+currentUser.id+':';
    try {
        for (const key of Object.keys(localStorage).filter(key => key.startsWith(actionPrefix))) {
            const event=JSON.parse(localStorage.getItem(key));
            if (event) localActions.set(event.id,event);
        }
    } catch {}
    window.addEventListener('storage', event => {
        if (event.key === activityStorageKey()) { readActivityView(); mergeActivity(); }
        if (event.key?.startsWith(actionPrefix) && event.newValue) {
            const action=JSON.parse(event.newValue);
            localActions.set(action.id,action);
            refreshDashboardAnalytics();
        }
    });
    document.getElementById('backupActivity').onclick=()=>exportAdminReport('moderation-activity','Moderation activity backup','pdf',document.getElementById('activityActions'));
    document.getElementById('clearActivity').onclick = () => {
        const keys = activity.map(event => event.key).filter(key => !hiddenActivity.has(key));
        if (!keys.length) return;
        lastClear = keys;
        for (const key of keys) hiddenActivity.add(key);
        saveActivityView();
    };
    document.getElementById('undoActivity').onclick = () => {
        for (const key of lastClear) hiddenActivity.delete(key);
        lastClear = [];
        saveActivityView();
    };
}

function renderActivity(flags, accounts, blocks, actions, people, audit, subjects) {
    const actor=id=>people.get(id)?.full_name || (people.get(id)?.username && '@'+people.get(id).username);
    liveEvents=[];
    const sources=[
        ['Post reported',flags?.filter(r=>!String(r.flagged_by||'').toLowerCase().includes('ai')),r=>actor(r.flagged_by)||'Reporter unavailable',r=>actor(r.reported_user_id||subjects.get(r.post_id)?.user_id),r=>subjects.get(r.post_id)?.title],
        ['Account reported',accounts?.rows,r=>actor(r.reporter_id)||'Reporter unavailable',r=>actor(r.reported_user_id)],
        ['AI block attempt',blocks?.rows,()=>'AI moderation',r=>actor(r.user_id),r=>r.title_preview],
        ['Admin action (local)',actions,r=>actor(r.actor_id)||'Admin unavailable',r=>actor(r.target_id),r=>r.detail],
        ['Admin action',audit,r=>r.actor_name||actor(r.actor_id)||'Admin unavailable',r=>r.target_name||actor(r.target_id),r=>r.detail]
    ];
    activityPartial=sources.some(([,rows])=>!rows);
    for(const [kind,rows,who,target,detail] of sources) for(const r of rows||[]) {
        const time=Date.parse(r.created_at);if(!Number.isFinite(time))continue;
        liveEvents.push({key:(kind==='Admin action (local)'?'Admin action':kind==='Admin action'?'Shared admin action':kind)+':'+r.id,time,label:kind==='Admin action (local)'?(r.label||'Admin action')+' (local)':r.label||kind,actor:who(r),target:target?.(r)||'Not recorded',detail:detail?.(r)||'—',source:kind});
    }
    mergeActivity();
}
function activityDisplayValues(event) {
    const date=new Date(event.time);
    return [event.actor,event.label,event.target,event.detail,reportDate.format(date),date.toLocaleTimeString('en-PH',{timeZone:'Asia/Manila',hour:'numeric',minute:'2-digit'})];
}
function activityBackupReport() {
    const rows=[...liveEvents].sort((a,b)=>b.time-a.time||a.key.localeCompare(b.key));
    return {title:'Moderation activity backup',updated:new Date().toISOString()+(activityPartial?' (partial sources)':''),headers:['Actor','Activity','Affected user','Post / details','Date (PHT)','Time (PHT)','Source'],rows:rows.map(e=>[...activityDisplayValues(e),e.source])};
}

function mergeActivity(){
    const anchor = activityPage > 0 && activity[activityPage * activityPageSize]?.key;
    activity = liveEvents.filter(event => event.time>clearedThrough && !hiddenActivity.has(event.key))
        .sort((a,b)=>b.time-a.time || a.key.localeCompare(b.key));
    if (anchor) {
        const index = activity.findIndex(event => event.key === anchor);
        if (index >= 0) activityPage = Math.floor(index / activityPageSize);
    }
    drawActivityPage();
}

function drawActivityPage() {
    const pages = Math.max(1, Math.ceil(activity.length / activityPageSize));
    activityPage = Math.max(0, Math.min(activityPage, pages - 1));
    const start = activityPage * activityPageSize;
    const list = document.getElementById('activityEvents');
    const scroll = list.scrollTop;
    const body = document.getElementById('activityRows');
    body.replaceChildren();
    for (const event of activity.slice(start,start+activityPageSize)) {
        const row=document.createElement('tr');
        for(const value of activityDisplayValues(event)){const cell=studentElement('td',value);cell.title=value;row.append(cell);}
        body.append(row);
    }
    list.scrollTop = scroll;
    document.getElementById('activityPage').textContent = 'Page ' + (activityPage + 1) + ' of ' + pages;
    document.getElementById('previousActivity').disabled = activityPage === 0;
    document.getElementById('nextActivity').disabled = activityPage + 1 === pages;
    document.getElementById('clearActivity').disabled = !activity.length;
    document.getElementById('backupActivity').disabled = !liveEvents.length || document.getElementById('activityActions').getAttribute('aria-busy')==='true';
    document.getElementById('undoActivity').hidden = !lastClear.length;
    const status = activity.length ? activity.length + ' recorded events' : 'No activity to display.';
    document.getElementById('activityStatus').textContent = status+(activityPartial?' · Some sources unavailable.':'')+(!sharedAuditAvailable?' · Shared admin audit not available; local actions only.':' · Shared admin audit enabled.');
}

async function refreshDashboardAnalytics() {
    if (document.hidden) return;
    if (analyticsRunning) {
        analyticsQueued = true;
        return;
    }
    analyticsRunning = true;
    try {
        const results = await Promise.allSettled([
            analyticsRows('expert_applications', 'id,user_id,status'),
            analyticsRows('flagged_content', 'id,post_id,reported_user_id,flagged_by,status,created_at'),
            analyticsRows('reported_accounts','id,reported_user_id,reporter_id,created_at').then(rows=>({rows,count:rows.length})),
            analyticsRows('ai_moderation_attempts','id,user_id,title_preview,created_at').then(rows=>({rows,count:rows.length})),
            analyticsCount(supabase.from('posts').select('id', { head: true, count: 'exact' }).eq('status', 'pending')),
            analyticsCount(supabase.from('users').select('id', { head: true, count: 'exact' }).eq('is_expert', true)),
            analyticsProfiles(),
            analyticsRows('gcfs_admin_activity','id,actor_id,actor_name,target_id,target_name,label,detail,created_at')
        ]);
        const [apps, flags, accounts, blocks, pending, active, people, audit] = results.map(result =>
            result.status === 'fulfilled' ? result.value : null);
        const outcomes = applicationOutcomes(apps);
        const approvedUsers = apps && new Set(apps.filter(isExpertApplicationDecidedApproved)
            .map(row => row.user_id || 'application:' + row.id)).size;
        function setBadge(id, count) {
            document.getElementById(id).textContent = count ?? '—';
        }
        setBadge('pendingPostsBadge', pending);
        setBadge('reportsBadge', flags?.filter(isUserReportModerationQueueRow).length);
        setBadge('reportedAccountsBadge', accounts?.count);
        setBadge('aiBlocksBadge', blocks?.count);
        setBadge('expertAppsBadge', outcomes?.Pending);
        setBadge('activeExpertsBadge', active);
        setBadge('expertHistoryBadge', approvedUsers);
        const userMap=await prepareStudentReports(flags,accounts?.rows || null,people);
        sharedAuditAvailable=Array.isArray(audit);
        const subjects=new Map();
        const postIds=[...new Set((flags||[]).map(r=>r.post_id).filter(Boolean))];
        for(let i=0;i<postIds.length;i+=80){
            const {data,error}=await supabase.from('posts').select('id,title,user_id').in('id',postIds.slice(i,i+80));
            if(!error)for(const post of data||[])subjects.set(post.id,post);
        }
        renderActivity(flags,accounts,blocks,[...localActions.values()],userMap,audit,subjects);
    } finally {
        analyticsRunning = false;
        if (analyticsQueued) {
            analyticsQueued = false;
            refreshDashboardAnalytics();
        }
    }
}

function updateDashboardAnalytics() {
    if (!analyticsStarted) {
        analyticsStarted = true;
        window.setInterval(refreshDashboardAnalytics, analyticsInterval);
        document.addEventListener('visibilitychange', refreshDashboardAnalytics);
        // Receive changes immediately for tables included in the project's
        // Realtime publication. Polling covers disconnected/unpublished tables.
        if (typeof supabase.channel === 'function') {
            const channel = supabase.channel('admin-dashboard-analytics');
            let timer;
            const onChange = () => {
                if (timer) return;
                timer = setTimeout(() => { timer = null; refreshDashboardAnalytics(); }, 500);
            };
            for (const table of ['expert_applications', 'users', 'posts', 'reported_accounts', 'flagged_content', 'ai_moderation_attempts']) {
                channel.on('postgres_changes', { event: '*', schema: 'public', table }, onChange);
            }
            channel.subscribe();
        }
    }
    refreshDashboardAnalytics();
}

// ─── Orchestrate full dashboard refresh ──────────────────────────────────────

async function loadAdminDashboard() {
    flaggedRowsById.clear();

    await purgeExpiredUserReports();
    await purgeExpiredReportedAccounts();

    const [, expertsResult, historyResult, flaggedResult, aiData, reportedAccountsResult, pendingPostsResult] =
        await Promise.all([
            loadExpertApplications(),
            loadApprovedExperts(),
            loadApprovedExpertHistory(),
            loadFlaggedContent(),
            loadAiModerationDashboardData(),
            loadReportedAccounts(),
            loadPendingPosts()
        ]);

    const flaggedRows = flaggedResult?.rows || [];
    const userReported = flaggedRows.filter(row=>!String(row.flagged_by||'').toLowerCase().includes('ai'));
    const pendingPosts = pendingPostsResult?.rows || [];

    updateDashboardAnalytics();

    renderAiBlockAttemptsList(aiData.rows,aiData.errorMessage);
    renderApprovedExpertsList(expertsResult);
    renderApprovedExpertHistory(historyResult);
    renderPendingPostsList(pendingPosts,pendingPostsResult?.errorMessage);

    if (flaggedResult?.errorMessage) {
        const msg = escapeHtml(flaggedResult.errorMessage);
        document.getElementById('reportedPostsList').innerHTML = `<p class="empty">Failed to load reported posts: ${msg}</p>`;
        renderReportedAccountsSection(reportedAccountsResult);
        return;
    }

    await renderFlaggedSection(userReported, 'reportedPostsList');
    renderReportedAccountsSection(reportedAccountsResult);
}

async function loadApprovedExpertHistory() {
    try {
        const data=await analyticsRows('expert_applications','id,user_id,full_name,course,submitted_at,status');

        const approved = (data || []).filter((a) => {
            const s = String(a.status || '').toLowerCase().trim();
            return s === 'approved' || s === 'accepted';
        });

        /** One card per person: same user can have multiple approved rows if they re-applied. */
        const byUser = new Map();
        const withoutUserId = [];
        for (const app of approved) {
            const uid = app.user_id;
            if (!uid) {
                withoutUserId.push({ ...app, applicationCount: 1 });
                continue;
            }
            if (!byUser.has(uid)) byUser.set(uid, []);
            byUser.get(uid).push(app);
        }
        const merged = [...withoutUserId];
        for (const apps of byUser.values()) {
            apps.sort(
                (a, b) =>
                    new Date(b.submitted_at || 0).getTime() - new Date(a.submitted_at || 0).getTime()
            );
            const latest = apps[0];
            merged.push({
                ...latest,
                applicationCount: apps.length
            });
        }
        merged.sort(
            (a, b) =>
                new Date(b.submitted_at || 0).getTime() - new Date(a.submitted_at || 0).getTime()
        );

        const userIds = [...new Set(merged.map((a) => a.user_id).filter(Boolean))];
        const userMap=Object.fromEntries(await adminPeopleFor(userIds,'id,is_expert,full_name,username,course'));

        const rows = merged.map((app) => ({
            ...app,
            stillActive: !!(userMap[app.user_id]?.is_expert),
            userRow: userMap[app.user_id] || null
        }));

        return {
            rows,
            count: rows.length,
            totalApplicationRecords: approved.length,
            errorMessage: ''
        };
    } catch (err) {
        return { rows: [], count: 0, errorMessage: err?.message || String(err) };
    }
}

function renderApprovedExpertHistory(result) {
    const container = document.getElementById('approvedExpertHistoryList');
    if (!container) return;

    const msg = result?.errorMessage;
    if (msg) {
        container.innerHTML = `<p class="empty">Could not load history: ${escapeHtml(msg)}</p>`;
        return;
    }

    const rows = adminToolPage('approvedExpertHistoryList',result?.rows||[],[['all','All'],['active','Active'],['revoked','Revoked']],r=>r.stillActive?'active':'revoked',r=>adminSearchText(r.full_name,r.course,adminPersonText(r.userRow)),()=>renderApprovedExpertHistory(result));
    if (!rows.length) {
        container.innerHTML = '<p class="empty">No matching approved applications.</p>';
        return;
    }

    container.innerHTML = rows.map((app) => {
        const displayName = escapeHtml(app.full_name || app.userRow?.full_name || app.userRow?.username || 'User');
        const course = escapeHtml(app.course || app.userRow?.course || '—');
        const handle = escapeHtml(adminUsername(app.userRow));
        const when = app.submitted_at ? formatDate(app.submitted_at) : '';
        const dupNote =
            app.applicationCount > 1 ? ` · ${app.applicationCount} applications on file` : '';
        const badge = app.stillActive
            ? '<span class="expert-history-badge expert-history-badge--active">Active expert</span>'
            : '<span class="expert-history-badge expert-history-badge--revoked">Revoked</span>';
        const removeBtn = app.stillActive && app.user_id
            ? `<div class="row-actions expert-app-actions"><button type="button" class="btn-revoke-expert" data-user-id="${app.user_id}">Remove expert status…</button></div>`
            : '';
        return `
            <article class="row approved-history-row">
                <p class="row-title">${displayName} ${badge}</p>
                <p class="row-meta">${course} · ${handle}${when ? ` · Latest application ${when}` : ''}${dupNote}</p>
                ${removeBtn}
            </article>`;
    }).join('');
}

/** Latest approved/accepted application per user_id (for credentials on active experts). */
function mergeLatestApprovedApplications(users, appRows) {
    const latestByUser = {};
    (appRows || []).forEach((a) => {
        const st = String(a.status || '').toLowerCase().trim();
        if (st !== 'approved' && st !== 'accepted') return;
        const uid = a.user_id;
        if (!uid) return;
        const prev = latestByUser[uid];
        const t = new Date(a.submitted_at || 0).getTime();
        if (!prev || t > new Date(prev.submitted_at || 0).getTime()) latestByUser[uid] = a;
    });
    return (users || []).map((u) => ({
        ...u,
        expertApplication: latestByUser[u.id] || null
    }));
}

async function loadApprovedExperts() {
    try {
        const data=await analyticsRows('users','id,full_name,username,course,expert_title,is_expert',q=>q.eq('is_expert',true));
        data.sort((a,b)=>String(a.full_name||'').localeCompare(String(b.full_name||'')));

        const userRows = data || [];
        const userIds = userRows.map((u) => u.id).filter(Boolean);
        let appRows = [];
        if (userIds.length) {
            const { data: apps, error: appErr } = await supabase
                .from('expert_applications')
                .select('*')
                .in('user_id', userIds)
                .order('submitted_at', { ascending: false });
            if (!appErr) appRows = apps || [];
        }

        const merged = mergeLatestApprovedApplications(userRows, appRows);

        approvedExpertsById.clear();
        merged.forEach((u) => approvedExpertsById.set(u.id, u));

        return { rows: merged, count: merged.length, errorMessage: '' };
    } catch (err) {
        return { rows: [], count: 0, errorMessage: err?.message || String(err) };
    }
}

function renderApprovedExpertsList(result) {
    const container = document.getElementById('approvedExpertsList');
    if (!container) return;

    const msg = result?.errorMessage;
    if (msg) {
        container.innerHTML = `<p class="empty">Could not load experts: ${escapeHtml(msg)}</p>`;
        return;
    }

    const rows=adminToolPage('approvedExpertsList',result?.rows||[],queueAllOptions,()=> 'all',r=>adminSearchText(adminPersonText(r),r.expert_title,r.expertApplication?.credentials),()=>renderApprovedExpertsList(result));
    if (!rows.length) {
        container.innerHTML =
            '<p class="empty">No matching active wellness experts.</p>';
        return;
    }

    container.innerHTML = rows.map((u) => {
        const displayName = escapeHtml(u.full_name || u.username || 'User');
        const handle = escapeHtml(adminUsername(u));
        const course = escapeHtml(u.course || '—');
        const title = u.expert_title ? escapeHtml(String(u.expert_title)) : '';
        const hasAppRec = !!u.expertApplication;
        const appHint = hasAppRec
            ? 'Click to view motivation & credentials from their application.'
            : 'Click for details (no application file on record).';
        return `
            <article class="row approved-expert-row approved-expert-row--compact" data-user-id="${u.id}">
                <button type="button" class="approved-expert-expand">
                    <p class="row-title">${displayName} <span class="row-sub">${handle}</span></p>
                    <p class="row-meta">${course}</p>
                    ${title ? `<p class="row-text"><strong>Expert title:</strong> ${title}</p>` : ''}
                    <p class="approved-expert-tap-hint">${appHint}</p>
                </button>
                <div class="row-actions expert-app-actions">
                    <button type="button" class="btn-revoke-expert" data-user-id="${u.id}">Remove expert status…</button>
                </div>
            </article>`;
    }).join('');
}

// ─── Active experts: detail & revoke expert status ───────────────────────────

function closeActiveExpertDetailModal() {
    document.getElementById('activeExpertDetailModal')?.classList.add('hidden');
}

async function openActiveExpertDetailModal(userId) {
    const u = approvedExpertsById.get(userId);
    if (!u) {
        showAppAlert('Experts', 'Could not load this expert. Refresh the dashboard.', 'info');
        return;
    }

    const displayName = u.full_name || u.username || 'User';
    const heading = document.getElementById('activeExpertDetailHeading');
    if (heading) heading.textContent = displayName;

    const meta = document.getElementById('activeExpertDetailMeta');
    if (meta) {
        meta.textContent = `${displayName} · ${adminUsername(u)} · ${u.course || '—'}`;
    }

    const titleLine = document.getElementById('activeExpertDetailTitleLine');
    if (titleLine) {
        if (u.expert_title) {
            titleLine.textContent = `Expert title: ${u.expert_title}`;
            titleLine.classList.remove('hidden');
        } else {
            titleLine.textContent = '';
            titleLine.classList.add('hidden');
        }
    }

    const hasAppEl = document.getElementById('activeExpertDetailHasApp');
    const noAppEl = document.getElementById('activeExpertDetailNoApp');
    const whyEl = document.getElementById('activeExpertDetailWhy');
    const credEl = document.getElementById('activeExpertDetailCredentials');
    const app = u.expertApplication;

    if (app && whyEl && credEl) {
        hasAppEl?.classList.remove('hidden');
        noAppEl?.classList.add('hidden');
        whyEl.textContent = expertWhyText(app) || '—';
        renderExpertCredentialLinks(credEl, app.credentials);
    } else {
        hasAppEl?.classList.add('hidden');
        noAppEl?.classList.remove('hidden');
        if (whyEl) whyEl.textContent = '';
        if (credEl) credEl.textContent = '';
    }

    // Revocation history (audit log from SQL/023 — hidden if table/RPC not installed)
    const revWrap = document.getElementById('activeExpertDetailRevocations');
    const revList = document.getElementById('activeExpertRevocationsList');
    if (revWrap && revList) {
        revWrap.classList.add('hidden');
        revList.innerHTML = '';
        try {
            const { data: revs, error: revErr } = await supabase
                .from('expert_revocations')
                .select('reason, created_at, revoked_by')
                .eq('user_id', userId)
                .order('created_at', { ascending: false })
                .limit(10);
            if (!revErr && Array.isArray(revs) && revs.length) {
                const revokerIds = [...new Set(revs.map((r) => r.revoked_by).filter(Boolean))];
                const nameMap = {};
                if (revokerIds.length) {
                    const { data: revokers } = await supabase
                        .from('users')
                        .select('id, full_name, username')
                        .in('id', revokerIds);
                    (revokers || []).forEach((ru) => {
                        nameMap[ru.id] = ru.full_name || ru.username || 'Admin';
                    });
                }
                revList.innerHTML = revs.map((r) => {
                    const who = r.revoked_by ? (nameMap[r.revoked_by] || 'Admin') : 'Admin';
                    const when = r.created_at ? new Date(r.created_at).toLocaleString() : '';
                    return `<div class="expert-revocation-entry"><strong>${escapeHtml(who)}</strong> — ${escapeHtml(r.reason || 'No reason recorded')} <small>(${escapeHtml(when)})</small></div>`;
                }).join('');
                revWrap.classList.remove('hidden');
            }
        } catch (_) {
            /* audit table may not exist yet — section stays hidden */
        }
    }

    document.getElementById('activeExpertDetailModal')?.classList.remove('hidden');
}

function setupActiveExpertDetailModal() {
    document.getElementById('closeActiveExpertDetailModal')?.addEventListener('click', closeActiveExpertDetailModal);
    document.getElementById('activeExpertDetailModal')?.addEventListener('click', (e) => {
        if (e.target.id === 'activeExpertDetailModal') closeActiveExpertDetailModal();
    });
    document.getElementById('approvedExpertsList')?.addEventListener('click', (e) => {
        if (e.target.closest('.btn-revoke-expert')) return;
        if (!e.target.closest('.approved-expert-expand')) return;
        const uid = e.target.closest('[data-user-id]')?.getAttribute('data-user-id');
        if (uid) openActiveExpertDetailModal(uid);
    });
}

async function openRevokeExpertModal(userId) {
    if (!userId || !supabase) return;

    let u = approvedExpertsById.get(userId);
    if (!u) {
        const { data, error } = await supabase
            .from('users')
            .select('id, full_name, username, course, expert_title')
            .eq('id', userId)
            .maybeSingle();
        if (error || !data) {
            showAppAlert('Experts', 'Could not load this user. They may have been removed.', 'error');
            return;
        }
        u = data;
    }

    revokeExpertPendingUserId = userId;
    const intro = document.getElementById('revokeExpertIntro');
    const ta = document.getElementById('revokeExpertReason');
    if (intro) {
        const titleBit = u.expert_title ? ` — <em>${escapeHtml(u.expert_title)}</em>` : '';
        intro.innerHTML = `You are removing wellness expert status from <strong>${escapeHtml(u.full_name || u.username || 'this user')}</strong>${titleBit}. `
            + 'They will lose expert privileges immediately, endorsements and badges they granted are removed, and the decision is recorded in the revocation log.';
    }
    if (ta) ta.value = '';
    document.getElementById('revokeExpertModal')?.classList.remove('hidden');
}

function closeRevokeExpertModal() {
    revokeExpertPendingUserId = null;
    document.getElementById('revokeExpertModal')?.classList.add('hidden');
}

function setupRevokeExpertModalEvents() {
    document.getElementById('closeRevokeExpertModal')?.addEventListener('click', closeRevokeExpertModal);
    document.getElementById('cancelRevokeExpertBtn')?.addEventListener('click', closeRevokeExpertModal);
    document.getElementById('revokeExpertModal')?.addEventListener('click', (e) => {
        if (e.target.id === 'revokeExpertModal') closeRevokeExpertModal();
    });

    document.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-revoke-expert');
        if (!btn) return;
        const uid = btn.getAttribute('data-user-id');
        if (uid) void openRevokeExpertModal(uid);
    });

    document.getElementById('confirmRevokeExpertBtn')?.addEventListener('click', async () => {
        const uid = revokeExpertPendingUserId;
        if (!uid || !supabase) return;

        const reasonRaw = document.getElementById('revokeExpertReason')?.value?.trim() || '';
        if (reasonRaw.length < 10) {
            showAppAlert('Reason required', 'Please enter a clear reason (at least 10 characters). This will be sent to the user.', 'error');
            return;
        }

        let proceed = true;
        if (typeof CustomAlert !== 'undefined' && typeof CustomAlert.confirm === 'function') {
            proceed = await CustomAlert.confirm(
                'Remove expert status',
                'They will lose expert privileges immediately and receive your reason by notification.',
                { confirmText: 'Remove', cancelText: 'Cancel', danger: true }
            );
        } else if (typeof confirm === 'function') {
            proceed = confirm('Remove this user\'s wellness expert status?');
        }
        if (!proceed) return;

        try {
            // Preferred path: SECURITY DEFINER RPC (needs SQL/013_admin_expert_rpc.sql).
            // It verifies admin server-side and bypasses users-table RLS entirely.
            let { error: rpcErr } = await supabase.rpc('gcfs_admin_revoke_expert', { p_user_id: uid, p_reason: reasonRaw });
            const rpcMissing = rpcErr && /function|routine|does not exist|schema cache/i.test(String(rpcErr.message || ''));

            if (rpcErr && !rpcMissing) {
                showAppAlert(
                    'Could not remove expert status',
                    rpcErr.message || 'The admin RPC rejected the request.',
                    'error'
                );
                return;
            }

            if (rpcMissing) {
                // Fallback: direct table update (needs SQL/011 policies)
                let { error: upErr } = await supabase
                    .from('users')
                    .update({ is_expert: false, expert_title: '' })
                    .eq('id', uid)
                    .eq('is_expert', true);

                if (upErr && /expert_title|column/i.test(String(upErr.message || ''))) {
                    ({ error: upErr } = await supabase
                        .from('users')
                        .update({ is_expert: false })
                        .eq('id', uid)
                        .eq('is_expert', true));
                }

                if (upErr) {
                    showAppAlert(
                        'Expert status blocked (database)',
                        'Could not update users.is_expert — Row Level Security is blocking the update.\n\n'
                            + 'Run SQL/013_admin_expert_rpc.sql in the Supabase SQL Editor (it contains the admin RPC), then try again.\n\n'
                            + `Details: ${upErr.message || upErr}`,
                        'error'
                    );
                    return;
                }
            }

            const notifBody =
                `Your wellness expert status has been removed.\n\nReason:\n${reasonRaw}\n\nIf you have questions, contact the GC FitShare team through Info & Support.`;

            const { error: nErr } = await supabase.from('notifications').insert({
                user_id: uid,
                actor_id: currentUser.id,
                type: 'expert_status_revoked',
                title: 'Wellness expert status removed',
                message: notifBody,
                is_read: false
            });
            if (nErr) console.warn('Revoke notification:', nErr.message || nErr);

            closeRevokeExpertModal();
            recordActivityAction('Expert status removed',uid);
            showAppAlert('Updated', 'Expert status removed and the user has been notified.', 'success');
            await loadAdminDashboard();
        } catch (err) {
            showAppAlert('Could not remove expert status', err?.message || String(err), 'error');
        }
    });
}

// ─── Flagged content list, retention purge, render ───────────────────────────

/** Deletes user reports (non-AI flags) older than USER_REPORT_RETENTION_MS. Returns rows removed or -1 if skipped. */
async function purgeExpiredUserReports() {
    if (!supabase) return 0;
    try {
        const { data: rpcN, error: rpcErr } = await supabase.rpc('purge_user_reports_older_than', { days: 30 });
        if (!rpcErr && typeof rpcN === 'number') return rpcN;
    } catch (_) {
        /* RPC may not be installed yet — fall back below */
    }

    const cutoffIso = new Date(Date.now() - USER_REPORT_RETENTION_MS).toISOString();
    try {
        const { data: rows, error: selErr } = await supabase
            .from('flagged_content')
            .select('id, flagged_by')
            .lt('created_at', cutoffIso);
        if (selErr) {
            console.warn('Purge user reports (select):', selErr.message || selErr);
            return 0;
        }
        const ids = (rows || [])
            .filter((r) => !String(r.flagged_by || '').toLowerCase().includes('ai'))
            .map((r) => r.id);
        let removed = 0;
        const chunk = 80;
        for (let i = 0; i < ids.length; i += chunk) {
            const slice = ids.slice(i, i + chunk);
            const { error: delErr } = await supabase.from('flagged_content').delete().in('id', slice);
            if (delErr) {
                console.warn('Purge user reports (delete):', delErr.message || delErr);
                break;
            }
            removed += slice.length;
        }
        return removed;
    } catch (e) {
        console.warn('Purge user reports:', e?.message || e);
        return 0;
    }
}

async function purgeExpiredReportedAccounts() {
    const cutoffIso = new Date(Date.now() - USER_REPORT_RETENTION_MS).toISOString();
    try {
        const { data: rows, error: selErr } = await supabase
            .from('reported_accounts')
            .select('id')
            .lt('created_at', cutoffIso);
        if (selErr) {
            if (/relation|does not exist|schema cache/i.test(String(selErr.message || ''))) return 0;
            console.warn('Purge reported_accounts (select):', selErr.message || selErr);
            return 0;
        }
        const ids = (rows || []).map((r) => r.id);
        let removed = 0;
        const chunk = 80;
        for (let i = 0; i < ids.length; i += chunk) {
            const slice = ids.slice(i, i + chunk);
            const { error: delErr } = await supabase.from('reported_accounts').delete().in('id', slice);
            if (delErr) {
                console.warn('Purge reported_accounts (delete):', delErr.message || delErr);
                break;
            }
            removed += slice.length;
        }
        return removed;
    } catch (e) {
        console.warn('Purge reported_accounts:', e?.message || e);
        return 0;
    }
}

async function loadReportedAccounts() {
    try {
        const rows = await analyticsRows('reported_accounts', `
                id, 
                reported_user_id, 
                reporter_id, 
                reason, 
                details, 
                status, 
                created_at,
                reported_user:users!reported_accounts_reported_user_id_fkey(full_name, username),
                reporter:users!reported_accounts_reporter_id_fkey(full_name, username)
            `);
        rows.sort((a,b)=>b.created_at.localeCompare(a.created_at) || String(a.id).localeCompare(String(b.id)));
        return { rows, errorMessage:'' };
    } catch (err) {
        return { rows: [], errorMessage: err?.message || String(err) };
    }
}

async function loadPendingPosts() {
    try {
        const rows=await analyticsRows('posts','id,user_id,title,body,category,created_at,image_url,hashtags,status,ai_moderation_reason,ai_moderation_flags',q=>q.in('status',['pending','published','rejected']));
        const people=await adminPeopleFor(rows.map(r=>r.user_id));
        rows.forEach(r=>r.user=people.get(r.user_id));
        rows.sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
        return {rows,errorMessage:''};
    } catch(err) {return {rows:[],errorMessage:err.message||String(err)};}
}

function renderPendingPostsList(allPosts,errorMessage='') {
    const container = document.getElementById('pendingPostsList');
    if (!container) return;

    const posts=adminToolPage('pendingPostsList',allPosts,[['pending','Pending'],['approved','Approved / published'],['rejected','Rejected'],['all','All']],postQueueStatus,postQueueSearch,()=>renderPendingPostsList(allPosts,errorMessage));
    if (!posts.length) {
        container.innerHTML = `<p class="empty">${escapeHtml(errorMessage?'Could not load posts: '+errorMessage:'No matching posts.')}</p>`;
        return;
    }

    container.innerHTML = posts.map(post => {
        const user = post.user || {};
        const authorName = user.full_name || user.username || 'Unknown User';
        const authorHandle = adminUsername(user);
        const authorCourse = user.course || '';
        const category = post.category || 'general';
        const imageHtml = post.image_url ? `<img src="${escapeHtml(post.image_url).replace(/"/g,'&quot;')}" alt="Post image" class="post-image-preview">` : '';
        const excerpt = post.body || ''; // Full content available for moderation and search.
        const aiFlags = Array.isArray(post.ai_moderation_flags)
            ? post.ai_moderation_flags.filter((flag) => typeof flag === 'string' && flag.trim())
            : [];
        const aiReason = typeof post.ai_moderation_reason === 'string' ? post.ai_moderation_reason.trim() : '';
        const aiReviewHtml = aiReason || aiFlags.length
            ? `<div class="pending-post-ai-note"><strong>AI review</strong>${aiReason ? `<span>${escapeHtml(aiReason)}</span>` : ''}${aiFlags.length ? `<small>Flags: ${escapeHtml(aiFlags.join(', '))}</small>` : ''}</div>`
            : '';

        return `
            <article class="pending-post-card" data-post-id="${post.id}">
                <div class="post-header">
                    <div class="post-author">
                        <strong>${escapeHtml(authorName)}</strong>
                        <span class="post-author-email">${escapeHtml(authorHandle)}</span>
                        ${authorCourse ? `<span class="post-author-course">• ${escapeHtml(authorCourse)}</span>` : ''}
                    </div>
                    <div class="post-meta">
                        <span class="post-date">${formatDate(post.created_at)}</span>
                        <span class="post-category-badge">${escapeHtml(category)}</span>
                    </div>
                </div>
                ${post.title ? `<h3 class="post-title">${escapeHtml(post.title)}</h3>` : ''}
                ${imageHtml}
                ${excerpt ? `<p class="post-excerpt">${escapeHtml(excerpt)}</p>` : ''}
                ${post.hashtags ? `<div class="post-hashtags">${escapeHtml(post.hashtags)}</div>` : ''}
                ${aiReviewHtml}
                <p class="row-meta"><strong>Status:</strong> ${escapeHtml(postQueueStatus(post) === 'approved' ? 'Published' : postQueueStatus(post))}</p>
                ${postQueueStatus(post) === 'pending' ? `<div class="post-actions">
                    <button type="button" class="btn-approve" data-post-id="${post.id}">Approve</button>
                    <button type="button" class="btn-reject" data-post-id="${post.id}">Reject</button>
                </div>` : ''}
            </article>
        `;
    }).join('');

    // Add event listeners for approve/reject buttons
    container.querySelectorAll('.btn-approve').forEach(btn => {
        btn.addEventListener('click', () => approvePost(btn.dataset.postId));
    });
    container.querySelectorAll('.btn-reject').forEach(btn => {
        btn.addEventListener('click', () => rejectPost(btn.dataset.postId));
    });
}

async function approvePost(postId) {
    try {
        const { data, error } = await supabase
            .from('posts')
            .update({
                status: 'published',
                ai_moderation_reason: null,
                ai_moderation_flags: [],
                updated_at: new Date().toISOString()
            })
            .eq('id', postId)
            .eq('status', 'pending')
            .select('id,user_id,title')
            .maybeSingle();

        if (error) throw error;
        if (!data) { await loadAdminDashboard(); return; }

        await notifyApprovedRepostOwner(postId);

        recordActivityAction('Post approved',data.user_id,data.title);
        showAppAlert('Post Approved', 'The post has been approved and is now visible to users.', 'success');
        await loadAdminDashboard();
    } catch (err) {
        console.error('Error approving post:', err);
        showAppAlert('Error', 'Failed to approve post. Please try again.', 'error');
    }
}

async function notifyApprovedRepostOwner(postId) {
    try {
        const { data: repost } = await supabase
            .from('posts')
            .select('user_id, repost_of')
            .eq('id', postId)
            .maybeSingle();
        if (!repost?.repost_of || !repost.user_id) return;

        let rootPost = repost;
        const seen = new Set();
        for (let depth = 0; rootPost?.repost_of && depth < 10; depth += 1) {
            if (seen.has(rootPost.repost_of)) return;
            seen.add(rootPost.repost_of);
            const { data, error } = await supabase
                .from('posts')
                .select('id, user_id, repost_of')
                .eq('id', rootPost.repost_of)
                .maybeSingle();
            if (error) throw error;
            if (!data) return;
            rootPost = data;
        }
        if (!rootPost?.id || !rootPost.user_id || rootPost.user_id === repost.user_id) return;

        const { data: actor } = await supabase
            .from('users')
            .select('username, full_name')
            .eq('id', repost.user_id)
            .maybeSingle();
        const actorLabel = String(actor?.username || actor?.full_name || 'A user').replace(/^@+/, '');
        const { error } = await supabase.from('notifications').insert({
            user_id: rootPost.user_id,
            actor_id: repost.user_id,
            type: 'post_repost',
            title: 'Your post was reposted',
            message: `@${actorLabel} reposted your post.`,
            is_read: false,
            post_id: rootPost.id
        });
        if (error && error.code !== '23505') throw error;
    } catch (error) {
        console.warn('Approved repost notification skipped:', error?.message || error);
    }
}

async function rejectPost(postId) {
    const reason = await confirmPostRejection();
    if (reason === null) return;

    try {
        // Grab the author first so we can notify them
        const { data: post } = await supabase
            .from('posts')
            .select('user_id, title')
            .eq('id', postId)
            .maybeSingle();

        const { data: changed,error } = await supabase
            .from('posts')
            .update({
                status: 'rejected',
                updated_at: new Date().toISOString()
            })
            .eq('id', postId).eq('status','pending').select('id').maybeSingle();

        if (error) throw error;
        if (!changed) {await loadAdminDashboard();return;}

        let notificationError=null;
        if (post?.user_id) {
            const titlePreview = post.title ? ` "${String(post.title).substring(0, 60)}"` : '';
            const result=await supabase.from('notifications').insert({
                user_id: post.user_id,
                actor_id: currentUser?.id || null,
                type: 'post_rejected',
                title: 'Your post was not approved',
                message: `Your post${titlePreview} was reviewed and not approved.${reason ? ` Reason: ${reason}` : ' You may edit and resubmit it.'}`,
                is_read: false,
                post_id: postId
            });
            notificationError=result.error;
        }

        recordActivityAction('Post rejected',post?.user_id,post?.title);
        showAppAlert('Post Rejected', notificationError?'The post was rejected, but the notification could not be sent.':'The post has been rejected and the student has been notified.', notificationError?'info':'success');
        await loadAdminDashboard();
    } catch (err) {
        console.error('Error rejecting post:', err);
        showAppAlert('Error', 'Failed to reject post. Please try again.', 'error');
    }
}

let reportedAccountsPage = 0;

function renderReportedAccountsSection(result) {
    const list = document.getElementById('reportedAccountsList');
    const allRows=result?.rows||[];
    const rows=adminToolPage('reportedAccountsList',allRows,queueReportOptions,adminStatus,r=>adminSearchText(adminPersonText(r.reported_user),adminPersonText(r.reporter),r.reason,r.details),()=>renderReportedAccountsSection(result));
    const page={rows};
    list.replaceChildren();
    if (!rows.length) {
        list.textContent=result?.errorMessage ? 'Could not load account reports. '+result.errorMessage : 'No matching account reports.';
        return;
    }
    list.innerHTML = page.rows
        .map(
            (r) => `
            <article class="row">
                <p class="row-title">Reported User: <strong>${escapeHtml(r.reported_user?.full_name || r.reported_user?.username || r.reported_user_id)}</strong></p>
                <p class="row-meta">
                    ${escapeHtml(formatDate(r.created_at))} 
                    · <strong>Reported By:</strong> ${escapeHtml(r.reporter?.full_name || r.reporter?.username || r.reporter_id)} 
                    · ${formatFlagStatusBadge(r.status)}
                </p>
                <p class="row-text"><strong>Reason:</strong> ${escapeHtml(r.reason || '—')}</p>
                ${r.details ? `<p class="row-text"><strong>Details:</strong> ${escapeHtml(r.details)}</p>` : ''}
                <div class="review-buttons report-row-actions">
                    <button type="button" class="btn-secondary account-review-open">Review reported account</button>
                    <button type="button" class="btn-danger dismiss-report">Dismiss</button>
                </div>
            </article>`
        )
        .join('');
    list.querySelectorAll('.account-review-open').forEach((button,index)=>{
        button.onclick=()=>openAccountReview(page.rows[index]);
    });
    list.querySelectorAll('.dismiss-report').forEach((button, index) => {
        button.onclick = () => dismissAccountReport(page.rows[index], button);
    });
}

async function dismissAccountReport(report, button) {
    if (button.disabled || report.id == null) return;
    button.disabled = true;
    try {
        const name = report.reported_user?.full_name || report.reported_user?.username || report.reported_user_id;
        const message = 'Permanently delete this report about ' + name + '?';
        const confirmed = typeof CustomAlert !== 'undefined'
            ? await CustomAlert.confirm('Dismiss report?', message, {confirmText:'Dismiss', danger:true})
            : window.confirm(message);
        if (!confirmed) return;
        const {data, error} = await supabase.from('reported_accounts')
            .delete().eq('id', report.id).select('id').maybeSingle();
        if (error || data?.id !== report.id) {
            throw new Error(error?.message || 'The report may already be gone, or deletion was denied.');
        }
        recordActivityAction('Dismissed account report',report.reported_user_id,name);
        renderReportedAccountsSection(await loadReportedAccounts());
    } catch (error) {
        showAppAlert('Could not dismiss report', error.message, 'error');
    } finally {
        button.disabled = false;
    }
}

function confirmPostRejection() {
    const dialog=document.getElementById('moderationConfirm');
    const form=dialog.querySelector('form'), reason=document.getElementById('moderationReason');
    const reasonLabel=document.getElementById('moderationReasonLabel'), submit=document.getElementById('submitModeration');
    if(dialog.open) return Promise.resolve(null);
    form.reset();dialog.returnValue='';reason.setCustomValidity('');reason.oninput=null;form.onsubmit=null;
    document.getElementById('moderationTitle').textContent='Reject post?';
    document.getElementById('moderationDescription').textContent='The post will stay unpublished. You may include a reason in the notification to the author.';
    reasonLabel.textContent='Reason for rejection (optional)';reasonLabel.hidden=reason.hidden=false;reason.required=false;
    submit.textContent='Reject post';submit.className='btn-danger';
    document.getElementById('cancelModeration').onclick=()=>dialog.close('cancel');
    return new Promise(resolve=>{dialog.addEventListener('close',()=>resolve(dialog.returnValue==='confirm'?reason.value.trim():null),{once:true});dialog.showModal();reason.focus();});
}

function confirmAccountAction(action, name, days) {
    const dialog = document.getElementById('moderationConfirm');
    const form = dialog.querySelector('form');
    const reason = document.getElementById('moderationReason');
    const reasonLabel = document.getElementById('moderationReasonLabel');
    const submit = document.getElementById('submitModeration');
    const title = {suspend:'Suspend from posting', ban:'Ban account', lift:'Lift restriction'}[action];
    const needsReason = action !== 'lift';
    form.reset();
    dialog.returnValue = '';
    document.getElementById('moderationTitle').textContent = title;
    document.getElementById('moderationDescription').textContent = action === 'suspend'
        ? name + ' will be unable to post for ' + days + (days === 1 ? ' day.' : ' days.')
        : action === 'ban' ? name + ' will be unable to post indefinitely.' : 'Restore posting access for ' + name + '?';
    reasonLabel.textContent = action === 'ban' ? 'Reason for ban' : 'Reason for suspension';
    reasonLabel.hidden = reason.hidden = !needsReason;
    reason.required = needsReason;
    reason.setCustomValidity('');
    reason.oninput = () => reason.setCustomValidity('');
    submit.textContent = title;
    submit.className = action === 'ban' ? 'btn-danger' : 'btn-warn';
    form.onsubmit = event => {
        if (needsReason && !reason.value.trim()) {
            event.preventDefault();
            reason.setCustomValidity('Enter a reason before confirming.');
            reason.reportValidity();
        }
    };
    document.getElementById('cancelModeration').onclick = () => dialog.close('cancel');
    return new Promise(resolve => {
        dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm' ? reason.value.trim() : null), {once:true});
        dialog.showModal();
        (needsReason ? reason : document.getElementById('cancelModeration')).focus();
    });
}

async function openAccountReview(report) {
    const id=report.reported_user_id;
    const name=report.reported_user?.full_name || report.reported_user?.username || id || 'Unavailable';
    const dialog=document.getElementById('accountReview');
    const actions=document.getElementById('accountReviewActions');
    const state=document.getElementById('accountReviewState');
    const daysSelect=document.getElementById('accountReviewDays');
    const isCurrent=()=>dialog.open && dialog.dataset.review===String(report.id);
    dialog.dataset.review=String(report.id);
    document.getElementById('accountReviewName').textContent=name;
    document.getElementById('accountReviewReason').textContent=[report.reason,report.details].filter(Boolean).join(' · ');
    actions.disabled=true;
    actions.onclick=null;
    daysSelect.value='7';
    state.textContent='Loading posting status…';
    if(!dialog.open) dialog.showModal();
    if(!id || id===currentUser.id) {
        state.textContent=id?'You cannot moderate your own account.':'Reported account unavailable.';
        return;
    }
    try {
        const fields='id,is_suspended,suspended_until';
        const {data,error}=await supabase.from('users').select(fields).eq('id',id).maybeSingle();
        if(!isCurrent())return;
        if(error || !data) throw new Error(error?.message || 'Reported account unavailable.');
        state.textContent=formatUserSuspensionLine(data);
        actions.disabled=false;
        actions.onclick=async event=>{
            const action=event.target.closest('[data-posting-action]')?.dataset.postingAction;
            if(!action || actions.disabled || !isCurrent())return;
            const days=Number(daysSelect.value);
            const label={suspend:'Suspend posting for '+days+' days',ban:'Ban from posting indefinitely',lift:'Lift posting restriction'}[action];
            if (!label) return;
            const reason = await confirmAccountAction(action, name, days);
            if (reason === null || !isCurrent()) return;
            actions.disabled=true;
            try {
                const until=action==='suspend'?new Date(Date.now()+days*86400000).toISOString():null;
                const {data:updated,error:failure}=await supabase.from('users')
                    .update({is_suspended:action!=='lift',suspended_until:until}).eq('id',id).select(fields).maybeSingle();
                if(failure || !updated)throw new Error(failure?.message || 'Account update could not be confirmed.');
                recordActivityAction(label,id,name);
                if(isCurrent())state.textContent=formatUserSuspensionLine(updated);
            } catch(err) {if(isCurrent())state.textContent='Update failed. '+err.message;}
            finally {if(isCurrent())actions.disabled=false;}
        };
    } catch(err) {if(isCurrent())state.textContent='Could not load account. '+err.message;}
}

async function loadFlaggedContent() {
    try {
        const data=await analyticsRows('flagged_content','id,post_id,comment_id,reported_user_id,content_type,flagged_by,reason,status,created_at');
        data.sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
        return { rows: data || [], errorMessage: '' };
    } catch (err) {
        return { rows: [], errorMessage: err?.message || 'Unknown error' };
    }
}

function formatFlagStatusBadge(statusRaw) {
    const raw = String(statusRaw || 'pending').toLowerCase().trim().replace(/\s+/g, '_');
    const labels = {
        pending: 'Pending',
        in_review: 'In review',
        resolved: 'Resolved',
        dismissed: 'Dismissed'
    };
    const cssKeys = new Set(['pending', 'in_review', 'resolved', 'dismissed']);
    const cssKey = cssKeys.has(raw) ? raw : 'other';
    const label = labels[raw] || String(statusRaw || 'pending').replace(/_/g, ' ') || 'Pending';
    return `<strong class="flag-status flag-status--${cssKey}">${escapeHtml(label)}</strong>`;
}

async function renderFlaggedSection(rows,targetId) {
    const container=document.getElementById(targetId);
    try {
        const posts=new Map(),comments=new Map();
        for(const [table,ids,fields,map] of [
            ['posts',[...new Set(rows.map(r=>r.post_id).filter(Boolean))],'id,title,body,user_id',posts],
            ['comments',[...new Set(rows.map(r=>r.comment_id).filter(Boolean))],'id,body,user_id',comments]]) {
            for(let i=0;i<ids.length;i+=80) {
                const {data,error}=await supabase.from(table).select(fields).in('id',ids.slice(i,i+80));
                if(error) throw error;for(const record of data||[])map.set(record.id,record);
            }
        }
        const people=await adminPeopleFor(rows.flatMap(r=>[r.reported_user_id,posts.get(r.post_id)?.user_id,comments.get(r.comment_id)?.user_id]).filter(Boolean));
        rows.forEach(r=>{
            const post=posts.get(r.post_id),comment=comments.get(r.comment_id);
            r.searchTitle=post?.title||'Untitled Post';r.searchBody=r.content_type==='comment'?(comment?.body||'Comment unavailable'):(post?.body||'No body text');
            r.targetPerson=people.get(r.reported_user_id||comment?.user_id||post?.user_id);flaggedRowsById.set(r.id,r);
        });
        renderFlaggedQueue(rows,targetId);
    } catch(err){container.innerHTML=`<p class="empty">Could not load reported content: ${escapeHtml(err.message)}</p>`;}
}
function renderFlaggedQueue(rows,targetId) {
    const page=adminToolPage(targetId,rows,queueReportOptions,adminStatus,r=>adminSearchText(r.searchTitle,r.searchBody,r.reason,adminPersonText(r.targetPerson)),()=>renderFlaggedQueue(rows,targetId));
    document.getElementById(targetId).innerHTML=page.length?page.map(row=>{
        const isComment=row.content_type==='comment';
        return `<article class="row"><p class="row-title">${escapeHtml(isComment?'Comment on '+row.searchTitle:row.searchTitle)}</p><p class="row-meta">${formatFlagStatusBadge(row.status)} · Flagged: ${escapeHtml(formatDate(row.created_at))} · ${escapeHtml(row.targetPerson?.full_name||adminUsername(row.targetPerson))}</p><p class="row-text"><strong>Reason:</strong> ${escapeHtml(row.reason||'No reason provided')}</p><p class="row-text"><strong>${isComment?'Comment':'Snippet'}:</strong> ${escapeHtml(row.searchBody.slice(0,180))}</p><div class="row-actions"><button type="button" class="btn-review-flag" data-flag-id="${escapeHtml(row.id)}">${isComment?'Review comment &amp; moderate':'Review full post &amp; moderate'}</button></div></article>`;
    }).join(''):'<p class="empty">No matching reported content.</p>';
}

// ─── Counselling booking analytics tool ─────────────────────────────────────
// Date range of the last generated report — also used by Excel/PDF export
// (see collectToolReport('counselling-analytics') in 6_Admin_Reports.js).
let gcfsCounsellingAnalyticsRange = null;

function counsellingAnalyticsDefaultRange() {
    const end = new Date();
    const start = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const iso = d => d.toLocaleDateString('en-CA');
    return { start: iso(start), end: iso(end) };
}

// Group each booking once per view. Rank by currently scheduled appointments.
function aggregateCounsellingBookings(bookings) {
    const byDepartment = new Map(), byCourse = new Map();
    const studentIds = new Set();
    function add(map, key, booking, department, course) {
        if (!map.has(key)) map.set(key, { department, course, total: 0, students: new Set(), scheduled: 0, pending: 0, completed: 0, cancelled: 0, rejected: 0, other: 0 });
        const g = map.get(key);
        g.total++;
        if (booking.user_id) g.students.add(booking.user_id);
        const st = String(booking.status || 'unknown').toLowerCase();
        if (['scheduled','pending','completed','cancelled','rejected'].includes(st)) g[st]++;
        else if (st === 'confirmed' || st === 'booked') g.scheduled++;
        else g.other++;
    }
    for (const b of bookings) {
        if (b.user_id) studentIds.add(b.user_id);
        const raw = String(b.user?.course || '').trim();
        let department = gcDepartmentForCourse(raw);
        if (department === 'Department not set' && typeof studentDepartment === 'function') {
            const legacy = studentDepartment(b.user);
            if (legacy !== 'Unspecified') department = legacy;
        }
        const course = caCourseName(raw, department);
        add(byDepartment, department, b, department, 'All courses');
        add(byCourse, JSON.stringify([department, course]), b, department, course);
    }
    const rank = map => [...map.values()].sort((a,b) => b.scheduled - a.scheduled || b.total - a.total || a.department.localeCompare(b.department) || a.course.localeCompare(b.course));
    const departments = rank(byDepartment), courses = rank(byCourse);
    return { total: bookings.length, uniqueStudents: studentIds.size, courseCount: courses.length, departments, courses };
}

async function collectCounsellingAnalytics(start, end) {
    const bookings = await analyticsRows('counselling_bookings',
        'id,user_id,session_date,status,user:users!counselling_bookings_user_id_fkey(course)',
        q => q.gte('session_date', start).lte('session_date', end));
    return aggregateCounsellingBookings(bookings);
}

function counsellingAnalyticsRows(data) {
    return [...data.departments.map(g => ['Department', g]), ...data.courses.map(g => ['Course', g])]
        .map(([level,g]) => [level, g.department, g.course, g.total, g.students.size, g.scheduled, g.pending, g.completed, g.cancelled, g.rejected, g.other]);
}

const COUNSELLING_ANALYTICS_HEADERS = ['Level','Department','Course','Total bookings','Students','Scheduled / booked','Pending','Completed','Cancelled','Rejected','Other'];

// Shared department palette for the on-screen grid and Excel exports.
const CA_DEPARTMENT_COLORS = {CCS:'FFE2BF', CHTM:'FAD5E8', CAHS:'FFD5D5', CEAS:'D6E7FF', CBA:'FFF1B8'};
const CA_COLUMNS = [
    ['department','Department'], ['course','Course / Program'], ['scheduled','Scheduled / booked'],
    ['pending','Pending'], ['completed','Completed'], ['cancelled','Cancelled'],
    ['rejected','Rejected'], ['other','Other'], ['total','Total bookings'], ['students','Unique students']
];
function caValue(g,key) { return key === 'students' ? g.students.size : g[key]; }
function caSorted(groups,key,dir) {
    return [...groups].sort((a,b) => {
        const x=caValue(a,key), y=caValue(b,key);
        return dir*(typeof x==='number' ? x-y : String(x).localeCompare(String(y))) ||
            a.department.localeCompare(b.department) || a.course.localeCompare(b.course);
    });
}
// Use the same course catalogue as profile editing, including courses with no bookings.
function caCatalogue(department) {
    return typeof GC_PROGRAMS !== 'undefined'
        ? (GC_PROGRAMS.find(p => p.college === department)?.courses || []) : [];
}
function caCourseName(raw, department) {
    const prefix = raw.match(/^([A-Z]{2,6})\s*[-–—]\s*(.+)$/i);
    const name = (prefix && prefix[1].toUpperCase() === department ? prefix[2] : raw).trim();
    const normalize = value => value.toUpperCase().replace(/\s*[-–—]\s*/g, ' - ');
    return caCatalogue(department).find(c => normalize(c) === normalize(name)) || name || 'Course not set';
}
function caEmptyGroup(department, course) {
    return {department,course,total:0,students:new Set(),scheduled:0,pending:0,completed:0,cancelled:0,rejected:0,other:0};
}
function caAvailableCourses(data, department) {
    return [...new Set([...caCatalogue(department), ...data.courses.filter(g=>g.department===department).map(g=>g.course)])]
        .sort((a,b)=>a.localeCompare(b));
}
function caDepartmentGroups(data) {
    const groups = [...data.departments];
    for (const department of Object.keys(CA_DEPARTMENT_COLORS)) {
        if (!groups.some(g=>g.department===department)) groups.push(caEmptyGroup(department,'All courses'));
    }
    return groups;
}
function renderCounsellingAnalytics(data, start, end) {
    const summaryEl = document.getElementById('caSummary');
    const resultsEl = document.getElementById('caResults');
    if (!summaryEl || !resultsEl) return;
    const fmt = d => new Date(d + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    summaryEl.innerHTML = `<div class="ca-sheet-caption"><strong>${fmt(start)} – ${fmt(end)}</strong><span>${data.total} bookings · ${data.uniqueStudents} unique students</span></div>`;
    const state = { department:null, course:null, metric:null, sorts:{department:{key:'scheduled',dir:-1},course:{key:'scheduled',dir:-1}} };
    const departments=caDepartmentGroups(data);
    function draw() {
        const table = (groups, level) => {
            const isCourse=level==='course', sort=state.sorts[level];
            const columns=CA_COLUMNS.filter(([key])=>isCourse || key!=='course');
            const sorted=caSorted(groups,sort.key,sort.dir);
            return `<div class="ca-table-wrap" tabindex="0" aria-label="Scrollable ${level} table"><table class="ca-table ca-sheet"><thead><tr>${columns.map(([key,label])=>`<th scope="col" aria-sort="${sort.key===key?(sort.dir===1?'ascending':'descending'):'none'}"><button type="button" data-ca-sort="${key}" data-ca-level="${level}">${label}<span aria-hidden="true">${sort.key===key?(sort.dir===1?'▲':'▼'):'↕'}</span></button></th>`).join('')}</tr></thead><tbody>${sorted.map(g=>{
                const color=Object.hasOwn(CA_DEPARTMENT_COLORS,g.department)?g.department:'unknown';
                return `<tr class="ca-dept-${color}"${!isCourse && state.department===g.department?' data-selected="true"':''}>${columns.map(([key,label])=>{
                    const value=caValue(g,key);
                    const clickable=!isCourse;
                    const selected=clickable && state.department===g.department && (state.metric===key || (key==='department' && !state.metric));
                    return `<td class="${typeof value==='number'?'ca-sheet-number':''}">${clickable?`<button type="button" class="ca-cell" data-ca-department="${escapeHtml(g.department)}" data-ca-metric="${key}" aria-pressed="${selected}" title="View ${escapeHtml(g.department)} course breakdown: ${label}">${escapeHtml(String(value))}</button>`:escapeHtml(String(value))}</td>`;
                }).join('')}</tr>`;
            }).join('') || `<tr><td colspan="${columns.length}">No matching course records.</td></tr>`}</tbody></table></div>`;
        };
        const metric=state.metric;
        const available=state.department?caAvailableCourses(data,state.department):[];
        let courses=data.courses.filter(g=>(!state.department || g.department===state.department) && (!state.course || g.course===state.course) && (!metric || caValue(g,metric)>0));
        if (state.department && state.course && !courses.length && !metric) courses=[caEmptyGroup(state.department,state.course)];
        const label=CA_COLUMNS.find(([key])=>key===metric)?.[1];
        const option=(value,text,selected)=>`<option value="${escapeHtml(value)}"${selected?' selected':''}>${escapeHtml(text)}</option>`;
        const departmentOptions=[...new Set(departments.map(g=>g.department))].sort((a,b)=>a.localeCompare(b));
        resultsEl.innerHTML=`<h3>Department scheduling</h3><p class="row-meta">Click a column heading to sort. Click a department or count to see its course breakdown. Scheduled excludes cancelled bookings.</p>${table(departments,'department')}
            <div class="ca-detail-header"><h3>Course breakdown${state.department?' — '+escapeHtml(state.department):''}${state.course?' / '+escapeHtml(state.course):''}${label?' / '+label:''}</h3>${state.department?'<button type="button" class="btn-secondary" data-ca-clear>Show all departments</button>':''}</div>
            <div class="ca-course-filters" aria-label="Course breakdown filters">
                <label for="caDepartmentFilter">Department<select id="caDepartmentFilter">${option('','All departments',!state.department)}${departmentOptions.map(d=>option(d,d,state.department===d)).join('')}</select></label>
                <label for="caCourseFilter">Course / Program<select id="caCourseFilter"${!state.department?' disabled':''}>${option('',state.department?'All courses':'Select a department first',!state.course)}${available.map(c=>option(c,c,state.course===c)).join('')}</select></label>
            </div><p class="row-meta" role="status">${state.course?`${courses[0]?.total||0} booking(s) for ${escapeHtml(state.course)} in the selected date range.`:state.department?'Showing '+courses.length+' matching course group(s).':'Showing all course groups.'} The department table above remains an overview.</p>${table(courses,'course')}`;
    }
    resultsEl.onchange = event => {
        const field=event.target;
        if(field.id==='caDepartmentFilter') {
            state.department=field.value||null; state.course=null; state.metric=null;
        } else if(field.id==='caCourseFilter') {
            state.course=field.value||null; state.metric=null;
        } else return;
        const id=field.id;
        draw();
        document.getElementById(id)?.focus();
    };
    resultsEl.onclick = event => {
        const button=event.target.closest('button');
        if (!button || !resultsEl.contains(button)) return;
        const {caSort,caLevel,caDepartment,caMetric}=button.dataset;
        if (caSort) {
            const sort=state.sorts[caLevel];
            sort.dir=sort.key===caSort?-sort.dir:(['department','course'].includes(caSort)?1:-1);
            sort.key=caSort;
        } else if (caDepartment) {
            state.department=caDepartment;
            state.course=null;
            state.metric=caMetric==='department'?null:caMetric;
            if(state.metric) state.sorts.course={key:state.metric,dir:-1};
        } else if (button.hasAttribute('data-ca-clear')) {state.department=null;state.course=null;state.metric=null;}
        else return;
        const key=button.dataset.caSort, level=button.dataset.caLevel;
        draw();
        if(key) resultsEl.querySelector(`[data-ca-sort="${key}"][data-ca-level="${level}"]`)?.focus();
        else if(caDepartment) [...resultsEl.querySelectorAll('[data-ca-department]')].find(b=>b.dataset.caDepartment===caDepartment && b.dataset.caMetric===caMetric)?.focus();
        else resultsEl.querySelector('[data-ca-sort]')?.focus();
    };
    draw();
}

async function generateCounsellingAnalytics() {
    const startEl = document.getElementById('caStartDate');
    const endEl = document.getElementById('caEndDate');
    const resultsEl = document.getElementById('caResults');
    const summaryEl = document.getElementById('caSummary');
    if (!startEl || !endEl || !resultsEl) return;

    const def = counsellingAnalyticsDefaultRange();
    const start = startEl.value || def.start;
    const end = endEl.value || def.end;
    if (start > end) {
        showAppAlert('Invalid range', 'The start date must be before the end date.', 'warning');
        return;
    }

    gcfsCounsellingAnalyticsRange = { start, end };
    if (resultsEl) resultsEl.innerHTML = '<p class="row-meta">Compiling report…</p>';
    if (summaryEl) summaryEl.innerHTML = '';

    try {
        const data = await collectCounsellingAnalytics(start, end);
        renderCounsellingAnalytics(data, start, end);
    } catch (error) {
        console.error('Counselling analytics failed:', error);
        if (resultsEl) resultsEl.innerHTML = '<p class="row-meta">Failed to compile the report. Please try again.</p>';
    }
}

function setupCounsellingAnalyticsModal() {
    const startEl = document.getElementById('caStartDate');
    const endEl = document.getElementById('caEndDate');
    const def = counsellingAnalyticsDefaultRange();
    if (startEl && !startEl.value) startEl.value = def.start;
    if (endEl && !endEl.value) endEl.value = def.end;

    document.getElementById('caGenerateBtn')?.addEventListener('click', generateCounsellingAnalytics);
}
