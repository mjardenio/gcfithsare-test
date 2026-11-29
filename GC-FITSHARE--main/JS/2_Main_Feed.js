/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 2_Main_Feed.js — HOME FEED (posts, comments, votes, search, notifications)
 * ═══════════════════════════════════════════════════════════════════════════ 
 *
 * PURPOSE  
 *   Main social feed: load posts, filters, create post, AI moderation hook,
 *   comments tree, bookmarks, reports, wellness prompts, recommendations.
 *
 * DEPENDS ON 
 *   0_Utilities.js, 0_Footer.js, 0_Alerts.js; optional 0_AI_* for moderation.
 *
 * SECTIONS (search for these `// ───` headers in this file)
 *   Globals | Init | Load Posts | Display & Filter | Trending | Create Post Card
 *   Bookmarks | Voting | Comments | Report | Share | Delete | Menu | Create Post
 *   Hashtags | Image handling | Utility | Event Listeners | Wellness | Recommendations
 *
 * ═══════════════════════════════════════════════════════════════════════════
 */

// ─── Globals ─────────────────────────────────────────────────────────────────
let supabase;
let currentUser  = null;
let currentFilter = 'hot';
let currentCategory = 'all';
let allPosts     = [];
let hashtags     = [];
let selectedImageFile = null;
let currentPostIdToReport = null;
let notificationsFeatureAvailable = true;
/** Supabase Realtime channel for live unread badge updates */
let notificationBadgeChannel = null;
let userSearchResults = [];
let userSearchRequestToken = 0;
let postSearchResults = [];
let searchSuggestionQuery = '';
let hashtagSearchResults = [];
let hashtagSearchRequestToken = 0;
let hashtagResultsRequestToken = 0;
let activeHashtagTag = null;
let hashtagResultPosts = [];
let repostSubmissionInFlight = false;
let repostSubmissionRequestId = null;
let repostSubmissionFingerprint = null;
let postSubmissionRequestId = null;
let postSubmissionFingerprint = null;
let currentUserIsExpert = false;
// This page has its own notification toast system — tell 0_Footer.js's
// global notifier to stay out so toasts don't double up.
window.gcfsHasOwnNotifier = true;

let currentUserIsAdmin = false;
let expertWeeklyRemaining = 0;
/** sessionStorage: open feed post/comments from notification clicks */
const GCFS_NOTIF_NAV_KEY = 'gcfs_notif_nav';

function getWellnessSkipKey() {
    return currentUser?.id
        ? `gcfitshare_wellness_shown_${currentUser.id}`
        : 'gcfitshare_wellness_shown_guest';
}

function createPostSubmissionRequestId() {
    const bytes = new Uint8Array(16);
    if (globalThis.crypto?.getRandomValues) {
        globalThis.crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function getPostSubmissionRequestId(kind, fingerprint) {
    const storageKey = `gcfs_${kind}_submission_${currentUser?.id || 'user'}`;
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    try {
        const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
        if (saved?.fingerprint === fingerprint && uuidPattern.test(saved.requestId || '')) return saved.requestId;
    } catch (_) { /* use a fresh request id if session storage is unavailable */ }

    const requestId = createPostSubmissionRequestId();
    try { sessionStorage.setItem(storageKey, JSON.stringify({ fingerprint, requestId })); } catch (_) { /* idempotency lasts for this page session */ }
    return requestId;
}

function clearPostSubmissionRequestId(kind) {
    const storageKey = `gcfs_${kind}_submission_${currentUser?.id || 'user'}`;
    try { sessionStorage.removeItem(storageKey); } catch (_) { /* storage is optional */ }
}

async function hydrateExpertEndorseState() {
    currentUserIsExpert = false;
    currentUserIsAdmin = false;
    expertWeeklyRemaining = 0;
    if (!currentUser?.id || !supabase) return;
    const { data, error } = await supabase
        .from('users')
        .select('is_expert, is_admin')
        .eq('id', currentUser.id)
        .maybeSingle();
    if (error) {
        console.warn('Expert state:', error.message || error);
        return;
    }
    currentUserIsExpert = !!data?.is_expert;
    currentUserIsAdmin = !!data?.is_admin;
    if (!currentUserIsAdmin && currentUser.id) {
        const { data: adm } = await supabase
            .from('admins')
            .select('id')
            .eq('user_id', currentUser.id)
            .maybeSingle();
        currentUserIsAdmin = !!adm?.id;
    }
    if (!currentUserIsExpert || typeof countExpertEndorsementsThisWeek !== 'function') return;
    const used = await countExpertEndorsementsThisWeek(supabase, currentUser.id);
    const lim = typeof getExpertWeeklyEndorsementLimit === 'function' ? getExpertWeeklyEndorsementLimit() : 3;
    expertWeeklyRemaining = Math.max(0, lim - used);
}

function navigateToUserProfile(userId) {
    if (!userId) return;
    if (userId === currentUser?.id) {
        window.location.href = '/HTML/3_Profile.html';
        return;
    }
    window.location.href = `/HTML/3_Profile.html?user=${encodeURIComponent(userId)}`;
}

// ─── Init ─────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
    supabase    = getSupabaseClient();
    currentUser = await checkUserAuthentication();
    if (currentUser) {
        if (await redirectIncompleteProfileSetup(currentUser)) return;
        if (typeof hydrateAdminNavVisibility === 'function') {
            void hydrateAdminNavVisibility();
        }
        await hydrateExpertEndorseState();
        await loadPosts();
        await tryConsumeNotificationDeepLink();
        setupEventListeners();
        wireExpertPendingBannerDismiss();
        await maybeShowExpertApplicationPendingBanner();
        await checkAndShowWellnessProfile();
        await markSavedBookmarks();
        await loadNotificationBadge();
        startNotificationRealtimeSubscription();
        // Baseline first (no toast for pre-existing notifs), then poll as a
        // fallback for when Supabase Realtime isn't enabled on the table.
        void checkForNewNotifications();
        if (notifPollTimer) clearInterval(notifPollTimer);
        notifPollTimer = setInterval(() => {
            if (!document.hidden) void checkForNewNotifications();
        }, 20_000);
        // Catch up immediately when the user returns to the tab
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) void checkForNewNotifications();
        });
        window.addEventListener('focus', () => void checkForNewNotifications());
        void loadNewsForYou();
        void loadFeedAnnouncements();
    }
});

function wireExpertPendingBannerDismiss() {
    const btn = document.getElementById('expertPendingBannerDismiss');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => {
        document.getElementById('expertApplicationPendingBanner')?.classList.add('hidden');
        if (currentUser?.id) {
            sessionStorage.setItem(`gcfitshare_expert_pending_banner_dismissed_${currentUser.id}`, '1');
        }
    });
}

async function maybeShowExpertApplicationPendingBanner() {
    const el = document.getElementById('expertApplicationPendingBanner');
    if (!el || !currentUser?.id) return;
    if (sessionStorage.getItem(`gcfitshare_expert_pending_banner_dismissed_${currentUser.id}`) === '1') {
        return;
    }
    try {
        const { data, error } = await supabase
            .from('expert_applications')
            .select('status')
            .eq('user_id', currentUser.id)
            .order('submitted_at', { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error || !data) return;
        const st = String(data.status || 'pending').toLowerCase().trim();
        if (st !== 'pending' && st !== 'under_review' && st !== 'reviewing') return;
        el.classList.remove('hidden');
    } catch (err) {
        console.warn('Expert pending banner:', err?.message || err);
    }
}

async function loadNotificationBadge() {
    const notificationBtn = document.querySelector('.notification-btn');
    if (!notificationBtn) return;

    const existing = notificationBtn.querySelector('.notification-badge');
    if (existing) existing.remove();

    try {
        const { count, error } = await supabase
            .from('notifications')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', currentUser.id)
            .eq('is_read', false);
        if (error) throw error;

        const unread = count || 0;
        if (!unread) return;

        const badge = document.createElement('span');
        badge.className = 'notification-badge';
        badge.textContent = unread > 99 ? '99+' : String(unread);
        badge.style.cssText = `
            position:absolute;
            top:-6px;
            right:-6px;
            min-width:18px;
            height:18px;
            padding:0 4px;
            border-radius:999px;
            background:#e74c3c;
            color:white;
            font-size:10px;
            font-weight:700;
            display:flex;
            align-items:center;
            justify-content:center;
        `;
        notificationBtn.style.position = 'relative';
        notificationBtn.appendChild(badge);
        notificationsFeatureAvailable = true;
    } catch (err) {
        notificationsFeatureAvailable = false;
        console.warn('Notifications unavailable:', err?.message || err);
    }
}

function stopNotificationRealtimeSubscription() {
    if (!supabase || !notificationBadgeChannel) return;
    try {
        supabase.removeChannel(notificationBadgeChannel);
    } catch (e) {
        console.warn('Notification realtime teardown:', e?.message || e);
    }
    notificationBadgeChannel = null;
}

/**
 * Subscribes to INSERT/UPDATE/DELETE on this user's notifications so the bell badge
 * updates without a full page reload. Requires Realtime enabled for `notifications` in Supabase.
 */
function startNotificationRealtimeSubscription() {
    stopNotificationRealtimeSubscription();
    if (!supabase || !currentUser?.id) return;

    const uid = currentUser.id;
    const channel = supabase
        .channel(`notifications-badge-${uid}`)
        .on(
            'postgres_changes',
            {
                event: '*',
                schema: 'public',
                table: 'notifications',
                filter: `user_id=eq.${uid}`
            },
            () => {
                void loadNotificationBadge();
                void checkForNewNotifications();
            }
        )
        .subscribe((status) => {
            if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
                console.warn('Notification realtime subscription:', status);
            }
        });

    notificationBadgeChannel = channel;
}

function ensureNotificationsModal() {
    let modal = document.getElementById('notificationsModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'notificationsModal';
    modal.className = 'modal hidden';
    modal.innerHTML = `
        <div class="modal-content" style="max-width:560px;">
            <div class="modal-header">
                <h2>Notifications</h2>
                <button class="modal-close" id="closeNotificationsModal">&times;</button>
            </div>
            <div class="modal-body">
                <div style="display:flex;justify-content:flex-end;gap:8px;margin-bottom:12px;">
                    <button id="clearNotificationsLogBtn" class="btn-secondary" style="padding:8px 12px;font-size:12px;">Clear log</button>
                    <button id="markAllNotificationsReadBtn" class="btn-secondary" style="padding:8px 12px;font-size:12px;">Mark all as read</button>
                </div>
                <div id="notificationsList">
                    <p style="text-align:center;color:#636e72;">Loading notifications...</p>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(modal);

    document.getElementById('closeNotificationsModal')?.addEventListener('click', () => {
        modal.classList.add('hidden');
    });
    modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.add('hidden');
    });
    document.getElementById('markAllNotificationsReadBtn')?.addEventListener('click', markAllNotificationsRead);
    document.getElementById('clearNotificationsLogBtn')?.addEventListener('click', clearAllNotifications);

    return modal;
}

async function openNotificationsModal() {
    const modal = ensureNotificationsModal();
    const list = document.getElementById('notificationsList');
    if (!list) return;

    modal.classList.remove('hidden');

    if (!notificationsFeatureAvailable) {
        list.innerHTML = `<p style="text-align:center;color:#636e72;">Notifications are not configured yet.</p>`;
        return;
    }

    list.innerHTML = `<p style="text-align:center;color:#636e72;">Loading notifications...</p>`;

    try {
        const selectRich = `
                id,
                title,
                message,
                type,
                is_read,
                created_at,
                post_id,
                comment_id,
                actor:actor_id (
                    id,
                    full_name,
                    username
                )
            `;
        let { data, error } = await supabase
            .from('notifications')
            .select(selectRich)
            .eq('user_id', currentUser.id)
            .order('created_at', { ascending: false })
            .limit(30);
        if (error && /post_id|comment_id|column|schema|Could not find/i.test(String(error.message || ''))) {
            ({ data, error } = await supabase
                .from('notifications')
                .select(`
                    id,
                    title,
                    message,
                    type,
                    is_read,
                    created_at,
                    actor:actor_id ( id, full_name, username )
                `)
                .eq('user_id', currentUser.id)
                .order('created_at', { ascending: false })
                .limit(30));
        }
        if (error) throw error;

        if (!data || !data.length) {
            list.innerHTML = `<p style="text-align:center;color:#636e72;">No notifications yet.</p>`;
            return;
        }

        list.innerHTML = data.map((n) => {
            const actorName = typeof pickDisplayName === 'function'
                ? pickDisplayName(n.actor || {})
                : (n.actor?.full_name || n.actor?.username || 'Someone');
            const time = formatDate(n.created_at);
            const notificationIcons = {
                post_like: '<path d="M7 10v12"/><path d="M15 5.9 14 10h5.6a2 2 0 0 1 1.9 2.6l-2.1 7A2 2 0 0 1 17.5 21H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h2.2l4-7a2 2 0 0 1 3.8.9Z"/>',
                post_repost: '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
                post_downvote: '<path d="M7 14V2"/><path d="M15 18.1 14 14h5.6a2 2 0 0 0 1.9-2.6l-2.1-7A2 2 0 0 0 17.5 3H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2.2l4 7a2 2 0 0 0 3.8-.9Z"/>',
                comment: '<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z"/>',
                comment_reply: '<path d="m9 17-5-5 5-5"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/>',
                follow: '<path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="10" cy="7" r="4"/><path d="M20 8v6m3-3h-6"/>',
                admin_flagged_post: '<path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z"/><path d="M12 8v4m0 4h.01"/>',
                community_article: '<path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2Zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2"/><path d="M18 14h-8"/><path d="M15 18h-5"/><path d="M10 6h8v4h-8V6Z"/>',
                bookmark: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>',
                admin_new_post: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'
            };
            const iconPath = notificationIcons[n.type] || '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M10 21h4"/>';
            const actionBtn = n.type === 'follow' && n.actor?.id
                ? `<button type="button" class="btn-primary notif-view-profile" data-user-id="${n.actor.id}" style="padding:6px 10px;font-size:12px;">View Profile</button>`
                : '';
            const hasPost = !!n.post_id;
            let jumpBtn = '';
            if (hasPost && (n.type === 'comment_reply' || n.type === 'comment')) {
                jumpBtn = `<button type="button" class="btn-secondary notif-open-thread" data-post-id="${n.post_id}" data-comment-id="${n.comment_id || ''}" style="padding:6px 10px;font-size:12px;">Open comments</button>`;
            } else if (hasPost && (n.type === 'post_like' || n.type === 'bookmark' || n.type === 'post_repost')) {
                jumpBtn = `<button type="button" class="btn-secondary notif-open-thread" data-post-id="${n.post_id}" data-comment-id="" data-open-post-only="1" ${n.type === 'post_repost' ? 'data-open-post="1"' : ''} style="padding:6px 10px;font-size:12px;">View post</button>`;
            }
            const communityBtn = n.type === 'community_article'
                ? `<button type="button" class="btn-secondary notif-open-community" style="padding:6px 10px;font-size:12px;">View in Community</button>`
                : '';
            // Deep-link: clicking takes the user straight to the related page
            const notifLinks = {
                counselling_booking_request:      ['Open booking request', '/guidance-counselling'],
                counselling_booking_approved:     ['View session', '/guidance-counselling'],
                counselling_booking_rejected:     ['View request', '/guidance-counselling'],
                counselling_booking_cancelled:    ['View booking', '/guidance-counselling'],
                admin_flagged_post:               ['Open Admin Dashboard', '/admin'],
                admin_reported_account:           ['Open Admin Dashboard', '/admin'],
                expert_application:               ['Review application', '/admin'],
                expert_application_result:        ['View application', '/expert-application'],
                expert_status_revoked:            ['View profile', '/profile'],
                expert_post_badge:                hasPost ? ['View post', null] : null
            };
            const linkDef = notifLinks[n.type];
            let linkBtn = '';
            if (linkDef) {
                if (linkDef[1]) {
                    linkBtn = `<button type="button" class="btn-primary notif-nav-link" data-href="${linkDef[1]}" style="padding:6px 10px;font-size:12px;">${linkDef[0]}</button>`;
                } else if (hasPost) {
                    linkBtn = `<button type="button" class="btn-primary notif-open-thread" data-post-id="${n.post_id}" data-comment-id="" data-open-post-only="1" style="padding:6px 10px;font-size:12px;">${linkDef[0]}</button>`;
                }
            }
            const isUnread = !n.is_read;
            return `
                <div class="notif-card ${isUnread ? 'notif-unread' : 'notif-read'}">
                    <div class="notif-card-header">
                        <div class="notif-card-icon" aria-label="${escapeHtml(n.type || 'update')}" role="img"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${iconPath}</svg></div>
                        <div class="notif-card-content">
                            <p class="notif-title">${escapeHtml(n.title || 'Notification')}</p>
                            <p class="notif-message">${escapeHtml(n.message || `${actorName} sent an update.`)}</p>
                        </div>
                        <small class="notif-time">${time}</small>
                    </div>
                    <div class="notif-card-actions">
                        ${linkBtn}${jumpBtn}${actionBtn}${communityBtn}
                    </div>
                </div>`;
        }).join('');

        list.querySelectorAll('.notif-view-profile').forEach((btn) => {
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const userId = btn.getAttribute('data-user-id');
                if (!userId) return;
                if (userId === currentUser.id) {
                    window.location.href = '/HTML/3_Profile.html';
                } else {
                    window.location.href = `/HTML/3_Profile.html?user=${encodeURIComponent(userId)}`;
                }
            });
        });

        list.querySelectorAll('.notif-open-thread').forEach((btn) => {
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const postId = btn.getAttribute('data-post-id');
                if (!postId) return;
                const commentId = btn.getAttribute('data-comment-id') || '';
                const postOnly = btn.getAttribute('data-open-post-only') === '1';
                const openPost = btn.getAttribute('data-open-post') === '1';
                document.getElementById('notificationsModal')?.classList.add('hidden');
                const payload = {
                    postId,
                    commentId: commentId || null,
                    openComments: !postOnly,
                    openPost
                };
                const onFeed = /2_Main_Feed\.html/i.test(window.location.pathname || '');
                if (onFeed && allPosts.some((p) => p.id === postId)) {
                    void runNotificationDeepLink(payload);
                } else {
                    queueNotificationDeepLinkAndGoFeed(payload);
                }
            });
        });

        list.querySelectorAll('.notif-open-community').forEach((btn) => {
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                document.getElementById('notificationsModal')?.classList.add('hidden');
                window.location.href = '/community';
            });
        });

        list.querySelectorAll('.notif-nav-link').forEach((btn) => {
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const href = btn.getAttribute('data-href');
                if (!href) return;
                document.getElementById('notificationsModal')?.classList.add('hidden');
                window.location.href = href;
            });
        });

        list.querySelectorAll('.notif-card').forEach((card) => {
            const btn = card.querySelector('.notif-open-thread');
            if (!btn) return;
            card.addEventListener('click', () => btn.click());
        });

        await markAllNotificationsRead(false);
    } catch (err) {
        console.error('Notifications load error:', err);
        list.innerHTML = `<p style="text-align:center;color:#e74c3c;">Failed to load notifications.</p>`;
    }
}

async function markAllNotificationsRead(showToast = true) {
    if (!notificationsFeatureAvailable) return;
    try {
        const { error } = await supabase
            .from('notifications')
            .update({ is_read: true })
            .eq('user_id', currentUser.id)
            .eq('is_read', false);
        if (error) throw error;
        await loadNotificationBadge();
        if (showToast) CustomAlert.show('Notifications', 'All notifications marked as read.', 'success');
    } catch (err) {
        console.error('Mark notifications read error:', err);
        if (showToast) CustomAlert.show('Error', 'Failed to update notifications.');
    }
}

// ─── Real-time notification toasts ───────────────────────────────────────────
let lastSeenNotificationId = null;
let notifPollTimer = null;
let notifAudioCtx = null;

async function fetchLatestNotification() {
    const { data, error } = await supabase
        .from('notifications')
        .select('id, title, message, type, created_at')
        .eq('user_id', currentUser.id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
    if (error) throw error;
    return data || null;
}

/**
 * Polls for the newest notification. First call only sets the baseline so old
 * notifications don't spam toasts; later calls toast+sound on genuinely new ones.
 */
async function checkForNewNotifications() {
    if (!supabase || !currentUser?.id || !notificationsFeatureAvailable) return;
    try {
        const latest = await fetchLatestNotification();
        if (!latest) {
            lastSeenNotificationId = null;
            return;
        }
        if (lastSeenNotificationId === null) {
            lastSeenNotificationId = latest.id;
            return;
        }
        if (latest.id !== lastSeenNotificationId) {
            lastSeenNotificationId = latest.id;
            showNotificationToast(latest);
            playNotificationSound();
            void loadNotificationBadge();
        }
    } catch (err) {
        console.warn('Notification poll:', err?.message || err);
    }
}

function showNotificationToast(n) {
    let wrap = document.getElementById('notifToastWrap');
    if (!wrap) {
        wrap = document.createElement('div');
        wrap.id = 'notifToastWrap';
        wrap.setAttribute('aria-live', 'polite');
        document.body.appendChild(wrap);
    }
    const el = document.createElement('div');
    el.className = 'notif-toast';
    el.innerHTML = `
        <div class="notif-toast-title">${escapeHtml(n.title || 'Notification')}</div>
        <div class="notif-toast-msg">${escapeHtml(n.message || '')}</div>
        <div class="notif-toast-time">just now</div>`;
    el.addEventListener('click', () => {
        el.remove();
        openNotificationsModal();
    });
    wrap.appendChild(el);
    while (wrap.children.length > 3) wrap.firstChild.remove();
    setTimeout(() => {
        el.classList.add('notif-toast-hide');
        setTimeout(() => el.remove(), 350);
    }, 6000);
}

function playNotificationSound() {
    try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        notifAudioCtx = notifAudioCtx || new Ctx();
        if (notifAudioCtx.state === 'suspended') void notifAudioCtx.resume();
        const t = notifAudioCtx.currentTime;
        [880, 660].forEach((freq, i) => {
            const osc = notifAudioCtx.createOscillator();
            const gain = notifAudioCtx.createGain();
            osc.type = 'sine';
            osc.frequency.value = freq;
            const start = t + i * 0.12;
            gain.gain.setValueAtTime(0.0001, start);
            gain.gain.exponentialRampToValueAtTime(0.15, start + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.35);
            osc.connect(gain).connect(notifAudioCtx.destination);
            osc.start(start);
            osc.stop(start + 0.4);
        });
    } catch (err) {
        console.warn('Notification sound:', err?.message || err);
    }
}

/** Delete every notification for the current user ("Clear log"). */
async function clearAllNotifications() {
    if (!notificationsFeatureAvailable) return;
    let proceed = true;
    if (typeof CustomAlert !== 'undefined' && typeof CustomAlert.confirm === 'function') {
        proceed = await CustomAlert.confirm(
            'Clear notification log',
            'Permanently delete all your notifications? This cannot be undone.',
            { confirmText: 'Clear', cancelText: 'Cancel', danger: true }
        );
    } else {
        proceed = confirm('Delete all notifications?');
    }
    if (!proceed) return;
    try {
        const { error } = await supabase
            .from('notifications')
            .delete()
            .eq('user_id', currentUser.id);
        if (error) throw error;
        lastSeenNotificationId = null;
        await loadNotificationBadge();
        openNotificationsModal();
        CustomAlert.show('Notifications', 'Notification log cleared.', 'success');
    } catch (err) {
        console.error('Clear notifications error:', err);
        CustomAlert.show('Error', 'Failed to clear notifications.');
    }
}

const POST_FEED_COLUMN_LIST_FULL = [
    'id',
    'user_id',
    'title',
    'body',
    'category',
    'hashtags',
    'image_url',
    'created_at',
    'expert_endorsed_at',
    'expert_endorsed_by',
    'is_expert_approved',
    'repost_of',
    'repost_caption',
    'visibility'
];

const POST_FEED_COLUMN_LIST_NO_APPROVED_FLAG = [
    'id',
    'user_id',
    'title',
    'body',
    'category',
    'hashtags',
    'image_url',
    'created_at',
    'expert_endorsed_at',
    'expert_endorsed_by'
];

/**
 * If posts rows have no endorsement timestamps but expert_badge_user has a gift row (e.g. UPDATE was blocked by RLS),
 * fill expert_endorsed_at / is_expert_approved in-memory so the strip still renders after SQL 019 SELECT policy exists.
 */
async function enrichPostsExpertBadgeFromExpertTable(sb, posts) {
    try {
        if (!sb || !posts?.length) return;
        const ids = [];
        for (const p of posts) {
            if (p?.id && !p.expert_endorsed_at && !p.is_expert_approved) ids.push(p.id);
        }
        if (!ids.length) return;
        const { data, error } = await sb.from('expert_badge_user').select('post_id, gifted_at').in('post_id', ids);
        if (error || !data?.length) return;
        const firstGift = new Map();
        for (const row of data) {
            if (!row?.post_id || !row?.gifted_at) continue;
            if (!firstGift.has(row.post_id)) firstGift.set(row.post_id, row.gifted_at);
        }
        posts.forEach((p) => {
            const ga = firstGift.get(p.id);
            if (!ga || p.expert_endorsed_at) return;
            p.expert_endorsed_at = ga;
            p.is_expert_approved = true;
        });
    } catch {
        /* optional */
    }
}

async function hydratePostRowsForDisplay(postRows) {
    const posts = postRows || [];
    const adminIdSet =
        typeof fetchAdminUserIdsSet === 'function' ? await fetchAdminUserIdsSet(supabase) : new Set();

    // Reposts display the original row's author while retaining the reposter name.
    const repostOriginalIds = [...new Set(posts.filter(p => p.repost_of).map(p => p.repost_of))];
    const repostAuthorByPostId = new Map();
    if (repostOriginalIds.length) {
        try {
            const { data: origPosts } = await supabase
                .from('posts')
                .select('id, user_id')
                .in('id', repostOriginalIds);
            const origUserIdByPost = new Map((origPosts || []).map(p => [p.id, p.user_id]));
            const origUserIds = [...new Set((origPosts || []).map(p => p.user_id).filter(Boolean))];
            let origUsers = [];
            if (origUserIds.length) {
                const { data: users } = await supabase
                    .from('users')
                    .select('id, full_name, email, avatar_url, username, course, is_expert, is_admin')
                    .in('id', origUserIds);
                origUsers = users || [];
            }
            const origUserById = new Map(origUsers.map(u => [u.id, u]));
            for (const post of posts) {
                if (!post.repost_of) continue;
                const originalUserId = origUserIdByPost.get(post.repost_of);
                const originalUser = originalUserId ? origUserById.get(originalUserId) : null;
                if (originalUser) repostAuthorByPostId.set(post.id, originalUser);
            }
        } catch (_) { /* repost author lookup is best-effort */ }
    }

    return Promise.all(posts.map(async (post) => {
        try {
            const [
                { data: userData },
                { count: upvotes },
                { count: downvotes },
                { count: commentCount }
            ] = await Promise.all([
                supabase.from('users')
                    .select('id, full_name, email, avatar_url, username, course, is_expert, is_admin')
                    .eq('id', post.user_id).single(),
                supabase.from('votes').select('*', { count: 'exact', head: true })
                    .eq('post_id', post.id).eq('vote_type', 'up'),
                supabase.from('votes').select('*', { count: 'exact', head: true })
                    .eq('post_id', post.id).eq('vote_type', 'down'),
                supabase.from('comments').select('*', { count: 'exact', head: true })
                    .eq('post_id', post.id).eq('is_deleted', false)
            ]);

            const baseUser = userData || {
                id: post.user_id, full_name: '', email: '', username: 'gc_student', course: ''
            };
            const mergedAdmin = typeof mergeIsAdminFlag === 'function'
                ? mergeIsAdminFlag(post.user_id, !!baseUser.is_admin, adminIdSet)
                : !!baseUser.is_admin;
            post.user = {
                ...baseUser,
                is_expert: !!baseUser.is_expert || (post.user_id === currentUser?.id && currentUserIsExpert),
                is_admin: mergedAdmin || (post.user_id === currentUser?.id && currentUserIsAdmin)
            };

            const originalUser = repostAuthorByPostId.get(post.id);
            if (originalUser) {
                post.repost_actor_name = post.user?.full_name || post.user?.username || '';
                post.user = {
                    ...originalUser,
                    is_expert: !!originalUser.is_expert || (originalUser.id === currentUser?.id && currentUserIsExpert),
                    is_admin: (typeof mergeIsAdminFlag === 'function'
                        ? mergeIsAdminFlag(originalUser.id, !!originalUser.is_admin, adminIdSet)
                        : !!originalUser.is_admin) || (originalUser.id === currentUser?.id && currentUserIsAdmin)
                };
            }
            post.upvotes_count = upvotes || 0;
            post.downvotes_count = downvotes || 0;
            post.comments_count = commentCount || 0;
        } catch (_) {
            const mergedAdmin = typeof mergeIsAdminFlag === 'function'
                ? mergeIsAdminFlag(post.user_id, false, adminIdSet)
                : false;
            post.user = {
                id: post.user_id, full_name: '', username: 'gc_student', course: '',
                is_expert: post.user_id === currentUser?.id && currentUserIsExpert,
                is_admin: mergedAdmin || (post.user_id === currentUser?.id && currentUserIsAdmin)
            };
            post.upvotes_count = 0;
            post.downvotes_count = 0;
            post.comments_count = 0;
        }
        return post;
    }));
}

// ─── Load Posts ───────────────────────────────────────────────────────────────
async function loadPosts() {
    const container = document.getElementById('postsContainer');
    try {
        let posts = null;
        let error = null;
        ({ data: posts, error } = await supabase
            .from('posts')
            .select(POST_FEED_COLUMN_LIST_FULL.join(', '))
            .eq('status', 'published')
            .order('created_at', { ascending: false })
            .limit(50));

        if (
            error &&
            (/is_expert_approved|column|status/i.test(String(error.message || '')))
        ) {
            // Fallback: remove only the optional expert column. Keep the
            // publication filter so pending content never leaks into feeds.
            ({ data: posts, error } = await supabase
                .from('posts')
                .select(POST_FEED_COLUMN_LIST_NO_APPROVED_FLAG.join(', '))
                .eq('status', 'published')
                .order('created_at', { ascending: false })
                .limit(50));
            console.warn(
                'Post feed used the compatibility query while retaining published-only visibility.'
            );
        }

        if (error) throw error;

        if (
            typeof localStorage !== 'undefined' &&
            localStorage.getItem('gcfitshare_debug') === '1'
        ) {
            console.info(
                '[GC FitShare] Post expert fields (first 3)',
                (posts || []).slice(0, 3).map((p) => ({
                    id: p?.id,
                    expert_endorsed_at: p?.expert_endorsed_at ?? null,
                    is_expert_approved: p?.is_expert_approved ?? null
                }))
            );
        }

        container.innerHTML = '';
        allPosts = posts || [];

        if (typeof mergePostsExpertBadgeFromRpc === 'function') {
            await mergePostsExpertBadgeFromRpc(supabase, allPosts);
        }
        await enrichPostsExpertBadgeFromExpertTable(supabase, allPosts);

        allPosts = await hydratePostRowsForDisplay(allPosts);

        if (!allPosts.length) {
            container.innerHTML = '<p style="text-align:center;color:#636e72;padding:40px;">No posts yet. Be the first to share!</p>';
            return;
        }

        displayPostsByFilter(currentFilter);
        loadTrendingPosts();
    } catch (error) {
        console.error('Error loading posts:', error);
        container.innerHTML = `<p style="color:red;padding:20px;">Error loading posts: ${error.message}</p>`;
    }
}

// ─── Display & Filter ────────────────────────────────────────────────────────
function displayPostsByFilter(filter) {
    clearHashtagResults();
    const container = document.getElementById('postsContainer');
    let filtered = [...allPosts];

    // Apply category filter
    if (currentCategory && currentCategory !== 'all') {
        filtered = filtered.filter(p => p.category === currentCategory);
    }

    switch (filter) {
        case 'recommended': {
            if (!filtered.length) {
                container.innerHTML =
                    '<p style="text-align:center;color:#636e72;padding:40px;">No posts in this category yet.</p>';
                return;
            }
            const lim = Math.min(Math.max(filtered.length, 12), 50);
            getPersonalizedRecommendations(filtered, lim).then((recommendedPosts) => {
                container.innerHTML = '';
                if (!recommendedPosts.length) {
                    container.innerHTML =
                        '<p style="text-align:center;color:#636e72;padding:40px;">No personalized recommendations yet. Add your lifestyle under <strong>Profile → Lifestyle &amp; For You</strong> or complete the setup on first visit.</p>';
                    return;
                }
                recommendedPosts.forEach((post) => container.appendChild(createPostElement(post)));
                markSavedBookmarks();
            });
            return;
        }
        case 'new':
            filtered.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
            break;
        case 'top':
            filtered.sort((a, b) => (b.upvotes_count || 0) - (a.upvotes_count || 0));
            break;
        case 'controversial':
            // most activity (up + down + comments) = controversial
            filtered.sort((a, b) => {
                const sA = (a.upvotes_count||0) + (a.downvotes_count||0) + (a.comments_count||0);
                const sB = (b.upvotes_count||0) + (b.downvotes_count||0) + (b.comments_count||0);
                return sB - sA;
            });
            break;
        case 'hot':
        default:
            filtered.sort((a, b) => {
                const sA = (a.upvotes_count||0) + (a.comments_count||0) * 2;
                const sB = (b.upvotes_count||0) + (b.comments_count||0) * 2;
                const tf = (new Date(b.created_at) - new Date(a.created_at)) / (1000*60*60*24);
                return (sB + tf * 10) - (sA + tf * 10);
            });
    }

    container.innerHTML = '';
    if (!filtered.length) {
        container.innerHTML = '<p style="text-align:center;color:#636e72;padding:40px;">No posts in this category yet.</p>';
        return;
    }
    filtered.forEach(post => container.appendChild(createPostElement(post)));
    markSavedBookmarks();
}

function getPostsMatchingSearch(query) {
    const q = query.toLowerCase().trim();
    if (!q) return [];
    const terms = q.match(/[a-z0-9]+/g)?.filter(term => term.length > 1) || [];
    const categoryKeywords = {
        fitness: ['fitness', 'workout', 'exercise', 'gym', 'training', 'cardio', 'strength', 'muscle', 'running'],
        nutrition: ['nutrition', 'diet', 'meal', 'food', 'protein', 'calorie', 'healthy', 'eating'],
        mental_wellness: ['mental', 'wellness', 'stress', 'anxiety', 'mindfulness', 'sleep', 'wellbeing'],
        productivity: ['productivity', 'focus', 'study', 'habit', 'routine', 'planning', 'time management']
    };
    const relatedCategories = new Set(
        Object.entries(categoryKeywords)
            .filter(([, keywords]) => terms.some(term => keywords.some(keyword => keyword.includes(term) || term.includes(keyword))))
            .map(([category]) => category)
    );
    return allPosts
        .map(post => {
            const categoryLabel = CATEGORY_META[post.category]?.label || post.category || '';
            const fields = {
                title: String(post.title || '').toLowerCase(),
                body: String(post.body || '').toLowerCase(),
                hashtags: String(post.hashtags || '').toLowerCase(),
                category: categoryLabel.toLowerCase(),
                author: `${post.user?.full_name || ''} ${post.user?.username || ''} ${post.user?.course || ''}`.toLowerCase()
            };
            let score = fields.title.includes(q) ? 20 : fields.body.includes(q) ? 12 : 0;
            terms.forEach(term => {
                if (fields.title.includes(term)) score += 8;
                if (fields.hashtags.includes(term)) score += 7;
                if (fields.category.includes(term)) score += 7;
                if (fields.body.includes(term)) score += 3;
                if (fields.author.includes(term)) score += 2;
            });
            if (relatedCategories.has(post.category)) score += 4;
            return { post, score };
        })
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || new Date(b.post.created_at) - new Date(a.post.created_at))
        .map(({ post }) => post);
}

function filterPostsBySearch(query) {
    const container = document.getElementById('postsContainer');
    clearHashtagResults();
    if (!query) { displayPostsByFilter(currentFilter); return; }

    const filtered = getPostsMatchingSearch(query);

    container.innerHTML = '';
    if (!filtered.length) {
        container.innerHTML = `<p style="text-align:center;color:#636e72;padding:40px;">No posts found for "${escapeHtml(query)}"</p>`;
        return;
    }
    filtered.forEach(post => container.appendChild(createPostElement(post)));
}

function normalizeHashtag(value) {
    const text = String(value ?? '').trim().replace(/^#+/, '').replace(/[\s,]+/g, '');
    return text ? `#${text}` : '';
}

function escapePostgresRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function exactHashtagPattern(tag) {
    const normalized = normalizeHashtag(tag);
    if (!normalized) return '';
    return `(^|[[:space:],])${escapePostgresRegex(normalized)}($|[[:space:],])`;
}

function renderClickableHashtags(value) {
    const tags = Array.isArray(value) ? value : String(value || '').split(/[\s,]+/);
    return tags.map(normalizeHashtag).filter(Boolean).map((tag) =>
        `<button type="button" class="hashtag" data-hashtag="${escapeHtml(tag)}" aria-label="View posts tagged ${escapeHtml(tag)}">${escapeHtml(tag)}</button>`
    ).join('');
}

function clearHashtagResults() {
    activeHashtagTag = null;
    hashtagResultsRequestToken += 1;
    hashtagResultPosts = [];
}

function renderHashtagResultsHeading(tag, note = '') {
    const container = document.getElementById('postsContainer');
    if (!container) return;
    container.innerHTML = `
        <section class="hashtag-results-heading" aria-live="polite">
            <div><span class="hashtag-results-eyebrow">Hashtag</span><h2>Posts tagged ${escapeHtml(tag)}</h2>${note ? `<p>${escapeHtml(note)}</p>` : ''}</div>
            <button type="button" class="btn-secondary hashtag-results-back">Back to feed</button>
        </section>`;
    container.querySelector('.hashtag-results-back')?.addEventListener('click', () => {
        clearHashtagResults();
        const input = document.querySelector('.search-input');
        if (input) input.value = '';
        displayPostsByFilter(currentFilter);
    });
}

async function openHashtagResults(rawTag) {
    const tag = normalizeHashtag(rawTag);
    if (!tag || !currentUser?.id) return;
    activeHashtagTag = tag;
    const requestToken = ++hashtagResultsRequestToken;
    const searchInput = document.querySelector('.search-input');
    if (searchInput) searchInput.value = tag;
    hideSearchSuggestions();
    hashtagResultsRequestToken = requestToken;
    renderHashtagResultsHeading(tag, 'Loading posts…');

    try {
        const { data, error } = await supabase
            .from('posts')
            .select(POST_FEED_COLUMN_LIST_FULL.join(', '))
            .eq('status', 'published')
            .filter('hashtags', 'imatch', exactHashtagPattern(tag))
            .order('created_at', { ascending: false })
            .limit(50);
        if (error) throw error;
        if (requestToken !== hashtagResultsRequestToken || activeHashtagTag !== tag) return;

        let posts = data || [];
        if (typeof mergePostsExpertBadgeFromRpc === 'function') await mergePostsExpertBadgeFromRpc(supabase, posts);
        await enrichPostsExpertBadgeFromExpertTable(supabase, posts);
        posts = await hydratePostRowsForDisplay(posts);
        if (requestToken !== hashtagResultsRequestToken || activeHashtagTag !== tag) return;
        hashtagResultPosts = posts;
        renderHashtagResultsHeading(tag, `${posts.length} ${posts.length === 1 ? 'post' : 'posts'} shown`);
        const container = document.getElementById('postsContainer');
        if (!posts.length) {
            container.insertAdjacentHTML('beforeend', '<p class="hashtag-results-empty">No posts found for this hashtag.</p>');
            return;
        }
        posts.forEach((post) => container.appendChild(createPostElement(post)));
        void markSavedBookmarks();
    } catch (error) {
        if (requestToken !== hashtagResultsRequestToken) return;
        console.error('Hashtag results error:', error);
        renderHashtagResultsHeading(tag, 'Could not load posts. Please try again.');
    }
}

function getSearchSuggestionsDropdown() {
    const searchContainer = document.querySelector('.search-container');
    if (!searchContainer) return null;

    let dropdown = searchContainer.querySelector('.search-suggestions-dropdown');
    if (!dropdown) {
        dropdown = document.createElement('div');
        dropdown.className = 'search-suggestions-dropdown hidden';
        dropdown.id = 'search-suggestions';
        dropdown.setAttribute('role', 'listbox');
        dropdown.setAttribute('aria-label', 'Search suggestions');
        searchContainer.appendChild(dropdown);
    }

    const input = searchContainer.querySelector('.search-input');
    if (input) {
        input.setAttribute('aria-controls', dropdown.id);
        input.setAttribute('aria-expanded', String(!dropdown.classList.contains('hidden')));
    }
    return dropdown;
}

function hideSearchSuggestions() {
    const dropdown = getSearchSuggestionsDropdown();
    if (!dropdown) return;
    userSearchRequestToken += 1;
    hashtagSearchRequestToken += 1;
    dropdown.classList.add('hidden');
    dropdown.innerHTML = '';
    const input = document.querySelector('.search-input');
    input?.setAttribute('aria-expanded', 'false');
    input?.removeAttribute('aria-activedescendant');
}

function renderSearchSuggestions(posts, users, queryText, hashtagSuggestions = hashtagSearchResults) {
    const dropdown = getSearchSuggestionsDropdown();
    if (!dropdown) return;

    if (!queryText) {
        hideSearchSuggestions();
        return;
    }

    const postSuggestions = posts.slice(0, 6).map(post => {
        const title = escapeHtml(post.title || 'Untitled post');
        const category = escapeHtml(CATEGORY_META[post.category]?.label || post.category || 'Wellness');
        const author = escapeHtml(post.user?.full_name || post.user?.username || 'GC FitShare member');
        return `
            <button class="search-post-item" type="button" role="option" aria-selected="false" data-post-id="${escapeHtml(String(post.id || ''))}">
                <svg class="search-suggestion-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m16 16 4 4"></path></svg>
                <span class="search-suggestion-meta">
                    <span class="search-suggestion-title">${title}</span>
                    <span class="search-suggestion-sub">${category} · ${author}</span>
                </span>
                <span class="search-suggestion-kind">Post</span>
            </button>
        `;
    }).join('');

    const userSuggestions = users.map(user => {
        const displayName = user.full_name || user.username || 'GC Student';
        const subtitle = `${user.username ? '@' + user.username : 'gc_student'}${user.course ? ' • ' + user.course : ''}`;
        const expertBadge = user.is_expert && typeof getExpertUserBadgeSvg === 'function'
            ? getExpertUserBadgeSvg(user.id, 18)
            : (user.is_expert ? ' <span class="search-user-expert">Expert</span>' : '');
        const adminBadge = user.is_admin && typeof getAdminUserBadgeHtml === 'function'
            ? getAdminUserBadgeHtml(`s-${user.id}`, 18)
            : (user.is_admin ? ' <span class="search-user-admin">Admin</span>' : '');
        return `
            <button class="search-user-item" type="button" role="option" aria-selected="false" data-user-id="${escapeHtml(String(user.id || ''))}">
                <div class="search-user-meta">
                    <div class="search-user-name search-user-name-row">${escapeHtml(displayName)}${expertBadge}${adminBadge}</div>
                    <div class="search-user-sub">${escapeHtml(subtitle)}</div>
                </div>
                <span class="search-suggestion-kind">Person</span>
            </button>
        `;
    }).join('');

    const hashtagItems = hashtagSuggestions.map((item, index) => {
        const tag = normalizeHashtag(item.hashtag);
        if (!tag) return '';
        return `
            <button class="search-hashtag-item" type="button" role="option" aria-selected="false" data-hashtag="${escapeHtml(tag)}" id="search-hashtag-${index}">
                <span class="search-hashtag-name">${escapeHtml(tag)}</span>
                <span class="search-hashtag-count">${Number(item.post_count || 0).toLocaleString()}</span>
            </button>`;
    }).join('');

    const groups = [];
    if (hashtagItems) {
        groups.push(`<div class="search-suggestion-group" role="group" aria-label="Matching hashtags"><div class="search-suggestion-heading">Hashtags</div>${hashtagItems}</div>`);
    }
    if (postSuggestions) {
        groups.push(`<div class="search-suggestion-group" role="group" aria-label="Matching posts"><div class="search-suggestion-heading">Posts</div>${postSuggestions}</div>`);
    }
    if (userSuggestions) {
        groups.push(`<div class="search-suggestion-group" role="group" aria-label="Matching people"><div class="search-suggestion-heading">People</div>${userSuggestions}</div>`);
    }
    if (!groups.length) {
        groups.push('<div class="search-user-empty">No related posts or people found. Press Enter to search posts.</div>');
    }

    dropdown.innerHTML = groups.join('');
    dropdown.classList.remove('hidden');
    document.querySelector('.search-input')?.setAttribute('aria-expanded', 'true');

    dropdown.querySelectorAll('.search-post-item').forEach(button => {
        button.addEventListener('click', () => {
            const postId = button.getAttribute('data-post-id');
            const post = allPosts.find(item => String(item.id) === postId);
            if (!post) return;
            const input = document.querySelector('.search-input');
            if (input) input.value = post.title || '';
            filterPostsBySearch(post.title || queryText);
            hideSearchSuggestions();
        });
    });

    dropdown.querySelectorAll('.search-user-item').forEach((button, index) => {
        button.prepend(createDirectoryAvatar(users[index]));
        button.addEventListener('click', () => {
            const userId = button.getAttribute('data-user-id');
            if (!userId) return;
            hideSearchSuggestions();
            navigateToUserProfile(userId);
        });
    });

    dropdown.querySelectorAll('.search-hashtag-item').forEach((button) => {
        button.addEventListener('click', () => openHashtagResults(button.getAttribute('data-hashtag')));
    });
}

function moveSearchSuggestionSelection(direction) {
    const dropdown = getSearchSuggestionsDropdown();
    const suggestions = [...(dropdown?.querySelectorAll('[role="option"]') || [])];
    if (!suggestions.length) return false;

    suggestions.forEach((option, index) => {
        option.id = `search-suggestion-${index}`;
    });
    const activeIndex = suggestions.findIndex(option => option.getAttribute('aria-selected') === 'true');
    const nextIndex = activeIndex === -1
        ? (direction > 0 ? 0 : suggestions.length - 1)
        : (activeIndex + direction + suggestions.length) % suggestions.length;

    suggestions.forEach((option, index) => {
        const isSelected = index === nextIndex;
        option.setAttribute('aria-selected', String(isSelected));
        option.classList.toggle('is-active', isSelected);
    });
    document.querySelector('.search-input')?.setAttribute('aria-activedescendant', suggestions[nextIndex].id);
    return true;
}

function submitFeedSearch() {
    const input = document.querySelector('.search-input');
    if (!input) return;
    filterPostsBySearch(input.value.trim());
    hideSearchSuggestions();
}

async function searchUsers(query) {
    const rawQuery = String(query ?? '').trim();
    const queryText =
        typeof sanitizeUserSearchForOrClause === 'function'
            ? sanitizeUserSearchForOrClause(rawQuery)
            : rawQuery;
    if (!queryText || queryText.length < 2) {
        userSearchRequestToken += 1;
        userSearchResults = [];
        if (searchSuggestionQuery === rawQuery) {
            renderSearchSuggestions(postSearchResults, [], rawQuery);
        }
        return;
    }

    const requestToken = ++userSearchRequestToken;
    try {
        const { data, error } = await supabase
            .from('users')
            .select('id, full_name, username, course, avatar_url, is_expert, is_admin')
            .or(`full_name.ilike.%${queryText}%,username.ilike.%${queryText}%,course.ilike.%${queryText}%`)
            .limit(8);

        if (requestToken !== userSearchRequestToken) return;
        if (error) throw error;

        userSearchResults = data || [];
        const searchAdminSet =
            typeof fetchAdminUserIdsSet === 'function' ? await fetchAdminUserIdsSet(supabase) : new Set();
        if (requestToken !== userSearchRequestToken) return;
        if (typeof mergeIsAdminFlag === 'function') {
            userSearchResults.forEach(user => {
                user.is_admin = mergeIsAdminFlag(user.id, !!user.is_admin, searchAdminSet);
            });
        }
        if (searchSuggestionQuery === rawQuery && !getSearchSuggestionsDropdown()?.classList.contains('hidden')) {
            renderSearchSuggestions(postSearchResults, userSearchResults, rawQuery);
        }
    } catch (err) {
        if (requestToken !== userSearchRequestToken) return;
        console.error('User search error:', err);
        userSearchResults = [];
        if (searchSuggestionQuery === rawQuery && !getSearchSuggestionsDropdown()?.classList.contains('hidden')) {
            renderSearchSuggestions(postSearchResults, [], rawQuery);
        }
    }
}

async function searchHashtagSuggestions(query) {
    const rawQuery = String(query ?? '').trim();
    const requestToken = ++hashtagSearchRequestToken;
    const searchTerm = rawQuery.replace(/^#+/, '').trim();
    if (!searchTerm) {
        hashtagSearchResults = [];
        if (searchSuggestionQuery === rawQuery && !getSearchSuggestionsDropdown()?.classList.contains('hidden')) {
            renderSearchSuggestions(postSearchResults, userSearchResults, rawQuery, []);
        }
        return;
    }

    try {
        await new Promise((resolve) => setTimeout(resolve, 180));
        if (requestToken !== hashtagSearchRequestToken || searchSuggestionQuery !== rawQuery) return;
        const { data, error } = await supabase.rpc('gcfs_search_hashtags', { search_term: searchTerm });
        if (requestToken !== hashtagSearchRequestToken || searchSuggestionQuery !== rawQuery) return;
        if (error) throw error;
        hashtagSearchResults = data || [];
        if (!getSearchSuggestionsDropdown()?.classList.contains('hidden')) {
            renderSearchSuggestions(postSearchResults, userSearchResults, rawQuery, hashtagSearchResults);
        }
    } catch (error) {
        if (requestToken !== hashtagSearchRequestToken) return;
        console.warn('Hashtag suggestions unavailable:', error?.message || error);
        hashtagSearchResults = [];
        if (searchSuggestionQuery === rawQuery && !getSearchSuggestionsDropdown()?.classList.contains('hidden')) {
            renderSearchSuggestions(postSearchResults, userSearchResults, rawQuery, []);
        }
    }
}

// ─── Trending Sidebar ────────────────────────────────────────────────────────
async function loadTrendingPosts() {
    const container = document.getElementById('trendingPosts');
    try {
        const trending = [...allPosts]
            .sort((a, b) =>
                ((b.upvotes_count||0) + (b.comments_count||0)) -
                ((a.upvotes_count||0) + (a.comments_count||0))
            )
            .slice(0, 5);

        container.innerHTML = trending.map(post => `
            <div class="trending-post-item" onclick="openTrendingPost('${post.id}')">
                <div class="trending-post-title">${escapeHtml(post.title || '')}</div>
                <div class="trending-post-stats">
                    <span>▲ ${post.upvotes_count || 0}</span>
                    <span>${post.comments_count || 0} comments</span>
                </div>
            </div>
        `).join('');
    } catch (e) {
        container.innerHTML = '<p style="color:#636e72;font-size:12px;text-align:center;">No trending posts yet</p>';
    }
}

/** Opens a trending post in the full-post popup (same modal as feed posts). */
function openTrendingPost(postId) {
    const post = allPosts.find((p) => p.id === postId);
    if (!post) return;
    openFullPostModal(
        post.id,
        post.title,
        post.body,
        post.user?.full_name || post.user?.username || null,
        post.user?.course || null,
        post.created_at,
        post.image_url,
        post.category
    );
}

// ─── News For You (community articles matched to user interests) ─────────────
async function loadNewsForYou() {
    const section = document.getElementById('newsForYouSection');
    const list = document.getElementById('newsForYouList');
    if (!section || !list) return;

    try {
        const { data: articles, error } = await supabase
            .from('community_articles')
            .select('id, title, summary, source_url, image_url, source_name, published_at')
            .order('published_at', { ascending: false })
            .limit(40);
        if (error) throw error;
        if (!articles || !articles.length) {
            section.style.display = 'none';
            return;
        }

        // Build the user's interest blob for matching.
        let interestBlob = '';
        try {
            const { data: wp } = await supabase
                .from('wellness_profiles')
                .select('content_interests, interests_text, experience_story, bio')
                .eq('user_id', currentUser.id)
                .maybeSingle();
            if (wp) {
                interestBlob = [
                    wp.interests_text,
                    wp.experience_story,
                    wp.bio,
                    ...(Array.isArray(wp.content_interests) ? wp.content_interests : [])
                ].filter(Boolean).join(' ');
            }
        } catch (_) { /* wellness profile optional */ }

        const tokens =
            typeof extractFeedPersonalizationTokens === 'function'
                ? extractFeedPersonalizationTokens(interestBlob)
                : [];

        const scored = articles.map((a) => {
            const text = `${a.title || ''} ${a.summary || ''} ${a.source_name || ''}`.toLowerCase();
            let hits = 0;
            for (const t of tokens) {
                if (t.length > 2 && text.includes(t)) hits++;
            }
            // Tiny recency boost so ties favor newer articles.
            const ageHours = (Date.now() - new Date(a.published_at).getTime()) / 36e5;
            return { ...a, score: hits * 2 + Math.max(0, 2 - ageHours / 72) };
        });

        scored.sort((a, b) => b.score - a.score);
        const top = scored.slice(0, 5);

        list.innerHTML = top.map((a) => {
            const href = a.source_url
                ? escapeHtml(a.source_url)
                : '/community';
            const img = a.image_url
                ? `<img class="news-for-you-thumb" src="${escapeHtml(a.image_url)}" alt="" loading="lazy" onerror="this.remove()">`
                : '';
            const date = a.published_at ? new Date(a.published_at).toLocaleDateString() : '';
            return `
                <a class="news-for-you-item" href="${href}" target="_blank" rel="noopener">
                    ${img}
                    <div class="news-for-you-text">
                        <div class="news-for-you-title">${escapeHtml(a.title || 'Untitled')}</div>
                        <div class="news-for-you-meta">${escapeHtml(a.source_name || 'Community')} · ${escapeHtml(date)}</div>
                    </div>
                </a>`;
        }).join('');

        section.style.display = '';
    } catch (err) {
        console.warn('News For You:', err?.message || err);
        section.style.display = 'none';
    }
}

// ─── Create Post Card ─────────────────────────────────────────────────────────
const CATEGORY_META = {
    nutrition:        { label: 'Nutrition',        color: '#FF6B6B' },
    fitness:          { label: 'Fitness',           color: '#4ECDC4' },
    mental_wellness:  { label: 'Mental Wellness',  color: '#95E1D3' },
    productivity:     { label: 'Productivity',      color: '#CA8A04' }
};

function getCategoryBadge(categoryId) {
    const cat = CATEGORY_META[categoryId];
    if (!cat) return '';
    return `<span class="category-badge" style="background:${cat.color}20;color:${cat.color};border:1px solid ${cat.color}40;">${cat.label}</span>`;
}

function buildPostAvatarHtml(user, initials) {
    const url = resolveProfileAvatarUrl(user?.avatar_url);
    if (url) {
        return `<img class="post-avatar post-avatar-img" src="${escapeHtml(url).replace(/"/g, '&quot;')}" alt="" width="45" height="45" loading="lazy" referrerpolicy="no-referrer">`;
    }
    return `<div class="post-avatar post-avatar-fallback">${escapeHtml(initials)}</div>`;
}

function createPostElement(post) {
    const {
        id, user, title, body, image_url,
        hashtags: postHashtags, created_at, category,
        upvotes_count = 0, downvotes_count = 0, comments_count = 0
    } = post;

    const displayName = user?.full_name || user?.username || 'GC Student';
    const course      = user?.course    || '';
    const isExpert = !!(user?.is_expert) || (post.user_id === currentUser?.id && currentUserIsExpert);
    const isAdminUser = !!(user?.is_admin) || (post.user_id === currentUser?.id && currentUserIsAdmin);
    const initials    = displayName.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2) || 'GC';
    const isOwnPost   = post.user_id === currentUser?.id;
    const expertLim = typeof getExpertWeeklyEndorsementLimit === 'function' ? getExpertWeeklyEndorsementLimit() : 3;
    const expertUserBadge = isExpert && typeof getExpertUserBadgeSvg === 'function'
        ? getExpertUserBadgeSvg(id)
        : (isExpert ? '<span class="expert-badge-fallback">Expert</span>' : '');
    const adminUserBadge = isAdminUser && typeof getAdminUserBadgeHtml === 'function'
        ? getAdminUserBadgeHtml(`p-${id}`)
        : (isAdminUser ? '<span class="admin-badge-fallback">Admin</span>' : '');
    const postHasExpertBadge =
        !!(post.expert_endorsed_at || post.is_expert_approved);
    const expertApprovedStrip =
        postHasExpertBadge && typeof getPostExpertApprovedBadgeHtml === 'function'
            ? getPostExpertApprovedBadgeHtml(id)
            : '';
    const showExpertEndorseActive =
        currentUserIsExpert && !isOwnPost && !postHasExpertBadge && expertWeeklyRemaining > 0;
    const showExpertEndorseDisabled =
        currentUserIsExpert && !isOwnPost && !postHasExpertBadge && expertWeeklyRemaining <= 0;
    const expertEndorseMenuActive = showExpertEndorseActive
        ? `<button type="button" class="menu-item expert-endorse-btn" data-post-id="${id}">Expert approve (${expertWeeklyRemaining}/${expertLim} this week)</button>`
        : '';
    const expertEndorseMenuDisabled = showExpertEndorseDisabled
        ? `<button type="button" class="menu-item expert-endorse-disabled" disabled>Expert approve (0/${expertLim} — resets Monday)</button>`
        : '';
    const canRemoveExpertBadge =
        currentUserIsExpert && postHasExpertBadge && post.expert_endorsed_by === currentUser?.id;
    const expertRemoveBadgeMenu = canRemoveExpertBadge
        ? `<button type="button" class="menu-item expert-remove-badge-btn" data-post-id="${id}">Remove expert badge</button>`
        : '';

    const reportMenuItem = isOwnPost
        ? ''
        : `<button class="menu-item report-btn" data-post-id="${id}">Report</button>`;

    const hashtagsHTML = postHashtags ? renderClickableHashtags(postHashtags) : '';

    const isRepost = !!post.repost_of;
    const repostBanner = isRepost ? `
        <div class="repost-banner">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path></svg>
            <span>Reposted${post.repost_actor_name ? ` by ${escapeHtml(post.repost_actor_name)}` : ''}${post.visibility === 'followers' ? ' · Followers only' : ''}</span>
        </div>
        ${post.repost_caption ? `<p class="repost-caption">${escapeHtml(post.repost_caption)}</p>` : ''}` : '';

    // FIX: use body not content
    const bodyPreview = body ? body.substring(0, 300) : '';
    const hasMore     = body && body.length > 300;

    // ── relative timestamp ("11h ago" / "Yesterday" / date) ──
    const dateStr = created_at
        ? (typeof formatPostTimestamp === 'function'
            ? formatPostTimestamp(created_at)
            : new Date(created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))
        : 'Just now';

    const el = document.createElement('div');
    el.className     = 'post-card';
    el.dataset.postId = id;
    el.style.cursor = 'pointer';

    el.innerHTML = `
        <div class="post-header">
            <button class="post-author-info author-link-btn" data-user-id="${post.user?.id || post.user_id}" title="View profile">
                ${buildPostAvatarHtml(user, initials)}
                <div class="post-author-details">
                    <div class="post-author-name">
                        ${escapeHtml(displayName)}
                        ${expertUserBadge}
                        ${adminUserBadge}
                    </div>
                    <div class="post-author-course">${escapeHtml(course)}</div>
                </div>
            </button>
            <div class="post-header-actions">
                <div class="post-date">${dateStr}</div>
                <div class="post-menu">
                    <button class="post-action-btn menu-toggle" title="More options">⋯</button>
                    <div class="menu-dropdown">
                        <button class="menu-item share-btn" data-post-id="${id}">Share</button>
                        ${reportMenuItem}
                        ${expertEndorseMenuActive}
                        ${expertEndorseMenuDisabled}
                        ${expertRemoveBadgeMenu}
                        ${isOwnPost ? `<button class="menu-item delete-btn" data-post-id="${id}" style="color:#e74c3c;">Delete Post</button>` : ''}
                    </div>
                </div>
            </div>
        </div>

        ${repostBanner}
        ${category ? `<div class="post-category">${getCategoryBadge(category)}</div>` : ''}
        ${expertApprovedStrip}
        <h3 class="post-title">${escapeHtml(title || '')}</h3>
        ${image_url ? `<img src="${image_url}" alt="Post image" class="post-image">` : ''}
        ${bodyPreview ? `<p class="post-body">${formatMarkdown(bodyPreview)}${hasMore ? '<span class="post-truncation">...</span>' : ''}</p>` : ''}
        ${hasMore ? '<button class="read-more-btn" type="button" data-expanded="false">Read more</button>' : ''}
        ${hashtagsHTML ? `<div class="post-hashtags">${hashtagsHTML}</div>` : ''}

        <div class="post-footer">
            <div class="post-voting">
                <button class="vote-btn upvote-btn" data-post-id="${id}" title="Upvote">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                        <polyline points="18 15 12 9 6 15"></polyline>
                    </svg>
                    <span class="upvote-count">${upvotes_count}</span>
                </button>
                <button class="vote-btn downvote-btn" data-post-id="${id}" title="Downvote">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                        <polyline points="6 9 12 15 18 9"></polyline>
                    </svg>
                    <span class="downvote-count">${downvotes_count}</span>
                </button>
            </div>
            <div class="post-right-actions">
                <button class="post-action-btn comment-btn" data-post-id="${id}" title="Comment">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
                    </svg>
                    <span class="comment-count">${comments_count}</span>
                </button>
                <button class="post-action-btn bookmark-btn" data-post-id="${id}" title="Bookmark">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                        <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
                    </svg>
                </button>
                <button class="post-action-btn repost-action-btn" data-post-id="${id}" title="Repost to your feed" aria-label="Repost to feed">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                        <polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path>
                    </svg>
                </button>
            </div>
            
        </div>
    `;

    // attach events
    el.querySelector('.upvote-btn').addEventListener('click',   () => upvotePost(id, el));
    el.querySelector('.downvote-btn').addEventListener('click', () => downvotePost(id, el));
    el.querySelector('.comment-btn').addEventListener('click',  () => openCommentThread(id, post));
    el.querySelector('.menu-toggle').addEventListener('click',  (e) => togglePostMenu(e));
    el.querySelector('.report-btn')?.addEventListener('click', (e) => openReportModal(e, id));
    el.querySelector('.share-btn').addEventListener('click',    (e) => sharePost(e, id, post));
    el.querySelector('.repost-action-btn')?.addEventListener('click', () => openRepostModal(post));
    el.querySelectorAll('.hashtag[data-hashtag]').forEach((button) => {
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            void openHashtagResults(button.getAttribute('data-hashtag'));
        });
    });
    el.querySelector('.bookmark-btn').addEventListener('click', () => toggleBookmark(id, el));
    el.querySelector('.author-link-btn')?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        navigateToUserProfile(post.user?.id || post.user_id);
    });
    const delBtn = el.querySelector('.delete-btn');
    if (delBtn) delBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteMyPost(id); });

    const exBtn = el.querySelector('.expert-endorse-btn');
    if (exBtn) {
        exBtn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            el.querySelector('.menu-dropdown')?.classList.remove('active');
            if (typeof tryExpertEndorsePost !== 'function') return;
            exBtn.disabled = true;
            const result = await tryExpertEndorsePost(supabase, {
                expertUserId: currentUser.id,
                postId: id,
                postOwnerId: post.user_id
            });
            exBtn.disabled = false;
            if (!result.ok) {
                if (typeof CustomAlert !== 'undefined' && CustomAlert.show) {
                    CustomAlert.show('Expert approve', result.error || 'Something went wrong.', 'error');
                } else {
                    console.warn(result.error);
                }
                return;
            }
            expertWeeklyRemaining = result.weeklyRemaining ?? expertWeeklyRemaining;
            post.expert_endorsed_at = new Date().toISOString();
            post.is_expert_approved = true;
            if (typeof getPostExpertApprovedBadgeHtml === 'function') {
                const wrap = document.createElement('div');
                wrap.innerHTML = getPostExpertApprovedBadgeHtml(id);
                const strip = wrap.firstElementChild;
                const catEl = el.querySelector('.post-category');
                const titleEl = el.querySelector('.post-title');
                if (catEl && strip) catEl.after(strip);
                else if (titleEl && strip) titleEl.before(strip);
                else if (strip) el.querySelector('.post-header')?.after(strip);
            }
            exBtn.remove();
            el.querySelector('.expert-endorse-disabled')?.remove();
            const lim = typeof getExpertWeeklyEndorsementLimit === 'function' ? getExpertWeeklyEndorsementLimit() : 3;
            document.querySelectorAll('.expert-endorse-btn').forEach((btn) => {
                if (expertWeeklyRemaining < 1) {
                    const dis = document.createElement('button');
                    dis.type = 'button';
                    dis.className = 'menu-item expert-endorse-disabled';
                    dis.disabled = true;
                    dis.textContent = `Expert approve (0/${lim} — resets Monday)`;
                    btn.replaceWith(dis);
                } else {
                    btn.textContent = `Expert approve (${expertWeeklyRemaining}/${lim} this week)`;
                }
            });
            if (typeof CustomAlert !== 'undefined' && CustomAlert.show) {
                CustomAlert.show('Thank you', 'Expert approval saved for this post.', 'success');
            }
        });
    }

    const rmBadgeBtn = el.querySelector('.expert-remove-badge-btn');
    if (rmBadgeBtn) {
        rmBadgeBtn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            el.querySelector('.menu-dropdown')?.classList.remove('active');
            if (typeof tryExpertRemovePostBadge !== 'function') return;
            const proceed = typeof CustomAlert !== 'undefined' && CustomAlert.confirm
                ? await CustomAlert.confirm('Remove badge', 'Remove your Expert approved badge from this post?', { confirmText: 'Remove', cancelText: 'Cancel', danger: true })
                : confirm('Remove your Expert approved badge from this post?');
            if (!proceed) return;
            rmBadgeBtn.disabled = true;
            const result = await tryExpertRemovePostBadge(supabase, {
                expertUserId: currentUser.id,
                postId: id
            });
            rmBadgeBtn.disabled = false;
            if (!result.ok) {
                if (typeof CustomAlert !== 'undefined' && CustomAlert.show) {
                    CustomAlert.show('Remove badge', result.error || 'Something went wrong.', 'error');
                }
                return;
            }
            post.expert_endorsed_at = null;
            post.expert_endorsed_by = null;
            post.is_expert_approved = false;
            el.querySelector('.post-expert-endorsed-strip')?.remove();
            rmBadgeBtn.remove();
            if (typeof CustomAlert !== 'undefined' && CustomAlert.show) {
                CustomAlert.show('Badge removed', result.warning || 'The Expert approved badge was removed from this post.', 'success');
            }
        });
    }

    // ── read more (opens full post modal - Reddit style) ────────────────────
    const readMoreBtn = el.querySelector('.read-more-btn');
    if (readMoreBtn) {
        readMoreBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            openFullPostModal(id, title, body, displayName, course, created_at, image_url, category);
        });
    }

    // Make entire post card clickable (except interactive elements) to open modal
    el.addEventListener('click', (e) => {
        const target = e.target;
        const isInteractive = target.closest('button') || 
                             target.closest('a') || 
                             target.closest('input') || 
                             target.closest('textarea') ||
                             target.closest('.post-actions') ||
                             target.closest('.comment-section') ||
                             target.closest('.menu-dropdown') ||
                             target.closest('.read-more-btn');
        if (!isInteractive) {
            openFullPostModal(id, title, body, displayName, course, created_at, image_url, category);
        }
    });

    el.style.cursor = 'pointer';

    return el;
}

// ─── Bookmarks ────────────────────────────────────────────────────────────────
async function toggleBookmark(postId, cardEl) {
    const btn = cardEl.querySelector('.bookmark-btn svg');
    try {
        const { data: existing } = await supabase
            .from('bookmarks')
            .select('id')
            .eq('user_id', currentUser.id)
            .eq('post_id', postId)
            .single();

        if (existing) {
            await supabase.from('bookmarks').delete().eq('id', existing.id);
            btn.setAttribute('fill', 'none');
            cardEl.querySelector('.bookmark-btn').classList.remove('bookmarked');
        } else {
            await supabase.from('bookmarks').insert({
                user_id: currentUser.id,
                post_id: postId
            });
            btn.setAttribute('fill', 'currentColor');
            cardEl.querySelector('.bookmark-btn').classList.add('bookmarked');
            void tryNotifyPostOwnerBookmark(postId);
        }
    } catch (err) {
        console.error('Bookmark error:', err);
    }
}

async function markSavedBookmarks() {
    try {
        const { data: bookmarks } = await supabase
            .from('bookmarks')
            .select('post_id')
            .eq('user_id', currentUser.id);

        if (!bookmarks) return;
        bookmarks.forEach(b => {
            const card = document.querySelector(`[data-post-id="${b.post_id}"]`);
            if (card) {
                card.querySelector('.bookmark-btn')?.classList.add('bookmarked');
                const svg = card.querySelector('.bookmark-btn svg');
                if (svg) svg.setAttribute('fill', 'currentColor');
            }
        });
    } catch (err) {
        console.error('markSavedBookmarks error:', err);
    }
}

// ─── Voting (FIX: defined here, use 'up'/'down') ─────────────────────────────
async function upvotePost(postId, cardEl) {
    try {
        let shouldNotifyPostLike = false;
        // check if already voted
        const { data: existing } = await supabase
            .from('votes')
            .select('id, vote_type')
            .eq('post_id', postId)
            .eq('user_id', currentUser.id)
            .single();

        if (existing) {
            if (existing.vote_type === 'up') {
                // undo upvote
                await supabase.from('votes').delete().eq('id', existing.id);
            } else {
                // switch from down to up
                await supabase.from('votes').update({ vote_type: 'up' }).eq('id', existing.id);
                shouldNotifyPostLike = true;
            }
        } else {
            await supabase.from('votes').insert({
                post_id:    postId,
                user_id:    currentUser.id,
                vote_type:  'up'
            });
            shouldNotifyPostLike = true;
        }
        // refresh just this card's counts
        await refreshVoteCounts(postId, cardEl);
        if (shouldNotifyPostLike) {
            await createPostLikeNotification(postId);
        }
    } catch (err) {
        console.error('Upvote error:', err);
    }
}

async function downvotePost(postId, cardEl) {
    try {
        const { data: existing } = await supabase
            .from('votes')
            .select('id, vote_type')
            .eq('post_id', postId)
            .eq('user_id', currentUser.id)
            .single();

        if (existing) {
            if (existing.vote_type === 'down') {
                await supabase.from('votes').delete().eq('id', existing.id);
            } else {
                await supabase.from('votes').update({ vote_type: 'down' }).eq('id', existing.id);
            }
        } else {
            await supabase.from('votes').insert({
                post_id:   postId,
                user_id:   currentUser.id,
                vote_type: 'down'
            });
        }
        await refreshVoteCounts(postId, cardEl);
    } catch (err) {
        console.error('Downvote error:', err);
    }
}

async function refreshVoteCounts(postId, cardEl) {
    const { count: up }   = await supabase.from('votes').select('*', { count: 'exact', head: true }).eq('post_id', postId).eq('vote_type', 'up');
    const { count: down } = await supabase.from('votes').select('*', { count: 'exact', head: true }).eq('post_id', postId).eq('vote_type', 'down');
    cardEl.querySelector('.upvote-count').textContent   = up   || 0;
    cardEl.querySelector('.downvote-count').textContent = down || 0;

    // also update allPosts cache
    const p = allPosts.find(p => p.id === postId);
    if (p) { p.upvotes_count = up || 0; p.downvotes_count = down || 0; }
}

async function createPostLikeNotification(postId) {
    try {
        if (!currentUser?.id || !postId) return;

        const cachedPost = allPosts.find(p => p.id === postId);
        let targetUserId = cachedPost?.user_id || null;
        let postTitle = (cachedPost?.title || '').trim();

        if (!targetUserId) {
            const { data: postRow } = await supabase
                .from('posts')
                .select('user_id, title')
                .eq('id', postId)
                .maybeSingle();
            targetUserId = postRow?.user_id || null;
            if (!postTitle) postTitle = (postRow?.title || '').trim();
        }

        if (!targetUserId || targetUserId === currentUser.id) return;

        let actorName = '';
        if (currentUser?.user_metadata?.full_name) {
            const metaName = currentUser.user_metadata.full_name.trim();
            const metaLocal = (currentUser.email || '').split('@')[0].trim();
            actorName = metaName !== metaLocal ? metaName : '';
        }
        if (!actorName) {
            const { data: actorRow } = await supabase
                .from('users')
                .select('full_name, username, email')
                .eq('id', currentUser.id)
                .maybeSingle();
            actorName = typeof pickDisplayName === 'function'
                ? pickDisplayName(actorRow || { email: currentUser.email })
                : (actorRow?.full_name || actorRow?.username || actorRow?.email?.split('@')?.[0] || 'Someone');
        }

        const titlePreview = postTitle ? ` "${postTitle.substring(0, 60)}${postTitle.length > 60 ? '...' : ''}"` : '';

        const row = {
            user_id: targetUserId,
            actor_id: currentUser.id,
            type: 'post_like',
            title: 'New like on your post',
            message: `${actorName} liked your post${titlePreview}.`,
            is_read: false,
            post_id: postId
        };
        const { error } =
            typeof insertPostLikeNotificationDeduped === 'function'
                ? await insertPostLikeNotificationDeduped(supabase, row)
                : typeof insertNotificationRow === 'function'
                  ? await insertNotificationRow(supabase, row)
                  : await supabase.from('notifications').insert(row);
        if (error) throw error;
    } catch (err) {
        // Keep upvote action successful even if notifications setup is missing.
        console.warn('Post like notification insert skipped:', err?.message || err);
    }
}

// ─── Comments ────────────────────────────────────────────────────────────────
function setCommentReplyTarget(postId, commentId, authorName) {
    const modal = document.getElementById(`comments-modal-${postId}`);
    if (!modal) return;
    modal.dataset.replyParentId = commentId || '';
    const tag = (authorName || 'User').trim().replace(/\s+/g, ' ');
    modal.dataset.replyAuthorTag = commentId ? tag : '';
    const hint = document.getElementById(`comment-reply-hint-${postId}`);
    if (hint) {
        if (commentId) {
            hint.innerHTML = `Replying to <strong>${escapeHtml(authorName || 'User')}</strong> · <button type="button" class="comment-reply-cancel-btn">Cancel</button>`;
            hint.style.display = 'block';
        } else {
            hint.innerHTML = '';
            hint.style.display = 'none';
        }
    }
    document.getElementById(`comment-input-${postId}`)?.focus();
}

async function openCommentThread(postId, post, opts = {}) {
    const forceReplace = !!opts.forceReplace;
    const existing = document.getElementById(`comments-modal-${postId}`);
    if (existing) {
        existing.remove();
        if (!forceReplace) return;
    }

    const modal = document.createElement('div');
    modal.className = 'modal modal-comments-host';
    modal.id = `comments-modal-${postId}`;
    modal.innerHTML = `
        <div class="modal-content comments-modal" style="max-width:600px;">
            <div class="modal-header">
                <h2>Comments</h2>
                <button class="modal-close" onclick="this.closest('.modal').remove()">&times;</button>
            </div>
            <div class="modal-body">
                <div class="post-preview">
                    <strong>${escapeHtml(post.title || '')}</strong>
                    ${post.body ? `<p>${escapeHtml(post.body.substring(0, 100))}</p>` : ''}
                </div>
                <div class="comment-reply-hint" id="comment-reply-hint-${postId}" style="display:none;"></div>
                <div class="comment-form">
                    <input type="text" class="comment-input" id="comment-input-${postId}"
                        placeholder="Write a comment or reply…" maxlength="500">
                    <button class="btn-primary" onclick="submitComment('${postId}', this)">Post</button>
                </div>
                <div class="comments-list" id="comments-list-${postId}">
                    <p style="text-align:center;color:#636e72;">Loading comments...</p>
                </div>
            </div>
        </div>`;
    document.body.appendChild(modal);
    modal.style.display = 'flex';

    if (currentUser?.id && typeof checkPostingAllowed === 'function') {
        const postingCheck = await checkPostingAllowed(supabase, currentUser.id);
        if (!postingCheck.allowed) {
            const msg =
                postingCheck.message ||
                'Your account cannot post comments right now.';
            const inputEl = modal.querySelector(`#comment-input-${postId}`);
            const postBtn = modal.querySelector('.comment-form .btn-primary');
            if (inputEl) {
                inputEl.disabled = true;
                inputEl.placeholder = 'Comments disabled while your account is restricted.';
            }
            if (postBtn) {
                postBtn.disabled = true;
                postBtn.textContent = 'Restricted';
            }
            const note = document.createElement('p');
            note.className = 'comment-posting-blocked-note';
            note.style.cssText =
                'color:#f39c12;font-size:13px;margin:0 0 10px 0;line-height:1.45;padding:8px 10px;border-radius:8px;background:rgba(243,156,18,0.12);';
            note.textContent = `${msg} You can still read comments below.`;
            modal.querySelector('.comment-form')?.insertAdjacentElement('afterbegin', note);
        }
    }

    modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.remove();
        if (e.target.closest('.comment-reply-cancel-btn')) {
            e.preventDefault();
            setCommentReplyTarget(postId, '', '');
        }
        const moreRepliesBtn = e.target.closest('.btn-show-more-replies');
        if (moreRepliesBtn) {
            e.preventDefault();
            const tid = moreRepliesBtn.getAttribute('data-replies-extra');
            const box = tid ? document.getElementById(tid) : null;
            const cnt = parseInt(moreRepliesBtn.getAttribute('data-hidden-count') || '0', 10) || 0;
            if (!box) return;
            const expanded = moreRepliesBtn.getAttribute('aria-expanded') === 'true';
            if (expanded) {
                box.hidden = true;
                moreRepliesBtn.setAttribute('aria-expanded', 'false');
                moreRepliesBtn.textContent = `See ${cnt} more ${cnt === 1 ? 'reply' : 'replies'}`;
            } else {
                box.hidden = false;
                moreRepliesBtn.setAttribute('aria-expanded', 'true');
                moreRepliesBtn.textContent = 'Show fewer replies';
            }
            return;
        }
        const replyBtn = e.target.closest('.btn-reply');
        if (replyBtn) {
            e.preventDefault();
            setCommentReplyTarget(
                postId,
                replyBtn.getAttribute('data-comment-id'),
                replyBtn.getAttribute('data-author-name') || ''
            );
        }
    });
    await loadComments(postId);
}


async function loadComments(postId) {
    try {
        const { data: comments, error } = await supabase
            .from('comments')
            .select('*, user:user_id(full_name, username, is_expert, is_admin)')
            .eq('post_id', postId)
            .eq('is_deleted', false)
            .order('created_at', { ascending: true });

        if (error) throw error;

        const adminIdSet =
            typeof fetchAdminUserIdsSet === 'function' ? await fetchAdminUserIdsSet(supabase) : new Set();
        if (typeof mergeIsAdminFlag === 'function') {
            (comments || []).forEach((c) => {
                if (!c.user) return;
                c.user.is_admin = mergeIsAdminFlag(c.user_id, !!c.user.is_admin, adminIdSet);
            });
        }

        const container = document.getElementById(`comments-list-${postId}`);
        if (!comments || !comments.length) {
            container.innerHTML = '<p style="text-align:center;color:#636e72;">No comments yet. Be the first!</p>';
            return;
        }

        container.innerHTML = buildCommentTreeHtml(comments, postId);
    } catch (err) {
        console.error('Error loading comments:', err);
        const container = document.getElementById(`comments-list-${postId}`);
        if (container) container.innerHTML = '<p style="color:red;">Error loading comments</p>';
    }
}

async function tryNotifyCommentReplyRecipient(postId, parentCommentId, newCommentId) {
    if (!parentCommentId || !currentUser || !postId) return;
    try {
        const { data: parent, error } = await supabase
            .from('comments')
            .select('user_id')
            .eq('id', parentCommentId)
            .maybeSingle();
        if (error || !parent?.user_id || parent.user_id === currentUser.id) return;

        let actorName = '';
        if (currentUser?.user_metadata?.full_name) {
            const metaName = currentUser.user_metadata.full_name.trim();
            const metaLocal = (currentUser.email || '').split('@')[0].trim();
            actorName = metaName !== metaLocal ? metaName : '';
        }
        if (!actorName) {
            const { data: actorRow } = await supabase
                .from('users')
                .select('full_name, username, email')
                .eq('id', currentUser.id)
                .maybeSingle();
            actorName = typeof pickDisplayName === 'function'
                ? pickDisplayName(actorRow || { email: currentUser.email })
                : (actorRow?.full_name || actorRow?.username || actorRow?.email?.split('@')?.[0] || 'Someone');
        }

        const row = {
            user_id: parent.user_id,
            actor_id: currentUser.id,
            type: 'comment_reply',
            title: 'New reply to your comment',
            message: `${actorName} replied to you in a comment thread. Open it to view.`,
            is_read: false,
            post_id: postId,
            comment_id: newCommentId || null
        };
        const { error: nErr } = typeof insertNotificationRow === 'function'
            ? await insertNotificationRow(supabase, row)
            : await supabase.from('notifications').insert(row);
        if (nErr) throw nErr;
    } catch (err) {
        console.warn('Comment reply notification skipped:', err?.message || err);
    }
}

// Resolve a display name for the current user (notifications).
async function getCurrentActorName() {
    try {
        const { data } = await supabase
            .from('users')
            .select('full_name, username, email')
            .eq('id', currentUser.id)
            .maybeSingle();
        if (typeof pickDisplayName === 'function') {
            return pickDisplayName(data || { email: currentUser?.email });
        }
        return data?.full_name || data?.username || data?.email?.split('@')?.[0] || 'Someone';
    } catch (_) {
        return currentUser?.email?.split('@')?.[0] || 'Someone';
    }
}

// Notify the post owner when someone leaves a top-level comment.
async function tryNotifyPostOwnerComment(postId, newCommentId) {
    if (!currentUser?.id || !postId) return;
    try {
        const post = allPosts.find(p => p.id === postId)
            || (await supabase.from('posts').select('user_id').eq('id', postId).maybeSingle()).data;
        if (!post?.user_id || post.user_id === currentUser.id) return;

        const actorName = await getCurrentActorName();
        const row = {
            user_id: post.user_id,
            actor_id: currentUser.id,
            type: 'comment',
            title: 'New comment on your post',
            message: `${actorName} commented on your post.`,
            is_read: false,
            post_id: postId,
            comment_id: newCommentId || null
        };
        const { error: nErr } = typeof insertNotificationRow === 'function'
            ? await insertNotificationRow(supabase, row)
            : await supabase.from('notifications').insert(row);
        if (nErr) throw nErr;
    } catch (err) {
        console.warn('Post comment notification skipped:', err?.message || err);
    }
}

// Notify the post owner when someone bookmarks their post.
async function tryNotifyPostOwnerBookmark(postId) {
    if (!currentUser?.id || !postId) return;
    try {
        const post = allPosts.find(p => p.id === postId)
            || (await supabase.from('posts').select('user_id').eq('id', postId).maybeSingle()).data;
        if (!post?.user_id || post.user_id === currentUser.id) return;

        const actorName = await getCurrentActorName();
        const row = {
            user_id: post.user_id,
            actor_id: currentUser.id,
            type: 'bookmark',
            title: 'Your post was bookmarked',
            message: `${actorName} saved your post to their bookmarks.`,
            is_read: false,
            post_id: postId
        };
        const { error: nErr } = typeof insertNotificationRow === 'function'
            ? await insertNotificationRow(supabase, row)
            : await supabase.from('notifications').insert(row);
        if (nErr) throw nErr;
    } catch (err) {
        console.warn('Bookmark notification skipped:', err?.message || err);
    }
}

async function submitComment(postId, button) {
    if (!currentUser?.id) return;
    if (typeof checkPostingAllowed === 'function') {
        const postingCheck = await checkPostingAllowed(supabase, currentUser.id);
        if (!postingCheck.allowed) {
            const msg =
                postingCheck.message ||
                'Your account cannot post comments right now.';
            if (typeof CustomAlert !== 'undefined' && CustomAlert.show) {
                CustomAlert.show(
                    'Comments restricted',
                    `${msg}\n\nThis applies to new comments and replies while your account is restricted.`,
                    'warning'
                );
            } else {
                window.alert(msg);
            }
            return;
        }
    }

    const modal = document.getElementById(`comments-modal-${postId}`);
    const parentId = (modal?.dataset?.replyParentId || '').trim() || null;
    const replyTag = (modal?.dataset?.replyAuthorTag || '').trim();

    const input = document.getElementById(`comment-input-${postId}`);
    let content = input.value.trim();
    if (!content) { CustomAlert.show('Oops!', 'Please write a comment'); return; }

    if (parentId && replyTag) {
        const prefix = `@${replyTag} `;
        const lower = content.toLowerCase();
        const pLower = prefix.trim().toLowerCase();
        if (!lower.startsWith(pLower) && !lower.startsWith(`@${replyTag.toLowerCase()}`)) {
            content = prefix + content;
        }
    }

    button.disabled     = true;
    button.textContent  = 'Posting...';

    try {
        if (typeof analyzeContentWithGemini === 'function') {
            button.textContent = 'Scanning…';
            const moderationResult = await analyzeContentWithGemini('', content, [], { contentType: 'comment' });
            if (!moderationResult.approved) {
                const flags = Array.isArray(moderationResult.flags) ? moderationResult.flags : [];
                const scannerDown =
                    flags.includes('ai_unavailable') ||
                    flags.includes('moderation_request_error') ||
                    moderationResult.source === 'edge-function-fallback' ||
                    moderationResult.source === 'fallback' ||
                    moderationResult.source === 'edge-function-error';
                if (scannerDown) {
                    CustomAlert.show(
                        'Moderation temporarily unavailable',
                        'We could not scan your comment right now. Please try again in a few minutes.'
                    );
                } else {
                    CustomAlert.show(
                        'Comment blocked',
                        moderationResult.reason || 'This comment does not meet community guidelines.'
                    );
                }
                button.disabled = false;
                button.textContent = 'Post';
                return;
            }
        }

        button.textContent = 'Posting...';
        let payload = { post_id: postId, user_id: currentUser.id, body: content };
        if (parentId) payload.parent_comment_id = parentId;

        let { data: inserted, error } = await supabase.from('comments').insert(payload).select('id').maybeSingle();

        if (error && parentId && /parent_comment_id/i.test(error.message || '')) {
            delete payload.parent_comment_id;
            ({ data: inserted, error } = await supabase.from('comments').insert(payload).select('id').maybeSingle());
            console.warn('Add parent_comment_id to comments (see SQL/006_comments_parent_id.sql) for threaded replies.');
        }

        if (error) throw error;

        const newCommentId = inserted?.id || null;

        setCommentReplyTarget(postId, '', '');
        if (modal) modal.dataset.replyAuthorTag = '';
        input.value = '';
        await loadComments(postId);

        if (parentId) {
            await tryNotifyCommentReplyRecipient(postId, parentId, newCommentId);
        } else {
            await tryNotifyPostOwnerComment(postId, newCommentId);
        }

        // update comment count on card
        const cardEl = document.querySelector(`[data-post-id="${postId}"]`);
        if (cardEl) {
            const span = cardEl.querySelector('.comment-count');
            if (span) span.textContent = parseInt(span.textContent || 0) + 1;
        }
        const p = allPosts.find(p => p.id === postId);
        if (p) p.comments_count = (p.comments_count || 0) + 1;

    } catch (err) {
        console.error('Comment error:', err);
        CustomAlert.show('Error', 'Failed to post your comment. Please try again.');
    } finally {
        button.disabled    = false;
        button.textContent = 'Post';
    }
}

// ─── Report ──────────────────────────────────────────────────────────────────
function openReportModal(e, postId) {
    e.preventDefault();
    const post = allPosts.find((p) => p.id === postId);
    if (post?.user_id === currentUser?.id) {
        CustomAlert.show('Report', 'You cannot report your own post.');
        return;
    }
    currentPostIdToReport = postId;
    document.getElementById('reportPostModal').classList.remove('hidden');
}

function closeReportModal() {
    document.getElementById('reportPostModal')?.classList.add('hidden');
    const reasonEl = document.getElementById('reportReason');
    const detailsEl = document.getElementById('reportDetails');
    if (reasonEl) reasonEl.value = '';
    if (detailsEl) detailsEl.value = '';
    currentPostIdToReport = null;
}

// ─── Repost ("Share in Feed") ────────────────────────────────────────────────
let repostSourcePost = null;

function openRepostModal(post) {
    repostSourcePost = post;
    repostSubmissionRequestId = null;
    repostSubmissionFingerprint = null;
    const captionEl = document.getElementById('repostCaption');
    if (captionEl) captionEl.value = '';
    const pub = document.querySelector('input[name="repostVisibility"][value="public"]');
    if (pub) pub.checked = true;
    document.getElementById('repostModal')?.classList.remove('hidden');
}

function closeRepostModal() {
    document.getElementById('repostModal')?.classList.add('hidden');
    repostSourcePost = null;
    repostSubmissionRequestId = null;
    repostSubmissionFingerprint = null;
    clearPostSubmissionRequestId('repost');
}

async function submitRepost() {
    const src = repostSourcePost;
    const btn = document.getElementById('submitRepostBtn');
    if (!src?.id) { CustomAlert.show('Error', 'No post selected to repost.'); return; }
    if (repostSubmissionInFlight || btn?.disabled) return;
    const caption = document.getElementById('repostCaption')?.value?.trim() || '';
    const visibility = document.querySelector('input[name="repostVisibility"]:checked')?.value || 'public';
    const fingerprint = JSON.stringify([src.id, caption, visibility]);
    if (fingerprint !== repostSubmissionFingerprint || !repostSubmissionRequestId) {
        repostSubmissionFingerprint = fingerprint;
        repostSubmissionRequestId = getPostSubmissionRequestId('repost', fingerprint);
    }
    repostSubmissionInFlight = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Reposting…'; }

    try {
        let original = src;
        // Ensure we have full content (full-post modal may pass a partial object)
        if (!original.title && !original.body && !original.image_url ||
            typeof original.repost_of === 'undefined' || typeof original.hashtags === 'undefined') {
            const { data, error } = await supabase
                .from('posts')
                .select('id, user_id, title, body, category, hashtags, image_url, repost_of')
                .eq('id', src.id)
                .single();
            if (error) throw error;
            original = data;
        }

        const { data: result, error } = await supabase.functions.invoke('moderate-content', {
            body: {
                contentType: 'repost_submission',
                requestId: repostSubmissionRequestId,
                sourcePostId: original.id,
                caption,
                visibility
            }
        });
        if (error) {
            let message = error.message || 'The repost could not be submitted.';
            try {
                const response = error.context;
                const payload = response instanceof Response ? await response.clone().json() : null;
                if (payload?.error) message = payload.error;
            } catch (_) { /* use the function client's safe error message */ }
            throw new Error(message);
        }
        if (!result || !['published', 'pending'].includes(result.status) || !result.postId) {
            throw new Error('The moderation service returned an invalid result. Please retry.');
        }

        if (result.status === 'published') {
            await notifyOriginalPostOwnerOfRepost(original);
            CustomAlert.show('Reposted!', 'The post is now on your feed.');
        } else {
            if (typeof notifyAllAdmins === 'function') {
                void notifyAllAdmins({
                    type: 'admin_new_post',
                    title: 'Repost awaiting review',
                    message: `${currentUser?.user_metadata?.username || 'A user'} submitted a repost for review.`
                });
            }
            CustomAlert.show('Repost Submitted for Review', result.reason || 'The AI review requested an administrator check.');
        }
        closeRepostModal();
        if (typeof loadPosts === 'function') await loadPosts();
    } catch (err) {
        console.error('Repost error:', err);
        CustomAlert.show('Repost not published', err.message || 'Moderation is unavailable. Please retry.');
    } finally {
        repostSubmissionInFlight = false;
        if (btn) { btn.disabled = false; btn.textContent = 'Repost'; }
    }
}

async function notifyOriginalPostOwnerOfRepost(sourcePost) {
    try {
        let rootPost = sourcePost;
        const seen = new Set();
        for (let depth = 0; rootPost?.repost_of && depth < 10; depth += 1) {
            const nextId = rootPost.repost_of;
            if (seen.has(nextId)) return;
            seen.add(nextId);
            const { data, error } = await supabase
                .from('posts')
                .select('id, user_id, repost_of')
                .eq('id', nextId)
                .maybeSingle();
            if (error) throw error;
            if (!data) return;
            rootPost = data;
        }
        if (!rootPost?.id || !rootPost.user_id || rootPost.user_id === currentUser?.id) return;

        let actorLabel = currentUser?.user_metadata?.username || '';
        if (currentUser?.id) {
            const { data: actor } = await supabase.from('users').select('username, full_name').eq('id', currentUser.id).maybeSingle();
            actorLabel = actor?.username || actor?.full_name || actorLabel;
        }
        actorLabel = String(actorLabel || 'A user').replace(/^@+/, '');

        const { error } = await supabase.from('notifications').insert({
            user_id: rootPost.user_id,
            actor_id: currentUser.id,
            type: 'post_repost',
            title: 'Your post was reposted',
            message: `@${actorLabel} reposted your post.`,
            is_read: false,
            post_id: rootPost.id
        });
        if (error && error.code !== '23505') throw error;
    } catch (error) {
        console.warn('Repost notification skipped:', error?.message || error);
    }
}

const POST_FONT_MAP = {
    arial: 'Arial, sans-serif',
    georgia: 'Georgia, "Times New Roman", serif',
    verdana: 'Verdana, Geneva, sans-serif',
    trebuchet: '"Trebuchet MS", Helvetica, sans-serif',
    courier: '"Courier New", Courier, monospace',
    times: '"Times New Roman", Times, serif'
};

const POST_SIZE_MAP = {
    small: '13px',
    large: '18px',
    xlarge: '22px'
};

function formatMarkdown(text) {
    if (!text) return '';

    try {
        let html = escapeHtml(text);

        // Font: [font=georgia]...[/font]
        html = html.replace(/\[font=([a-z]+)\]([\s\S]*?)\[\/font\]/gi, (m, f, inner) => {
            const fam = POST_FONT_MAP[String(f).toLowerCase()];
            return fam ? `<span style="font-family:${fam}">${inner}</span>` : inner;
        });

        // Size: [size=large]...[/size]
        html = html.replace(/\[size=(small|large|xlarge)\]([\s\S]*?)\[\/size\]/gi, (m, s, inner) =>
            `<span style="font-size:${POST_SIZE_MAP[String(s).toLowerCase()]}">${inner}</span>`
        );

        // Color: [color=#rrggbb]...[/color]
        html = html.replace(/\[color=(#[0-9a-fA-F]{3,8})\]([\s\S]*?)\[\/color\]/g, '<span style="color:$1">$2</span>');

        // Bold: **text**
        html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        
        // Italic: *text*
        html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
        
        // Underline: __text__
        html = html.replace(/__([^_]+)__/g, '<u>$1</u>');
        
        // Line breaks
        html = html.replace(/\n/g, '<br>');
        
        return html;
    } catch (err) {
        return escapeHtml(text);
    }
}

function openFullPostModal(postId, title, body, authorName, authorCourse, createdAt, imageUrl, category) {
    const modal = document.getElementById('fullPostModal');
    const contentEl = document.getElementById('fullPostContent');
    const sourcePost = allPosts.find((post) => post.id === postId) || hashtagResultPosts.find((post) => post.id === postId);
    const displayName = authorName || sourcePost?.user?.full_name || sourcePost?.user?.username || 'Anonymous';
    const initials = displayName.split(' ').map((name) => name[0]).join('').toUpperCase().slice(0, 2) || 'GC';
    const authorAvatarHtml = buildPostAvatarHtml(sourcePost?.user, initials);
    const authorIsExpert = !!sourcePost?.user?.is_expert || (sourcePost?.user_id === currentUser?.id && currentUserIsExpert);
    const expertAuthorBadge = authorIsExpert && typeof getExpertUserBadgeSvg === 'function' ? getExpertUserBadgeSvg(`full-${postId}`, 20) : '';
    const expertApprovedBadge = sourcePost && (sourcePost.expert_endorsed_at || sourcePost.is_expert_approved) && typeof getPostExpertApprovedBadgeHtml === 'function'
        ? getPostExpertApprovedBadgeHtml(`full-${postId}`)
        : '';

    if (!contentEl || !modal) return;

    // Remove any stale standalone comment modal for this post to avoid duplicate IDs
    document.querySelectorAll(`[id="comments-modal-${postId}"]`).forEach((el) => {
        if (!el.closest('#fullPostModal')) el.remove();
    });

    contentEl.innerHTML = `
        <div class="full-post-header">
            <div class="post-author-info">
                ${authorAvatarHtml}
                <div class="post-meta">
                    <div class="post-author">
                    <strong>${escapeHtml(displayName)}</strong>${expertAuthorBadge}
                        ${authorCourse ? `<span class="post-course">• ${escapeHtml(authorCourse)}</span>` : ''}
                    </div>
                    <div class="post-date">${formatDate(createdAt)}</div>
                </div>
            </div>
            ${category ? `<span class="post-category-badge">${escapeHtml(category)}</span>` : ''}
        </div>
        ${expertApprovedBadge}
        
        <div class="full-post-body">
            <h2 class="full-post-title">${escapeHtml(title || 'Untitled Post')}</h2>
            ${imageUrl ? `<img src="${imageUrl}" alt="Post image" class="full-post-image">` : ''}
            <div class="full-post-text">${formatMarkdown(body)}</div>
        </div>
        ${sourcePost?.hashtags ? `<div class="post-hashtags full-post-hashtags">${renderClickableHashtags(sourcePost.hashtags)}</div>` : ''}
        
        <div class="full-post-actions">
            <div class="post-actions">
                <button class="post-action-btn upvote-btn" data-post-id="${postId}" title="Upvote">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                        <path d="M12 19V5M5 12l7-7 7 7"></path>
                    </svg>
                    <span class="upvote-count">${sourcePost?.upvotes_count || 0}</span>
                </button>
                <button class="post-action-btn downvote-btn" data-post-id="${postId}" title="Downvote">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                        <path d="M12 5v14M5 12l7 7 7-7"></path>
                    </svg>
                    <span class="downvote-count">${sourcePost?.downvotes_count || 0}</span>
                </button>
                <button class="post-action-btn comment-btn" data-post-id="${postId}" title="Comment">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
                    </svg>
                    <span class="comment-count">0</span>
                </button>
                <button class="post-action-btn bookmark-btn" data-post-id="${postId}" title="Bookmark">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                        <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
                    </svg>
                </button>
                <button class="post-action-btn full-post-share-btn" data-post-id="${postId}" title="Share" aria-label="Share post">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 10.7 6.8-4.4m-6.8 7 6.8 4.1"/></svg>
                </button>
                <button class="post-action-btn full-post-repost-btn" data-post-id="${postId}" title="Repost to your feed" aria-label="Repost to feed">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16" aria-hidden="true"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>
                </button>
            </div>
        </div>
        
        <div class="full-post-comments" id="comments-modal-${postId}">
            <h3>Comments</h3>
            <div class="comment-reply-hint" id="comment-reply-hint-${postId}" style="display:none;"></div>
            <div class="comment-form">
                <input type="text" class="comment-input" id="comment-input-${postId}" placeholder="Write a comment or reply…" maxlength="500">
                <button class="btn-primary" id="fullPostCommentBtn">Post</button>
            </div>
            <div class="comments-list" id="comments-list-${postId}">
                <p style="text-align:center;color:#636e72;">Loading comments...</p>
            </div>
        </div>
    `;

    modal.classList.remove('hidden');

    // Load threaded comments using the existing system (supports replies)
    loadComments(postId);

    const commentsHost = document.getElementById(`comments-modal-${postId}`);

    contentEl.querySelectorAll('.hashtag[data-hashtag]').forEach((button) => {
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            closeFullPostModal();
            void openHashtagResults(button.getAttribute('data-hashtag'));
        });
    });

    // Reply / show-more delegation (same logic as openCommentThread)
    commentsHost?.addEventListener('click', (e) => {
        if (e.target.closest('.comment-reply-cancel-btn')) {
            e.preventDefault();
            setCommentReplyTarget(postId, '', '');
            return;
        }
        const moreBtn = e.target.closest('.btn-show-more-replies');
        if (moreBtn) {
            e.preventDefault();
            const tid = moreBtn.getAttribute('data-replies-extra');
            const box = tid ? document.getElementById(tid) : null;
            const cnt = parseInt(moreBtn.getAttribute('data-hidden-count') || '0', 10) || 0;
            if (!box) return;
            const expanded = moreBtn.getAttribute('aria-expanded') === 'true';
            if (expanded) {
                box.hidden = true;
                moreBtn.setAttribute('aria-expanded', 'false');
                moreBtn.textContent = `See ${cnt} more ${cnt === 1 ? 'reply' : 'replies'}`;
            } else {
                box.hidden = false;
                moreBtn.setAttribute('aria-expanded', 'true');
                moreBtn.textContent = 'Show fewer replies';
            }
            return;
        }
        const replyBtn = e.target.closest('.btn-reply');
        if (replyBtn) {
            e.preventDefault();
            setCommentReplyTarget(
                postId,
                replyBtn.getAttribute('data-comment-id'),
                replyBtn.getAttribute('data-author-name') || ''
            );
        }
    });

    // Enter key submits comment
    document.getElementById(`comment-input-${postId}`)?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            document.getElementById('fullPostCommentBtn')?.click();
        }
    });

    // Post comment button
    document.getElementById('fullPostCommentBtn')?.addEventListener('click', async () => {
        const btn = document.getElementById('fullPostCommentBtn');
        await submitComment(postId, btn);
        const countEl = modal.querySelector('.comment-count');
        if (countEl) {
            countEl.textContent = document.querySelectorAll(`#comments-list-${postId} .comment-thread`).length;
        }
    });

    // Comment action button scrolls to / focuses the comment input
    modal.querySelector('.full-post-actions .comment-btn')?.addEventListener('click', () => {
        document.getElementById(`comments-modal-${postId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setTimeout(() => document.getElementById(`comment-input-${postId}`)?.focus(), 300);
    });

    // Vote buttons in modal
    modal.querySelector('.full-post-actions .upvote-btn')?.addEventListener('click', () => {
        const actionsEl = modal.querySelector('.full-post-actions');
        if (actionsEl && typeof upvotePost === 'function') upvotePost(postId, actionsEl);
    });
    modal.querySelector('.full-post-actions .downvote-btn')?.addEventListener('click', () => {
        const actionsEl = modal.querySelector('.full-post-actions');
        if (actionsEl && typeof downvotePost === 'function') downvotePost(postId, actionsEl);
    });

    // Bookmark button in modal
    modal.querySelector('.full-post-actions .bookmark-btn')?.addEventListener('click', () => {
        const actionsEl = modal.querySelector('.full-post-actions');
        if (actionsEl && typeof toggleBookmark === 'function') toggleBookmark(postId, actionsEl);
    });
    modal.querySelector('.full-post-share-btn')?.addEventListener('click', (e) => {
        void sharePost(e, postId, sourcePost || { title, body });
    });
    modal.querySelector('.full-post-repost-btn')?.addEventListener('click', () => {
        const src = sourcePost || allPosts.find((p) => p.id === postId) || { id: postId, title, body };
        closeFullPostModal();
        openRepostModal(src);
    });
}

function closeFullPostModal() {
    document.getElementById('fullPostModal')?.classList.add('hidden');
}

async function submitReport() {
    const reason = document.getElementById('reportReason')?.value?.trim();
    const details = document.getElementById('reportDetails')?.value?.trim() || '';
    const submitBtn = document.getElementById('submitReportBtn');

    if (!currentPostIdToReport) {
        CustomAlert.show('Oops!', 'No post selected to report.');
        return;
    }
    const reportedPost = allPosts.find((p) => p.id === currentPostIdToReport);
    if (reportedPost?.user_id === currentUser?.id) {
        CustomAlert.show('Report', 'You cannot report your own post.');
        return;
    }
    if (!reason) {
        CustomAlert.show('Oops!', 'Please select a reason for reporting.');
        return;
    }

    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Submitting...';
    }

    try {
        const { error } = await supabase.from('flagged_content').insert({
            post_id: currentPostIdToReport,
            flagged_by: currentUser.id,
            reason: details ? `${reason}: ${details}` : reason,
            status: 'pending'
        });
        if (error) throw error;

        await notifyAllAdmins({
            type: 'admin_flagged_post',
            title: 'New post reported — please review',
            message: 'A user reported a post. Open Admin Dashboard → User-reported posts to review and moderate.'
        });

        // If the reporter is also an admin, surface the toast immediately
        // instead of waiting for the next realtime/poll tick.
        void checkForNewNotifications();

        CustomAlert.show('Report submitted', 'Thanks. Our team will review this post.');
        closeReportModal();
    } catch (err) {
        console.error('Report error:', err);
        CustomAlert.show('Error', 'Failed to submit report. Please try again.');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Submit Report';
        }
    }
}

// ─── Share (MVP Feature 1.5) ─────────────────────────────────────────────────
async function sharePost(e, postId, post) {
    e.preventDefault();
    try {
        // Track share in database
        try {
            await supabase.from('post_shares').upsert({
                post_id: postId,
                user_id: currentUser.id
            }, { onConflict: 'post_id,user_id' });
        } catch { /* table might not exist yet */ }

        if (navigator.share) {
            await navigator.share({ title: post.title, text: post.body || '', url: window.location.href });
        } else {
            await navigator.clipboard.writeText(`${window.location.origin}${window.location.pathname}#post-${postId}`);
            CustomAlert.show('Success!', 'Link copied to clipboard!');
        }
    } catch (err) { console.error('Share error:', err); }
}

// ─── Delete ──────────────────────────────────────────────────────────────────
async function deleteMyPost(postId) {
    const success = await deletePost(postId); // defined in 0_Utilities.js
    if (success) await loadPosts();
}

// ─── Menu toggle ─────────────────────────────────────────────────────────────
function togglePostMenu(e) {
    e.preventDefault();
    e.stopPropagation();
    const dropdown = e.target.closest('.post-menu').querySelector('.menu-dropdown');
    document.querySelectorAll('.menu-dropdown.active').forEach(m => {
        if (m !== dropdown) m.classList.remove('active');
    });
    dropdown.classList.toggle('active');
}
document.addEventListener('click', () => {
    document.querySelectorAll('.menu-dropdown.active').forEach(m => m.classList.remove('active'));
});

// ─── Create Post (server-side AI moderation and publication) ─────────────────
async function createPost() {
    const title  = document.getElementById('postTitle').value.trim();
    const body   = document.getElementById('postContent').value.trim();
    const hashtagError = document.getElementById('hashtagError');
    const categorySelect = document.getElementById('postCategory');
    const selectedCategory = categorySelect ? categorySelect.value : null;

    if (!title) { CustomAlert.show('Oops!', 'Please enter a post title!'); return; }
    if (!selectedCategory) { CustomAlert.show('Oops!', 'Please select a category before posting.'); return; }
    if (hashtags.length === 0) {
        hashtagError.textContent   = 'At least 1 hashtag is required!';
        hashtagError.style.display = 'block';
        return;
    }
    hashtagError.style.display = 'none';

    const postingCheck = await checkPostingAllowed(supabase, currentUser.id);
    if (!postingCheck.allowed) {
        CustomAlert.show('Posting restricted', postingCheck.message || 'You cannot create posts right now.');
        return;
    }

    const submitBtn = document.getElementById('submitPostBtn');
    if (!submitBtn || submitBtn.disabled) return;

    const imageFingerprint = selectedImageFile
        ? `${selectedImageFile.name}:${selectedImageFile.size}:${selectedImageFile.lastModified}`
        : '';
    const fingerprint = JSON.stringify([title, body, hashtags, selectedCategory, imageFingerprint]);
    if (fingerprint !== postSubmissionFingerprint || !postSubmissionRequestId) {
        postSubmissionFingerprint = fingerprint;
        postSubmissionRequestId = getPostSubmissionRequestId('post', fingerprint);
    }

    submitBtn.disabled    = true;
    submitBtn.textContent = 'Preparing post...';

    try {
        const userExists = await ensureUserExists(currentUser);
        if (!userExists) throw new Error('Could not verify your account. Refresh the page and try again.');

        let imageUrl = null;
        if (selectedImageFile) {
            const fileName = `${currentUser.id}/${postSubmissionRequestId}_${selectedImageFile.name}`;
            const { error: uploadError } = await supabase.storage
                .from('post-images')
                .upload(fileName, selectedImageFile, { upsert: true });
            if (uploadError) throw uploadError;
            const { data: publicData } = supabase.storage.from('post-images').getPublicUrl(fileName);
            imageUrl = publicData.publicUrl;
        }

        submitBtn.textContent = 'AI review in progress...';
        const { data: result, error } = await supabase.functions.invoke('moderate-content', {
            body: {
                contentType: 'post_submission',
                requestId: postSubmissionRequestId,
                title,
                body,
                hashtags,
                category: selectedCategory,
                imageUrl
            }
        });
        if (error) {
            let message = error.message || 'Post moderation could not be completed.';
            try {
                const response = error.context;
                const payload = response instanceof Response ? await response.clone().json() : null;
                if (payload?.error) message = payload.error;
            } catch (_) { /* use the function client's safe error message */ }
            throw new Error(message);
        }
        if (!result || !['published', 'pending'].includes(result.status) || !result.postId) {
            throw new Error('The moderation service returned an invalid result. Your post was not published; please retry.');
        }

        // Alert admins (toast + sound via the notification system) about the new post
        if (typeof notifyAllAdmins === 'function' && result.postId && result.status === 'pending') {
            const authorName = currentUser?.user_metadata?.full_name
                || currentUser?.user_metadata?.username
                || currentUser?.email
                || 'A user';
            void notifyAllAdmins({
                type: 'admin_new_post',
                title: 'New post awaiting review',
                message: `${authorName} submitted "${(title || '').slice(0, 80)}" in ${selectedCategory || 'General'} for review.`
            });
        }

        if (result.status === 'published') {
            CustomAlert.show('Post Created!', 'Your post has been created successfully and is now visible in the feed.');
        } else {
            CustomAlert.show('Post Submitted for Review', result.reason || 'The AI review requested an administrator check. Your post will appear after it is approved.');
        }
        document.getElementById('createPostModal').classList.add('hidden');
        resetPostForm();
        selectedImageFile = null;
        await loadPosts();
    } catch (err) {
        console.error('Post error:', err);
        CustomAlert.show('Post not published', err.message || 'Moderation is unavailable. Please retry.');
    } finally {
        submitBtn.disabled    = false;
        submitBtn.textContent = 'Post';
    }
}

// ─── Hashtags ─────────────────────────────────────────────────────────────────
function handleHashtagInput(e) {
    const tags = e.target.value.split(/[\s,]+/).filter(t => t.length > 0);
    hashtags   = tags.map(t => t.startsWith('#') ? t : '#' + t);
    const container = document.getElementById('hashtagList');
    if (container) {
        container.innerHTML = hashtags.map((tag, i) => `
            <span class="hashtag-chip">
                ${tag}
                <span class="hashtag-remove" onclick="removeHashtag(${i})">×</span>
            </span>`).join('');
    }
}

window.removeHashtag = function(index) {
    hashtags.splice(index, 1);
    const input = document.getElementById('postHashtags');
    if (input) { input.value = hashtags.join(' '); handleHashtagInput({ target: input }); }
};

// ─── Image handling ───────────────────────────────────────────────────────────
function handleImageSelect(e) {
    selectedImageFile = e.target.files[0];
    if (!selectedImageFile) return;
    const preview = document.getElementById('previewImg');
    const wrap    = document.getElementById('imagePreview');
    if (preview) preview.src = URL.createObjectURL(selectedImageFile);
    if (wrap)    wrap.style.display = 'block';
}

function removeSelectedImage() {
    selectedImageFile = null;
    const wrap  = document.getElementById('imagePreview');
    const input = document.getElementById('postImage');
    if (wrap)  wrap.style.display  = 'none';
    if (input) input.value = '';
}

function updateContentCounter() {
    const postContent = document.getElementById('postContent');
    const counter = document.getElementById('contentCount');
    if (!postContent || !counter) return;
    counter.textContent = `${postContent.value.length}/5000`;
}

function wrapSelection(textarea, prefix, suffix = prefix, fallbackText = 'text') {
    const start = textarea.selectionStart || 0;
    const end = textarea.selectionEnd || 0;
    const selected = textarea.value.slice(start, end);
    const insertText = selected ? `${prefix}${selected}${suffix}` : `${prefix}${fallbackText}${suffix}`;

    textarea.setRangeText(insertText, start, end, 'end');
    if (!selected) {
        const cursorPos = start + prefix.length;
        textarea.setSelectionRange(cursorPos, cursorPos + fallbackText.length);
    }
    textarea.focus();
    updateContentCounter();
}

function addLinePrefix(textarea, prefix) {
    const start = textarea.selectionStart || 0;
    const end = textarea.selectionEnd || 0;
    const selected = textarea.value.slice(start, end);
    const source = selected || 'List item';
    const lines = source.split('\n').map((line, idx) => {
        if (!line.trim()) return line;
        if (prefix === 'number') return `${idx + 1}. ${line}`;
        return `- ${line}`;
    }).join('\n');

    textarea.setRangeText(lines, start, end, 'end');
    textarea.focus();
    updateContentCounter();
}

// ─── Post editor undo/redo ───────────────────────────────────────────────────
// Native textarea undo is destroyed by setRangeText() (toolbar actions), so we
// keep our own snapshot stack. Keystrokes typed within 1s coalesce into one step.
function initPostEditorUndo(textarea) {
    if (!textarea || textarea.dataset.undoBound === '1') return;
    textarea.dataset.undoBound = '1';

    const undoStack = [];
    const redoStack = [];
    const MAX_HISTORY = 100;
    const COALESCE_MS = 1000;

    const snap = () => ({
        v: textarea.value,
        s: textarea.selectionStart ?? textarea.value.length,
        e: textarea.selectionEnd ?? textarea.value.length
    });

    let lastSnapshot = snap();
    let lastKeystrokeAt = 0;

    const applyState = (state) => {
        textarea.value = state.v;
        textarea.setSelectionRange(state.s, state.e);
        lastSnapshot = snap();
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
    };

    textarea.addEventListener('input', () => {
        const now = Date.now();
        const prev = lastSnapshot;
        const cur = snap();
        lastSnapshot = cur;
        const gap = now - lastKeystrokeAt;
        lastKeystrokeAt = now;
        if (prev.v !== cur.v && gap > COALESCE_MS) {
            undoStack.push(prev);
            if (undoStack.length > MAX_HISTORY) undoStack.shift();
            redoStack.length = 0;
        }
    });

    textarea.addEventListener('keydown', (e) => {
        const mod = e.ctrlKey || e.metaKey;
        if (!mod) return;
        const key = e.key.toLowerCase();
        if (key === 'z' && !e.shiftKey) {
            e.preventDefault();
            const prev = undoStack.pop();
            if (!prev) return;
            redoStack.push(snap());
            applyState(prev);
        } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
            e.preventDefault();
            const next = redoStack.pop();
            if (!next) return;
            undoStack.push(snap());
            applyState(next);
        }
    });

    // Toolbar actions call this BEFORE mutating so the pre-action state is undoable.
    textarea._postEditorPushUndo = () => {
        const cur = snap();
        undoStack.push(cur);
        if (undoStack.length > MAX_HISTORY) undoStack.shift();
        redoStack.length = 0;
        lastSnapshot = cur;
        lastKeystrokeAt = Date.now();
    };
}

function setupPostEditorToolbar() {
    const textarea = document.getElementById('postContent');
    if (!textarea) return;
    initPostEditorUndo(textarea);

    const editorTools = document.querySelectorAll('.editor-tool');

    editorTools.forEach((btn) => {
        btn.addEventListener('click', () => {
            const format = btn.getAttribute('data-format');
            if (!format) return;
            textarea._postEditorPushUndo?.();

            switch (format) {
                case 'bold':
                    wrapSelection(textarea, '**', '**', 'bold text');
                    break;
                case 'italic':
                    wrapSelection(textarea, '*', '*', 'italic text');
                    break;
                case 'underline':
                    wrapSelection(textarea, '__', '__', 'underlined text');
                    break;
                case 'bullet':
                    addLinePrefix(textarea, 'bullet');
                    break;
                case 'number':
                    addLinePrefix(textarea, 'number');
                    break;
                default:
                    break;
            }
            // setRangeText doesn't emit input — sync undo baseline + char counter.
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
        });
    });

    const colorInput = document.getElementById('postTextColor');
    colorInput?.addEventListener('input', () => {
        textarea._postEditorPushUndo?.();
        const hex = colorInput.value || '#1dd1a1';
        wrapSelection(textarea, `[color=${hex}]`, '[/color]', 'colored text');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const fontSelect = document.getElementById('postFontFamily');
    fontSelect?.addEventListener('change', () => {
        const font = fontSelect.value;
        if (!font) return;
        textarea._postEditorPushUndo?.();
        wrapSelection(textarea, `[font=${font}]`, '[/font]', 'sample text');
        fontSelect.value = '';
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const sizeSelect = document.getElementById('postFontSize');
    sizeSelect?.addEventListener('change', () => {
        const size = sizeSelect.value;
        if (!size) return;
        textarea._postEditorPushUndo?.();
        wrapSelection(textarea, `[size=${size}]`, '[/size]', 'sample text');
        sizeSelect.value = '';
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

function resetPostForm() {
    ['postTitle','postContent','postHashtags'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    const hl = document.getElementById('hashtagList');
    if (hl) hl.innerHTML = '';
    hashtags = [];
    postSubmissionRequestId = null;
    postSubmissionFingerprint = null;
    clearPostSubmissionRequestId('post');
    removeSelectedImage();
    const tc = document.getElementById('titleCount');
    const cc = document.getElementById('contentCount');
    if (tc) tc.textContent = '0/300';
    if (cc) cc.textContent = '0/5000';
}

// ─── Utility ──────────────────────────────────────────────────────────────────
// escapeHtml() and formatDate() defined in 0_Utilities.js

function scrollToPost(postId) {
    const el = document.querySelector(`.post-card[data-post-id="${postId}"]`)
        || document.querySelector(`[data-post-id="${postId}"]`);
    if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.classList.add('highlight');
        setTimeout(() => el.classList.remove('highlight'), 2000);
    }
}

async function runNotificationDeepLink(payload) {
    const postId = payload?.postId;
    if (!postId) return;
    const commentId = payload.commentId || null;
    const openComments = !!payload.openComments;

    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 120)));

    let post = allPosts.find((p) => p.id === postId);
    if (!post && payload.openPost) {
        const { data, error } = await supabase
            .from('posts')
            .select(POST_FEED_COLUMN_LIST_FULL.join(', '))
            .eq('id', postId)
            .eq('status', 'published')
            .maybeSingle();
        if (error) console.warn('Notification post lookup:', error.message || error);
        post = data || null;
        if (post) {
            const fetched = [post];
            if (typeof mergePostsExpertBadgeFromRpc === 'function') await mergePostsExpertBadgeFromRpc(supabase, fetched);
            await enrichPostsExpertBadgeFromExpertTable(supabase, fetched);
            [post] = await hydratePostRowsForDisplay(fetched);
            allPosts.push(post);
        }
    }
    if (!post) {
        if (typeof CustomAlert !== 'undefined' && CustomAlert.show) {
            CustomAlert.show('Post', 'That post is not in your current feed. Try refreshing.', 'info');
        }
        return;
    }

    if (payload.openPost) {
        openFullPostModal(post.id, post.title, post.body, post.user?.full_name || post.user?.username || '', post.user?.course || '', post.created_at, post.image_url, post.category);
        return;
    }
    scrollToPost(postId);

    if (openComments) {
        await openCommentThread(postId, post, { forceReplace: true });
        if (commentId) {
            await new Promise((r) => setTimeout(r, 280));
            const row = document.querySelector(`.comment-thread[data-comment-id="${commentId}"]`);
            if (row) {
                row.scrollIntoView({ behavior: 'smooth', block: 'center' });
                row.classList.add('comment-highlight');
                setTimeout(() => row.classList.remove('comment-highlight'), 2200);
            }
        }
    }
}

async function tryConsumeNotificationDeepLink() {
    const raw = sessionStorage.getItem(GCFS_NOTIF_NAV_KEY);
    if (!raw) return;
    sessionStorage.removeItem(GCFS_NOTIF_NAV_KEY);
    try {
        const payload = JSON.parse(raw);
        await runNotificationDeepLink(payload);
    } catch {
        /* ignore */
    }
}

function queueNotificationDeepLinkAndGoFeed(payload) {
    try {
        sessionStorage.setItem(GCFS_NOTIF_NAV_KEY, JSON.stringify(payload));
    } catch {
        /* ignore */
    }
    window.location.href = '/HTML/2_Main_Feed.html';
}

function applyMobileSidebarDefaults() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar || !window.matchMedia) return;
    if (window.matchMedia('(max-width: 1024px)').matches) {
        sidebar.classList.add('hidden');
    }
}

function syncSidebarByViewport() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar || !window.matchMedia) return;
    if (window.matchMedia('(min-width: 1025px)').matches) {
        sidebar.classList.remove('hidden');
    }
}

// ─── Event Listeners ──────────────────────────────────────────────────────────
function setupEventListeners() {
    applyMobileSidebarDefaults();
    window.addEventListener('resize', syncSidebarByViewport);

    // filter tabs
    document.querySelectorAll('.filter-tab').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.filter-tab').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentFilter = btn.dataset.filter;
            displayPostsByFilter(currentFilter);
        });
    });

    // search
    const searchInput = document.querySelector('.search-input');
    if (searchInput) {
        searchInput.setAttribute('role', 'combobox');
        searchInput.setAttribute('aria-autocomplete', 'list');
        searchInput.setAttribute('aria-expanded', 'false');
        searchInput.setAttribute('autocomplete', 'off');
        searchInput.addEventListener('input', (e) => {
            const query = e.target.value.trim();
            searchSuggestionQuery = query;
            postSearchResults = query ? getPostsMatchingSearch(query).slice(0, 6) : [];
            userSearchResults = [];
            hashtagSearchResults = [];
            renderSearchSuggestions(postSearchResults, [], query);
            void searchUsers(query);
            void searchHashtagSuggestions(query);
        });
        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                moveSearchSuggestionSelection(e.key === 'ArrowDown' ? 1 : -1);
                return;
            }
            if (e.key === 'Enter') {
                const dropdown = getSearchSuggestionsDropdown();
                const selectedSuggestion = dropdown?.querySelector('[role="option"][aria-selected="true"]');
                if (selectedSuggestion) {
                    e.preventDefault();
                    selectedSuggestion.click();
                    return;
                }
                e.preventDefault();
                submitFeedSearch();
            } else if (e.key === 'Escape') {
                hideSearchSuggestions();
            }
        });
    }
    document.querySelector('.search-btn')?.addEventListener('click', () => {
        submitFeedSearch();
    });
    document.addEventListener('click', (e) => {
        const searchContainer = document.querySelector('.search-container');
        if (searchContainer && !searchContainer.contains(e.target)) {
            hideSearchSuggestions();
        }
    });

    // filter menu toggle
    document.getElementById('filterMenuToggle')?.addEventListener('click', () => {
        document.getElementById('filterMenu')?.classList.toggle('hidden');
    });

    // create post modal
    document.getElementById('createPostBtn')?.addEventListener('click', () => {
        document.getElementById('createPostModal').classList.remove('hidden');
    });
    document.getElementById('submitPostBtn')?.addEventListener('click', createPost);
    document.getElementById('cancelPostBtn')?.addEventListener('click', () => {
        document.getElementById('createPostModal').classList.add('hidden');
        resetPostForm();
    });

    document.getElementById('closePostModal')?.addEventListener('click', () => {
        document.getElementById('createPostModal')?.classList.add('hidden');
        resetPostForm();
    });

    // full post modal
    document.getElementById('closeFullPostModal')?.addEventListener('click', closeFullPostModal);
    document.getElementById('fullPostModal')?.addEventListener('click', (e) => {
        if (e.target.id === 'fullPostModal') closeFullPostModal();
    });

    document.getElementById('submitReportBtn')?.addEventListener('click', submitReport);
    document.getElementById('cancelReportBtn')?.addEventListener('click', closeReportModal);
    document.getElementById('closeReportModal')?.addEventListener('click', closeReportModal);

    // repost modal
    document.getElementById('submitRepostBtn')?.addEventListener('click', submitRepost);
    document.getElementById('cancelRepostBtn')?.addEventListener('click', closeRepostModal);
    document.getElementById('closeRepostModal')?.addEventListener('click', closeRepostModal);
    document.getElementById('repostModal')?.addEventListener('click', (e) => {
        if (e.target.id === 'repostModal') closeRepostModal();
    });

    // image upload
    document.getElementById('postImage')?.addEventListener('change', handleImageSelect);
    document.getElementById('removeImageBtn')?.addEventListener('click', removeSelectedImage);

    // hashtags
    document.getElementById('postHashtags')?.addEventListener('input', handleHashtagInput);

    // close modals
    document.querySelectorAll('.modal-close').forEach(btn => {
        btn.addEventListener('click', (e) => e.target.closest('.modal')?.classList.add('hidden'));
    });

    // dark mode — handled by 0_Footer.js via toggleDarkMode()

    // logout
    document.getElementById('logoutBtn')?.addEventListener('click', async () => {
        await supabase.auth.signOut();
        window.location.href = '/HTML/1_LogIn_Page.html';
    });

    // notifications
    document.querySelector('.notification-btn')?.addEventListener('click', openNotificationsModal);

    // announcements
    document.getElementById('announcementsBtn')?.addEventListener('click', openAnnouncementsHistory);
    document.getElementById('closeAnnouncementsHistory')?.addEventListener('click', () => {
        document.getElementById('announcementsHistoryModal')?.classList.add('hidden');
    });
    document.getElementById('announcementsHistoryModal')?.addEventListener('click', (e) => {
        if (e.target.id === 'announcementsHistoryModal') e.target.classList.add('hidden');
    });

    // char counters
    document.getElementById('postTitle')?.addEventListener('input', (e) => {
        const el = document.getElementById('titleCount');
        if (el) el.textContent = `${e.target.value.length}/300`;
    });
    document.getElementById('postContent')?.addEventListener('input', (e) => {
        updateContentCounter();
    });

    // Category filter buttons
    document.querySelectorAll('.category-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.category-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentCategory = btn.dataset.category;
            displayPostsByFilter(currentFilter);
        });
    });

    // Wellness profile modal
    document.getElementById('saveWellnessProfile')?.addEventListener('click', saveWellnessProfile);
    document.getElementById('skipWellnessProfile')?.addEventListener('click', () => {
        document.getElementById('wellnessProfileModal')?.classList.add('hidden');
        localStorage.setItem(getWellnessSkipKey(), 'true');
    });
    document.getElementById('closeWellnessModal')?.addEventListener('click', () => {
        document.getElementById('wellnessProfileModal')?.classList.add('hidden');
        localStorage.setItem(getWellnessSkipKey(), 'true');
    });

    setupPostEditorToolbar();
}

// ─── Wellness Profile (MVP Feature 1.1) ──────────────────────────────────────
async function checkAndShowWellnessProfile() {
    const setupStatus = await getRequiredProfileSetupStatus(currentUser);
    // Legacy profiles with saved username and course are already complete. New
    // accounts now complete Lifestyle & For You on the Profile page, where the
    // sequence is persisted and cannot be skipped.
    if (!setupStatus.checked || setupStatus.phase === 'complete') return;
    await redirectIncompleteProfileSetup(currentUser);
}

async function saveWellnessProfile() {
    const goals = Array.from(document.querySelectorAll('input[name="fitness_goals"]:checked'))
        .map(cb => cb.value);
    const activityLevel = document.getElementById('activityLevel')?.value || null;
    const healthPrefs = Array.from(document.querySelectorAll('input[name="health_prefs"]:checked'))
        .map(cb => cb.value);
    const interests = Array.from(document.querySelectorAll('input[name="content_interests"]:checked'))
        .map(cb => cb.value);
    const bio = document.getElementById('wellnessBio')?.value?.trim() || null;
    const interestsText = document.getElementById('wellnessInterestsText')?.value?.trim() || null;
    const personality_snapshot =
        typeof readLifestylePersonalitySnapshot === 'function' ? readLifestylePersonalitySnapshot('feed') : {};
    const experience_story =
        typeof readLifestyleExperienceStory === 'function' ? readLifestyleExperienceStory('feed') : null;

    try {
        const { error } = await supabase.from('wellness_profiles').upsert({
            user_id: currentUser.id,
            fitness_goals: goals,
            activity_level: activityLevel,
            health_preferences: healthPrefs,
            content_interests: interests,
            bio: bio,
            interests_text: interestsText,
            personality_snapshot,
            experience_story,
            updated_at: new Date().toISOString()
        }, { onConflict: 'user_id' });
        if (error) throw error;

        localStorage.setItem(getWellnessSkipKey(), 'true');
        document.getElementById('wellnessProfileModal')?.classList.add('hidden');
        CustomAlert.show(
            'Lifestyle saved',
            'Your For You tab will rank posts using your quiz and optional private notes.'
        );
    } catch (err) {
        console.error('Wellness profile save error:', err);
        CustomAlert.show('Error', 'Failed to save profile. If this persists, run the latest SQL migration for wellness_profiles.');
    }
}

/** Keyword hints per quiz answer — lightweight text match for feed ranking only. */
const LIFESTYLE_PERSONALITY_KEYWORDS = {
    motivation: {
        accountability: ['buddy', 'partner', 'accountability', 'together', 'group', 'class', 'team', 'coach', 'check'],
        self_driven: ['solo', 'routine', 'discipline', 'independent', 'habit', 'myself'],
        competition: ['challenge', 'compete', 'race', 'leaderboard', 'record', 'win', 'pr '],
        curiosity: ['learn', 'science', 'research', 'experiment', 'why ', 'tip', 'new ']
    },
    training_vibe: {
        structured_plans: ['program', 'plan', 'week', 'schedule', 'split', 'sets', 'reps'],
        flexible_intuitive: ['listen', 'intuitive', 'flexible', 'adjust', 'when i can'],
        short_blitz: ['quick', 'hiit', 'short', '10 min', '15 min', 'burst'],
        slow_steady: ['walk', 'steady', 'gradual', 'long term', 'consistent', 'sustainable']
    },
    social_energy: {
        solo_focus: ['solo', 'alone', 'quiet', 'focus'],
        small_circle: ['friend', 'partner', 'roommate', 'small'],
        community_energy: ['community', 'club', 'campus', 'group', 'class']
    },
    learning_style: {
        step_by_step: ['step', 'guide', 'how to', 'tutorial', 'beginner'],
        big_picture: ['overview', 'framework', 'strategy', 'big picture'],
        stories_examples: ['story', 'experience', 'journey', 'worked', 'example']
    }
};

function lifestylePersonalityScore(snapshot, textBlob) {
    if (!snapshot || typeof snapshot !== 'object') return 0;
    let s = 0;
    for (const dim of Object.keys(LIFESTYLE_PERSONALITY_KEYWORDS)) {
        const raw = snapshot[dim];
        // New snapshots store arrays (multi-select); legacy rows store a string.
        const vals = Array.isArray(raw) ? raw : raw ? [raw] : [];
        for (const val of vals) {
            const words = LIFESTYLE_PERSONALITY_KEYWORDS[dim]?.[val];
            if (!words) continue;
            for (const w of words) {
                if (textBlob.includes(w)) s += 0.4;
            }
        }
    }
    return Math.min(5, s);
}

function tokenOverlapScore(textBlob, tokens) {
    if (!tokens || !tokens.length) return 0;
    let hits = 0;
    for (const t of tokens) {
        if (t && t.length > 2 && textBlob.includes(t)) hits++;
    }
    return Math.min(4, hits * 0.55);
}

function healthPreferenceScore(prefs, textBlob) {
    if (!Array.isArray(prefs) || !prefs.length) return 0;
    let s = 0;
    if (prefs.includes('vegan') && /(vegan|plant[- ]based)/.test(textBlob)) s += 1.2;
    if (prefs.includes('vegetarian') && /(vegetarian|veggie|plant)/.test(textBlob)) s += 1;
    if (prefs.includes('gluten_free') && /(gluten|celiac)/.test(textBlob)) s += 1;
    if (prefs.includes('low_carb') && /(low carb|keto|carb)/.test(textBlob)) s += 1;
    if (prefs.includes('high_protein') && /(protein|high protein)/.test(textBlob)) s += 1;
    return Math.min(3, s);
}

// ─── Personalized Recommendations (MVP Feature 1.3) ──────────────────────────
async function getPersonalizedRecommendations(sourcePosts, limit = 10) {
    const pool = sourcePosts && sourcePosts.length ? sourcePosts : allPosts;
    try {
        const { data: profile } = await supabase
            .from('wellness_profiles')
            .select('*')
            .eq('user_id', currentUser.id)
            .single();

        if (!profile) return pool.slice(0, limit);

        const userCategories =
            Array.isArray(profile.content_interests)
                ? profile.content_interests
                : Array.isArray(profile.interested_categories)
                  ? profile.interested_categories
                  : [];
        const userGoals = Array.isArray(profile.fitness_goals) ? profile.fitness_goals : [];
        let snapshot = profile.personality_snapshot;
        if (typeof snapshot === 'string') {
            try {
                snapshot = JSON.parse(snapshot);
            } catch {
                snapshot = {};
            }
        }
        if (!snapshot || typeof snapshot !== 'object') snapshot = {};
        const prefs = Array.isArray(profile.health_preferences) ? profile.health_preferences : [];
        const personalizeBlob = [profile.experience_story, profile.bio].filter(Boolean).join(' ');
        const userTokens =
            typeof extractFeedPersonalizationTokens === 'function'
                ? extractFeedPersonalizationTokens(personalizeBlob)
                : [];
        // Free-text "what topics interest you" — strongest personalization signal.
        const interestText = typeof profile.interests_text === 'string' ? profile.interests_text : '';
        const interestTokens =
            typeof extractFeedPersonalizationTokens === 'function'
                ? extractFeedPersonalizationTokens(interestText)
                : [];

        let scored = pool.map((post) => {
            let score = 0;
            if (post.category && userCategories.includes(post.category)) score += 3;
            // Typed interests also match category names directly (e.g. "fitness").
            if (post.category && interestTokens.includes(post.category)) score += 3;
            const textBlob = `${post.title || ''} ${post.body || ''} ${post.hashtags || ''}`.toLowerCase();
            if (userGoals.includes('weight_loss') && /(fat loss|weight loss|calorie|cardio)/.test(textBlob)) score += 2;
            if (userGoals.includes('muscle_gain') && /(muscle|strength|protein|hypertrophy)/.test(textBlob)) score += 2;
            if (userGoals.includes('stress_management') && /(stress|mindful|meditation|anxiety|sleep)/.test(textBlob)) score += 2;
            if (userGoals.includes('better_sleep') && /(sleep|insomnia|rest|circadian)/.test(textBlob)) score += 1.8;
            if (userGoals.includes('endurance') && /(run|cardio|endurance|5k|marathon|bike)/.test(textBlob)) score += 1.8;
            if (userGoals.includes('flexibility') && /(stretch|yoga|mobility|flex)/.test(textBlob)) score += 1.8;
            score += lifestylePersonalityScore(snapshot, textBlob);
            score += tokenOverlapScore(textBlob, userTokens);
            // Interest keywords: +0.8 per matching token, capped at 5.
            if (interestTokens.length) {
                let interestHits = 0;
                for (const t of interestTokens) {
                    if (t.length > 2 && textBlob.includes(t)) interestHits++;
                }
                score += Math.min(5, interestHits * 0.8);
            }
            score += healthPreferenceScore(prefs, textBlob);
            if (post.upvotes_count > 5) score += 1;
            if (post.comments_count > 2) score += 1;
            return { ...post, recommendScore: score };
        });

        scored.sort((a, b) => b.recommendScore - a.recommendScore);
        return scored.slice(0, limit);
    } catch {
        return pool.slice(0, limit);
    }
}

// ─── Announcements (admin broadcasts on home feed) ───────────────────────────
async function loadFeedAnnouncements() {
    const wrap = document.getElementById('announcementBanner');
    if (!wrap || !supabase || !currentUser?.id) return;
    try {
        const nowIso = new Date().toISOString();
        const [{ data: anns, error: aErr }, { data: dismissals }] = await Promise.all([
            supabase
                .from('announcements')
                .select('id, title, body, ends_at, created_at')
                .eq('is_active', true)
                .lte('starts_at', nowIso)
                .or(`ends_at.is.null,ends_at.gt.${nowIso}`)
                .order('created_at', { ascending: false })
                .limit(5),
            supabase
                .from('announcement_dismissals')
                .select('announcement_id')
                .eq('user_id', currentUser.id)
        ]);
        if (aErr) {
            console.warn('Announcements:', aErr.message || aErr);
            return;
        }
        const dismissed = new Set((dismissals || []).map((d) => d.announcement_id));
        const visible = (anns || []).filter((a) => !dismissed.has(a.id));
        if (!visible.length) {
            wrap.innerHTML = '';
            return;
        }
        wrap.innerHTML = visible.map((a) => `
            <div class="announcement-card" data-announcement-id="${a.id}">
                <div class="announcement-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="20" height="20"><path d="m3 11 18-5v12L3 14v-3z"></path><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"></path></svg>
                </div>
                <div class="announcement-content">
                    <strong class="announcement-title">${escapeHtml(a.title)}</strong>
                    ${a.body ? `<p class="announcement-body">${escapeHtml(a.body)}</p>` : ''}
                    ${a.ends_at ? `<small class="announcement-ends">Ends ${escapeHtml(formatTimeUntil(a.ends_at))}</small>` : ''}
                </div>
                <button type="button" class="announcement-dismiss" data-dismiss-id="${a.id}" aria-label="Dismiss announcement">&times;</button>
            </div>`).join('');

        wrap.querySelectorAll('[data-dismiss-id]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const card = btn.closest('.announcement-card');
                void dismissAnnouncement(btn.getAttribute('data-dismiss-id'), card);
            });
        });
    } catch (err) {
        console.warn('Announcements:', err?.message || err);
    }
}

async function dismissAnnouncement(id, cardEl) {
    if (!supabase || !currentUser?.id || !id) return;
    try {
        const { error } = await supabase
            .from('announcement_dismissals')
            .upsert(
                { announcement_id: id, user_id: currentUser.id },
                { onConflict: 'announcement_id,user_id' }
            );
        if (error) throw error;
        cardEl?.remove();
        if (!document.querySelector('#announcementBanner .announcement-card')) {
            document.getElementById('announcementBanner').innerHTML = '';
        }
    } catch (err) {
        console.warn('Dismiss announcement:', err?.message || err);
    }
}

async function openAnnouncementsHistory() {
    const modal = document.getElementById('announcementsHistoryModal');
    const list = document.getElementById('announcementsHistoryList');
    if (!modal || !list) return;
    modal.classList.remove('hidden');

    // Admin-only create/delete controls live inside this same modal
    const adminSection = document.getElementById('announcementAdminSection');
    if (adminSection) adminSection.classList.toggle('hidden', !currentUserIsAdmin);
    setupAnnouncementAdminControls();

    list.innerHTML = '<p style="text-align:center;color:#636e72;">Loading announcements...</p>';

    try {
        const [{ data: anns, error }, { data: dismissals }] = await Promise.all([
            supabase
                .from('announcements')
                .select('id, title, body, starts_at, ends_at, is_active, created_at')
                .order('created_at', { ascending: false })
                .limit(50),
            supabase
                .from('announcement_dismissals')
                .select('announcement_id')
                .eq('user_id', currentUser.id)
        ]);
        if (error) throw error;

        const dismissed = new Set((dismissals || []).map((d) => d.announcement_id));
        const now = Date.now();

        if (!anns || !anns.length) {
            list.innerHTML = '<p style="text-align:center;color:#636e72;">No announcements yet.</p>';
            return;
        }

        list.innerHTML = anns.map((a) => {
            const start = a.starts_at ? new Date(a.starts_at).getTime() : 0;
            const end = a.ends_at ? new Date(a.ends_at).getTime() : null;
            let status = 'Active';
            let cls = 'flag-status--resolved';
            if (!a.is_active) { status = 'Removed'; cls = 'flag-status--dismissed'; }
            else if (end !== null && end <= now) { status = 'Expired'; cls = 'flag-status--dismissed'; }
            else if (start > now) { status = 'Scheduled'; cls = ''; }
            const dismissedTag = dismissed.has(a.id) ? ' · dismissed by you' : '';
            const windowTxt = a.ends_at
                ? ` · ${escapeHtml(formatDateTime(a.starts_at))} → ${escapeHtml(formatDateTime(a.ends_at))}`
                : ` · from ${escapeHtml(formatDateTime(a.starts_at))} · no end date`;
            const deleteBtn = currentUserIsAdmin
                ? `<button type="button" class="announcement-delete-btn" data-delete-announcement="${a.id}">Delete</button>`
                : '';
            return `
                <div class="announcement-history-item">
                    <div class="announcement-history-head">
                        <strong>${escapeHtml(a.title)}</strong>
                        <span class="flag-status ${cls}">${status}</span>
                    </div>
                    ${a.body ? `<p class="announcement-history-body">${escapeHtml(a.body)}</p>` : ''}
                    <small class="announcement-history-meta">${windowTxt}${dismissedTag}</small>
                    ${deleteBtn}
                </div>`;
        }).join('');

        list.querySelectorAll('[data-delete-announcement]').forEach((btn) => {
            btn.addEventListener('click', () => {
                void deleteAnnouncement(btn.getAttribute('data-delete-announcement'));
            });
        });
    } catch (err) {
        console.error('Announcements history:', err);
        list.innerHTML = '<p style="text-align:center;color:#e74c3c;">Failed to load announcements.</p>';
    }
}

// ─── Announcement admin (home-feed management, admin accounts only) ─────────
let announcementAdminControlsReady = false;

function setupAnnouncementAdminControls() {
    if (announcementAdminControlsReady || !currentUserIsAdmin) return;
    announcementAdminControlsReady = true;

    document.getElementById('toggleAnnouncementFormBtn')?.addEventListener('click', () => {
        document.getElementById('announcementFormWrap')?.classList.toggle('hidden');
    });

    document.getElementById('publishAnnouncementBtn')?.addEventListener('click', publishAnnouncement);
}

async function publishAnnouncement() {
    if (!supabase || !currentUser?.id) return;
    const titleEl = document.getElementById('announcementTitle');
    const bodyEl = document.getElementById('announcementBody');
    const durationEl = document.getElementById('announcementDuration');
    const btn = document.getElementById('publishAnnouncementBtn');
    if (!titleEl || !bodyEl || !durationEl || !btn) return;

    const title = titleEl.value.trim();
    if (!title) {
        alert('Please enter an announcement title.');
        titleEl.focus();
        return;
    }

    const hours = parseInt(durationEl.value, 10) || 0;
    const startsAt = new Date();
    const endsAt = hours > 0 ? new Date(startsAt.getTime() + hours * 3600 * 1000) : null;

    btn.disabled = true;
    btn.textContent = 'Publishing…';
    try {
        const { error } = await supabase
            .from('announcements')
            .insert({
                title,
                body: bodyEl.value.trim(),
                starts_at: startsAt.toISOString(),
                ends_at: endsAt ? endsAt.toISOString() : null,
                is_active: true,
                created_by: currentUser.id
            });
        if (error) throw error;

        titleEl.value = '';
        bodyEl.value = '';
        document.getElementById('announcementFormWrap')?.classList.add('hidden');
        await loadFeedAnnouncements();
        openAnnouncementsHistory();
    } catch (err) {
        console.error('Publish announcement:', err);
        alert('Failed to publish announcement: ' + (err?.message || 'unknown error'));
    } finally {
        btn.disabled = false;
        btn.textContent = 'Publish';
    }
}

async function deleteAnnouncement(id) {
    if (!supabase || !id) return;
    if (!confirm('Delete this announcement? It will be removed from all feeds.')) return;
    try {
        const { error } = await supabase
            .from('announcements')
            .delete()
            .eq('id', id);
        if (error) throw error;
        await loadFeedAnnouncements();
        openAnnouncementsHistory();
    } catch (err) {
        console.error('Delete announcement:', err);
        alert('Failed to delete announcement: ' + (err?.message || 'unknown error'));
    }
}
