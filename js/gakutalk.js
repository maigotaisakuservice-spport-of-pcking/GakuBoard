if (typeof window !== 'undefined' && typeof window.escapeHtml !== 'function') {
    window.escapeHtml = function (v) { if (v === null || v === undefined) return ''; return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\//g, '&#x2F;'); };
    window.sanitizeUrl = function (v) { if (v === null || v === undefined) return '#'; var u = String(v).replace(/[\u0000-\u0020\u007f]/g, ''); if (/^[\/\\]{2}/.test(u)) return '#'; return /^(https:\/\/|\/(?![\/\\])|\.\/|\.\.\/|#)/i.test(u) ? window.escapeHtml(u) : '#'; };
}

const GT_DEBUG = false;
const GT_CACHE_TTL_MS = 60 * 60 * 1000;
const GT_LOCAL_TTL_MS = 5 * 60 * 1000;

let gtInitStart = 0;
let gtStages = [];
let gtSummaryLogged = false;
function gtMark(label) {
    if (!GT_DEBUG) return;
    gtStages.push({ label: label, ms: Math.round(performance.now() - gtInitStart) });
}
function gtLogSummary() {
    if (!GT_DEBUG || gtSummaryLogged) return;
    gtSummaryLogged = true;
    const total = Math.round(performance.now() - gtInitStart);
    console.info('[gakutalk] init ' + total + 'ms: ' + gtStages.map(s => s.label + '=' + s.ms + 'ms').join(', '));
}
function gtCacheKey(kind, uid) { return 'gakutalk:' + kind + ':' + uid; }
const GT_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const GT_ROLE_SET = { super_admin: true, tenant_admin: true, school_admin: true, teacher: true, student: true };
function gtIsValidId(v) { return typeof v === 'string' && GT_ID_RE.test(v); }
function gtSanitizeUnread(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const out = {};
    Object.keys(v).slice(0, 1000).forEach(id => {
        const n = v[id];
        if (gtIsValidId(id) && typeof n === 'number' && isFinite(n) && n >= 0) {
            out[id] = Math.min(Math.floor(n), 99999);
        }
    });
    return out;
}
function gtSanitizeGroups(v) {
    if (!Array.isArray(v)) return null;
    const out = [];
    v.slice(0, 500).forEach(g => {
        if (!g || typeof g !== 'object' || !gtIsValidId(g.id)) return;
        if (typeof g.name !== 'string' || g.name.length > 200) return;
        const item = { id: g.id, name: g.name };
        if (g.type === 'class' || g.type === 'club') item.type = g.type;
        out.push(item);
    });
    return out;
}
function gtMinimalProfile(p) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    const name = (typeof p.name === 'string' && p.name) ? p.name
        : (typeof p.displayName === 'string' ? p.displayName : '');
    const out = { name: name.slice(0, 100) };
    if (typeof p.role === 'string' && GT_ROLE_SET[p.role]) out.role = p.role;
    ['tenantId', 'schoolId', 'classId'].forEach(k => {
        out[k] = gtIsValidId(p[k]) ? p[k] : null;
    });
    if (Array.isArray(p.affiliations)) {
        out.affiliations = p.affiliations.slice(0, 10)
            .filter(a => a && typeof a === 'object' && !Array.isArray(a))
            .map(a => ({
                schoolId: gtIsValidId(a.schoolId) ? a.schoolId : null,
                classId: gtIsValidId(a.classId) ? a.classId : null,
                role: (typeof a.role === 'string' && GT_ROLE_SET[a.role]) ? a.role : null,
                yearType: (a.yearType === 'current' || a.yearType === 'club') ? a.yearType : null
            }));
    }
    return out;
}
function gtSanitizeCacheValue(kind, value) {
    if (kind === 'unread') return gtSanitizeUnread(value);
    if (kind === 'groups') return gtSanitizeGroups(value);
    if (kind === 'profile') return gtMinimalProfile(value);
    return null;
}
// キャッシュ（氏名・グループ名を含む）は暗号化して保存する。
// 鍵が取れない場合は平文で保存せず、保存自体を行わない。
// 旧形式の平文キャッシュは読み取らずに削除する（移行）。
function gtParseCacheEntry(raw, ttlMs, uid, key) {
    if (!raw || typeof raw !== 'string' || raw.length > 512 * 1024) return null;
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        if (typeof parsed.savedAt !== 'number' || !isFinite(parsed.savedAt)) return null;
        const age = Date.now() - parsed.savedAt;
        if (age < -60 * 1000 || age > ttlMs) return null;
        if (typeof parsed.enc !== 'string' || !parsed.enc) return null;
        if (!window.FieldCrypto || !window.FieldCrypto.decryptLocalDraft) return null;
        return window.FieldCrypto.decryptLocalDraft(uid, key, parsed.enc);
    } catch (e) { return null; }
}
function gtReadCache(kind, uid) {
    if (!gtIsValidId(uid)) return null;
    const key = gtCacheKey(kind, uid);
    const sources = [
        { storage: () => localStorage, ttl: GT_LOCAL_TTL_MS },
        { storage: () => sessionStorage, ttl: GT_CACHE_TTL_MS }
    ];
    for (const src of sources) {
        try {
            const storage = src.storage();
            const raw = storage.getItem(key);
            if (raw === null) continue;
            const value = gtSanitizeCacheValue(kind, gtParseCacheEntry(raw, src.ttl, uid, key));
            if (value !== null && value !== undefined) return value;
            try { storage.removeItem(key); } catch (e) { }
        } catch (e) { }
    }
    return null;
}
function gtWriteCache(kind, uid, value) {
    if (!gtIsValidId(uid)) return;
    const minimal = gtSanitizeCacheValue(kind, value);
    if (minimal === null) return;
    const key = gtCacheKey(kind, uid);
    let enc = null;
    try {
        if (window.FieldCrypto && window.FieldCrypto.encryptLocalDraft) {
            enc = window.FieldCrypto.encryptLocalDraft(uid, key, minimal);
        }
    } catch (e) { enc = null; }
    if (!enc) {
        // 鍵が無い間は平文キャッシュを残さない（旧平文もここで消える）。
        try { localStorage.removeItem(key); } catch (e) { }
        try { sessionStorage.removeItem(key); } catch (e) { }
        return;
    }
    const payload = JSON.stringify({ savedAt: Date.now(), enc: enc });
    try { localStorage.setItem(key, payload); } catch (e) { }
    try { sessionStorage.setItem(key, payload); } catch (e) { }
}
function gtGroupsKey(gs) {
    return JSON.stringify((gs || []).map(g => [g.id, g.name, g.type || null]).sort((a, b) => a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
}
function gtProfileGroupsKey(p) {
    return JSON.stringify({ c: p.classId || null, a: p.affiliations || null, s: p.schoolId || null, r: p.role || null });
}
function gtHasAffiliation(p) {
    return !!(p.classId || (p.affiliations && p.affiliations.length > 0));
}
function gtIsAdminRole(role) {
    return role === 'school_admin' || role === 'tenant_admin' || role === 'super_admin';
}
function gtEffectiveSchoolId(p) {
    if (!p) return null;
    if (p.schoolId) return p.schoolId;
    if (p.affiliations && p.affiliations.length > 0 && p.affiliations[0] && p.affiliations[0].schoolId) {
        return p.affiliations[0].schoolId;
    }
    return null;
}
function gtNormalizeSchoolId(p) {
    if (p && !p.schoolId) {
        const eff = gtEffectiveSchoolId(p);
        if (eff) p.schoolId = eff;
    }
    return p;
}
function gtLoadStudentDmSetting() {
    if (gtStudentDmSettingPromise) return gtStudentDmSettingPromise;
    gtStudentDmSettingPromise = (async () => {
        const schoolId = gtEffectiveSchoolId(userData);
        if (!schoolId) {
            gtAllowStudentDm = false;
            return false;
        }
        try {
            const doc = await db.collection('schools').doc(schoolId).get();
            gtAllowStudentDm = !!(doc.exists && doc.data().allowStudentDm === true);
        } catch (e) {
            console.warn('生徒同士DM設定の読み取りに失敗しました（禁止として扱います）:', e);
            gtAllowStudentDm = false;
        }
        gtUpdateDmComposerState();
        return gtAllowStudentDm;
    })();
    return gtStudentDmSettingPromise;
}
function gtRefreshStudentDmSetting() {
    gtStudentDmSettingPromise = null;
    return gtLoadStudentDmSetting();
}
async function gtDmSendDeniedBySetting(e) {
    if (!isDmMode || !e) return false;
    const denied = e.code === 'permission-denied'
        || (typeof e.message === 'string' && e.message.includes('insufficient permissions'));
    if (!denied) return false;
    await gtRefreshStudentDmSetting();
    return gtStudentDmSendBlocked();
}
function gtCurrentDmPartnerRole() {
    if (!gtDmPartnerUid) return '';
    return gtDmPartnerRoles[gtDmPartnerUid]
        || (gtChannelReads[gtDmPartnerUid] && gtChannelReads[gtDmPartnerUid].role)
        || (gtMembers[gtDmPartnerUid] && gtMembers[gtDmPartnerUid].role)
        || '';
}
function gtStudentDmSendBlocked() {
    return !!(isDmMode && userData && userData.role === 'student' && !gtAllowStudentDm
        && gtCurrentDmPartnerRole() === 'student');
}
function gtUpdateDmComposerState() {
    const blocked = gtStudentDmSendBlocked();
    const notice = document.getElementById('dm-send-blocked-notice');
    if (notice) notice.classList.toggle('hidden', !blocked);
    const input = document.getElementById('msg-input');
    if (input) input.disabled = blocked;
    ['btn-send-message', 'btn-emoji', 'btn-record', 'btn-poll', 'btn-send-poll', 'btn-add-poll-option', 'btn-recording-send'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.disabled = blocked;
    });
    if (blocked) {
        const pollPanel = document.getElementById('poll-panel');
        if (pollPanel) pollPanel.classList.add('hidden');
        const emojiPanel = document.getElementById('emoji-panel');
        if (emojiPanel) emojiPanel.classList.add('hidden');
    }
    return blocked;
}
function renderGroupsOrEmpty(groups) {
    if (groups.length === 0 && !gtIsAdminRole(userData.role) && !gtHasAffiliation(userData)) {
        document.getElementById('groups-grid').innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">所属しているグループがありません。所属クラスが設定されているか、学校の管理者に確認してください。</p>';
    } else {
        renderGroups(groups);
    }
}

let currentUser = null;
let userData = null;
let currentGroupId = null;
let currentChannelId = null;
let msgUnsubscribe = null;
let chanUnsubscribe = null;

const GT_REACTION_EMOJIS = ['👍', '❤️', '🎉', '😄', '😮', '👏'];
const GT_EMOJI_LIST = ['😀','😄','😆','😊','😍','🤔','😮','😢','😴','👍','👎','👏','🙏','💪','🎉','🎂','❤️','💯','🔥','⭐','🌸','🍀','☀️','🌙','⚽','🏀','🎵','🎨','📚','✏️','💡','✅','❌','⭕','🔺','❓','❗','️','🆗','🆒','🆕','🍙','🍜','🍦','🐶','🐱','🐰','🦊','🐼','🚀','🏫','📅','⏰','📌','📎','✂️','🔑'];
let gtGroupsLoaded = false;
let gtLastGroups = [];
let gtUnread = {};
let gtUnreadCheckedAt = {};
let gtMuted = {};
let gtBookmarks = {};
let gtDmChannels = {};
let gtChannelTopics = {};
let gtChannelNames = {};
let gtMembers = {};
let gtChannelReads = {};
let readsUnsubscribe = null;
let typingInterval = null;
let lastTypingSentAt = 0;
let typingIdleTimer = null;
let lastMarkReadAt = 0;
let currentMessages = [];
let msgLimit = 100;
let announceOnly = false;
function gtSetAnnounceOnly(on) {
    announceOnly = on === true;
    const btn = document.getElementById('btn-announce-only');
    if (btn) {
        btn.classList.toggle('bg-amber-100', announceOnly);
        btn.classList.toggle('border-amber-300', announceOnly);
        btn.setAttribute('aria-pressed', announceOnly ? 'true' : 'false');
        btn.textContent = announceOnly ? '📢 お知らせのみ（表示中）' : 'お知らせのみ';
    }
    const bar = document.getElementById('announce-filter-bar');
    if (bar) {
        bar.classList.toggle('hidden', !announceOnly);
        bar.classList.toggle('flex', announceOnly);
    }
}
function gtResetAnnounceFilter() {
    if (announceOnly) gtSetAnnounceOnly(false);
    else gtSetAnnounceOnly(false);
}

function gtShortName(name, fallback) {
    const s = String(name || '').trim() || fallback || '';
    return s.length > 30 ? s.slice(0, 30) + '…' : s;
}
function gtUpdateSendTarget(chanName) {
    const el = document.getElementById('gt-send-target');
    const input = document.getElementById('msg-input');
    if (!chanName) {
        if (el) el.textContent = '送信先：チャンネルを選択してください';
        if (input) input.placeholder = 'メッセージを入力...';
        return;
    }
    if (isDmMode) {
        if (el) el.textContent = `送信先：${chanName}さん（DM）`;
        if (input) input.placeholder = `${chanName}さんへメッセージを入力...`;
        return;
    }
    const groupEl = document.getElementById('selected-group-name');
    const groupName = groupEl ? groupEl.textContent.trim() : '';
    const target = groupName && groupName !== 'グループ名' ? `${groupName} #${chanName}` : `#${chanName}`;
    if (el) el.textContent = `送信先：${target}`;
    if (input) input.placeholder = `${target} へメッセージを入力...`;
}
let replyTarget = null;
let pendingMentions = {};
let pendingChannelSelect = null;
let pendingJumpId = null;
let isDmMode = false;
let isInvitedMode = false;
let gtInvitedChannels = {};
let gtChannelsById = {};
let gtClassNameCache = {};
let gtDmPartnerUid = null;
let gtAllowStudentDm = false;
let gtStudentDmSettingPromise = null;
const gtDmPartnerRoles = {};
let msgFirstSnapshot = true;
let gtDeepLink = null;
let gtComposerInited = false;
let gtAudioCtx = null;

function gtIsStaffRole(role) {
    return role === 'teacher' || role === 'school_admin';
}
function gtCanModerate() {
    return userData && (gtIsStaffRole(userData.role) || userData.role === 'super_admin');
}
function gtMsgTimeMs(data) {
    if (!data) return 0;
    const ts = data.createdAt || data.lastReadAt;
    return (ts && typeof ts.toMillis === 'function') ? ts.toMillis() : 0;
}
function gtExcerpt(text, len) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    const max = len || 80;
    return t.length > max ? t.slice(0, max) + '…' : t;
}

(function () {
    try {
        const q = new URLSearchParams(window.location.search);
        const g = q.get('group'), c = q.get('channel'), m = q.get('message'), dm = q.get('dm');
        if (dm) gtDeepLink = { dm: dm, message: m || null };
        else if (g && c) gtDeepLink = { group: g, channel: c, message: m || null };
    } catch (e) { }
})();

window.__firebaseReady.then(() => {
initComposer();
auth.onAuthStateChanged(async user => {
    if (!user) {
        window.location.href = 'login.html';
        return;
    }
    currentUser = user;
    gtInitStart = performance.now();
    gtStages = [];
    gtSummaryLogged = false;
    gtUnread = gtReadCache('unread', user.uid) || {};

    let doc;
    try {
        doc = await db.collection('users').doc(user.uid).get();
    } catch (e) {
        console.error(e);
        await showDialog(e && e.code === 'permission-denied'
            ? 'アカウント情報が見つかりませんでした。招待が完了しているか確認し、学校の管理者に連絡してください。ログイン画面に戻ります。'
            : 'アカウント情報の読み込みに失敗しました。通信環境を確認して、ログインし直してください。\n(' + (e && e.message ? e.message : e) + ')');
        window.location.href = 'login.html';
        return;
    }
    gtMark('profile-get');
    const profile = doc.exists ? doc.data() : null;
    const blockReason = (typeof checkProfileAccess === 'function')
        ? checkProfileAccess(profile)
        : (!profile ? 'プロフィールが見つかりませんでした。学校の管理者に連絡してください。' : null);
    if (blockReason) {
        if (typeof forceSignOutWithCleanup === 'function') {
            await forceSignOutWithCleanup(blockReason);
        } else {
            await showDialog(blockReason);
            try { await auth.signOut(); } catch (e) { }
            window.location.href = 'login.html';
        }
        return;
    }

    userData = profile;
    if (window.gbEnsureKey) {
        var gtKeyOk = await window.gbEnsureKey(user, userData);
        if (!gtKeyOk) {
            await showDialog('暗号化キーを取得できないため表示できません。再ログインしてください。');
            window.location.href = 'login.html';
            return;
        }
        if (window.FieldCrypto && window.FieldCrypto.isEncryptedValue(userData.name)) {
            var gtFresh = await db.collection('users').doc(user.uid).get();
            if (gtFresh.exists) userData = gtFresh.data() || userData;
        }
    }
    if (!userData.name && userData.displayName) userData.name = userData.displayName;
    gtNormalizeSchoolId(userData);
    gtSweepLegacyPlaintextDrafts();
    gtLoadPrefs();
    gtWriteCache('profile', user.uid, userData);

    document.getElementById('user-info').textContent = `${userData.name} さん`;
    checkTenantGakutalk(userData.tenantId);
    gtLoadStudentDmSetting();
    loadGroups();
    loadDmList();
    loadInvitedChannels();
    gtInitDeepLink();
});
});

function gtLoadPrefs() {
    gtBookmarks = (userData && userData.gakutalkBookmarks &&
        typeof userData.gakutalkBookmarks === 'object') ? userData.gakutalkBookmarks : {};
    gtMuted = (userData && userData.gakutalkMuted &&
        typeof userData.gakutalkMuted === 'object') ? userData.gakutalkMuted : {};
}

async function gtUpdateMyPref(fieldPath, value) {
    try {
        const data = {};
        data[fieldPath] = value;
        await db.collection('users').doc(currentUser.uid).update(data);
    } catch (e) {
        console.error('個人設定の保存に失敗しました:', e);
    }
}

function checkTenantGakutalk(tenantId) {
    var backToDashboard = function () {
        var map = { student: 'student-dashboard.html', teacher: 'teacher-dashboard.html',
            school_admin: 'school-admin.html', tenant_admin: 'tenant-admin.html',
            super_admin: 'super-admin.html' };
        window.close();
        setTimeout(() => {
            window.location.href = map[userData && userData.role] || 'login.html';
        }, 500);
    };
    if (!tenantId) {
        showDialog('所属情報が設定されていないため、GAKU-Talkを利用できません。学校の管理者に連絡してください。')
            .then(backToDashboard);
        return;
    }
    db.collection('tenants').doc(tenantId).get().then(tenantDoc => {
        gtMark('tenant-check');
        if (!tenantDoc.exists) {
            showDialog('所属情報を確認できないため、GAKU-Talkを利用できません。学校の管理者に連絡してください。')
                .then(backToDashboard);
        } else if (tenantDoc.data().gakutalkEnabled !== true) {
            showDialog('GAKU-Talkは現在ご利用いただけません（管理者により無効化されています）')
                .then(backToDashboard);
        }
    }).catch(async e => {
        console.error(e);
        await showDialog('所属情報の読み込みに失敗しました。通信環境を確認して、入り直してください。\n(' + (e && e.message ? e.message : e) + ')');
        backToDashboard();
    });
}

async function loadGroups() {
    const grid = document.getElementById('groups-grid');

    const cached = currentUser ? gtReadCache('groups', currentUser.uid) : null;
    if (cached) {
        gtLastGroups = cached;
        renderGroupsOrEmpty(cached);
        gtMark('groups-cache-render');
        gtLogSummary();
    } else {
        grid.innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">読み込み中...</p>';
    }

    let groups;
    try {
        groups = await fetchGroups();
    } catch (e) {
        console.error(e);
        if (!cached) grid.innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">グループの読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。</p>';
        gtGroupsLoaded = true;
        return;
    }
    gtMark('groups-fetch');
    gtLastGroups = groups;
    if (currentUser) gtWriteCache('groups', currentUser.uid, groups);
    if (!cached || gtGroupsKey(groups) !== gtGroupsKey(cached)) {
        renderGroupsOrEmpty(groups);
    } else {
        refreshGroupBadges(groups);
    }
    gtGroupsLoaded = true;
    gtLogSummary();
}

async function fetchGroups() {
    const groups = [];
    if (userData.role === 'tenant_admin') {
        if (userData.tenantId != null) {
            const snap = await db.collection('classes').where('tenantId', '==', userData.tenantId).get();
            snap.forEach(d => groups.push({id: d.id, ...d.data()}));
        }
        return groups;
    }
    if (userData.role === 'school_admin') {
        if (userData.schoolId != null) {
            const snap = await db.collection('classes').where('schoolId', '==', userData.schoolId).get();
            snap.forEach(d => groups.push({id: d.id, ...d.data()}));
        }
        return groups;
    }
    if (userData.role === 'super_admin') {
        const snap = await db.collection('classes').get();
        snap.forEach(d => groups.push({id: d.id, ...d.data()}));
        return groups;
    }

    const ids = [];
    if (userData.classId) ids.push(userData.classId);
    if (userData.affiliations) userData.affiliations.forEach(a => { if (a && typeof a.classId === 'string' && a.classId) ids.push(a.classId); });

    if (ids.length === 0) return groups;

    const chunks = [];
    for (let i = 0; i < ids.length; i += 10) {
        chunks.push(ids.slice(i, i + 10));
    }

    const snaps = await Promise.all(chunks.map(chunk =>
        db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get()
    ));
    snaps.forEach(snap => snap.forEach(d => groups.push({id: d.id, ...d.data()})));
    return groups;
}

function renderGroups(groups) {
    const grid = document.getElementById('groups-grid');
    grid.innerHTML = '';

    if (groups.length === 0) {
        grid.innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">表示できるグループがありません。所属クラスが設定されているか、学校の管理者に確認してください。DMや招待は上のタブから開けます。</p>';
        return;
    }

    groups.forEach(data => {
        const typeLabel = data.type === 'club' ? '部活動' : 'クラス';
        const card = document.createElement('div');
        card.className = "group-card bg-white p-6 rounded-2xl shadow-sm border border-gray-100 cursor-pointer transition hover:shadow-md hover:border-indigo-300 flex flex-col justify-between";
        card.setAttribute('role', 'button');
        card.setAttribute('tabindex', '0');
        card.setAttribute('aria-label', (data.name || 'グループ') + 'に参加する');
        card.addEventListener('click', () => enterGroup(data.id, data.name));
        card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); enterGroup(data.id, data.name); } });
        card.innerHTML = `
            <div>
                <div class="flex items-start justify-between gap-2">
                    <span class="text-xs font-bold px-2 py-1 rounded bg-indigo-50 text-indigo-600 mb-2 inline-block">${typeLabel}</span>
                    <span id="group-badge-${escapeHtml(data.id)}"></span>
                </div>
                <h3 class="text-xl font-bold text-gray-800">${escapeHtml(data.name)}</h3>
            </div>
            <div class="mt-4 flex justify-end">
                <span class="text-indigo-600 font-bold text-sm flex items-center gap-1">参加する
                    <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="9 5l7 7-7 7" />
                    </svg>
                </span>
            </div>
        `;
        grid.appendChild(card);
    });
    refreshGroupBadges(groups);
}

function gtReadsRef(chanId) {
    return db.collection('channels').doc(chanId).collection('reads').doc(currentUser.uid);
}

async function gtComputeUnread(chanId) {
    if (gtUnread[chanId] !== undefined && Date.now() - (gtUnreadCheckedAt[chanId] || 0) < 30 * 1000) {
        return gtUnread[chanId];
    }
    try {
        let lastReadMs = 0;
        let lastReadTs = null;
        const readDoc = await gtReadsRef(chanId).get();
        if (readDoc.exists) {
            const d = readDoc.data();
            if (d.lastReadAt) {
                lastReadTs = d.lastReadAt;
                lastReadMs = gtMsgTimeMs(d);
            }
        }
        let snap;
        if (lastReadTs && lastReadMs > 0) {
            snap = await db.collection('channels').doc(chanId).collection('messages')
                .where('createdAt', '>', lastReadTs).orderBy('createdAt', 'desc').limit(100).get();
        } else {
            snap = await db.collection('channels').doc(chanId).collection('messages')
                .orderBy('createdAt', 'desc').limit(100).get();
        }
        let count = 0;
        snap.forEach(doc => {
            const data = doc.data();
            if (data.senderId === currentUser.uid) return;
            if (gtMsgTimeMs(data) > lastReadMs) count++;
        });
        gtUnread[chanId] = count;
        gtUnreadCheckedAt[chanId] = Date.now();
        return count;
    } catch (e) {
        console.warn('未読件数の取得に失敗しました:', chanId, e);
        return gtUnread[chanId] || 0;
    }
}

function gtSaveUnreadCache() {
    if (currentUser) gtWriteCache('unread', currentUser.uid, gtUnread);
}

function gtBadgeHtml(count, muted) {
    const n = (typeof count === 'number' && isFinite(count) && count > 0) ? Math.floor(count) : 0;
    if (!n) return '';
    const label = n > 99 ? '99+' : String(n);
    return `<span class="gt-badge${muted ? ' gt-badge-muted' : ''}">${label}</span>`;
}

async function refreshGroupBadges(groups) {
    if (!currentUser || !groups) return;
    for (const g of groups) {
        const badgeEl = document.getElementById('group-badge-' + g.id);
        if (!badgeEl) continue;
        try {
            let q = db.collection('channels').where('classId', '==', g.id);
            if (userData.schoolId) q = q.where('schoolId', '==', userData.schoolId);
            if (userData.role === 'tenant_admin' && userData.tenantId) q = q.where('tenantId', '==', userData.tenantId);
            let snap = await q.get();
            if (snap.empty && userData.schoolId) {
                snap = await db.collection('channels').where('classId', '==', g.id).get();
            }
            let total = 0;
            const jobs = [];
            snap.forEach(d => { jobs.push(gtComputeUnread(d.id)); });
            const counts = await Promise.all(jobs);
            counts.forEach(c => { total += c; });
            const el2 = document.getElementById('group-badge-' + g.id);
            if (el2) el2.innerHTML = gtBadgeHtml(total, false);
        } catch (e) {
            console.warn('グループ未読の取得に失敗しました:', g.id, e);
        }
    }
    gtSaveUnreadCache();
    gtUpdateTitleBadge();
}

async function refreshChannelBadges(chanIds) {
    for (const id of chanIds) {
        const count = await gtComputeUnread(id);
        const el = document.getElementById('chan-badge-' + id);
        if (el) el.innerHTML = gtBadgeHtml(count, !!gtMuted[id]);
    }
    gtSaveUnreadCache();
    gtUpdateTitleBadge();
}

function gtUpdateTitleBadge() {
    let total = 0;
    Object.keys(gtUnread).forEach(id => { if (!gtMuted[id]) total += gtUnread[id] || 0; });
    document.title = total > 0 ? `(${total}) GAKU-Talk | GakuBoard` : 'GAKU-Talk | GakuBoard';
    try {
        let link = document.getElementById('gt-favicon');
        if (!link) {
            link = document.createElement('link');
            link.id = 'gt-favicon';
            link.rel = 'icon';
            document.head.appendChild(link);
        }
        const cv = document.createElement('canvas');
        cv.width = 64; cv.height = 64;
        const ctx = cv.getContext('2d');
        ctx.fillStyle = '#4f46e5';
        ctx.beginPath(); ctx.roundRect(0, 0, 64, 64, 14); ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 36px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('G', 32, 36);
        if (total > 0) {
            ctx.fillStyle = '#dc2626';
            ctx.beginPath(); ctx.arc(48, 16, 15, 0, Math.PI * 2); ctx.fill();
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 17px sans-serif';
            ctx.fillText(total > 99 ? '99' : String(total), 48, 17);
        }
        link.href = cv.toDataURL('image/png');
    } catch (e) { }
}

function gtDmChannelId(uidA, uidB) {
    return 'dm_' + [uidA, uidB].sort().join('_');
}

function gtDmIndexCol(ownerUid) {
    return db.collection('users').doc(ownerUid).collection('dmIndex');
}

async function gtSetDmIndex(ownerUid, channelId, partnerUid, partnerName) {
    await gtDmIndexCol(ownerUid).doc(channelId).set({
        channelId: channelId,
        partnerUid: partnerUid,
        partnerName: partnerName || 'メンバー',
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
}

async function gtEnsureMyDmIndex(channelId) {
    const data = gtDmChannels[channelId];
    if (!data || !currentUser) return;
    const partnerUid = (data.memberUids || []).find(u => u !== currentUser.uid);
    if (!partnerUid) return;
    const partnerName = (data.memberNames && data.memberNames[partnerUid]) || 'メンバー';
    try {
        const ref = gtDmIndexCol(currentUser.uid).doc(channelId);
        const snap = await ref.get();
        if (!snap.exists) await gtSetDmIndex(currentUser.uid, channelId, partnerUid, partnerName);
    } catch (e) { console.warn('DM索引の補完に失敗しました:', e); }
}

function gtTouchMyDmIndex(channelId) {
    const data = gtDmChannels[channelId];
    if (!data || !currentUser) return;
    const partnerUid = (data.memberUids || []).find(u => u !== currentUser.uid);
    if (!partnerUid) return;
    const partnerName = (data.memberNames && data.memberNames[partnerUid]) || 'メンバー';
    gtSetDmIndex(currentUser.uid, channelId, partnerUid, partnerName)
        .catch(e => console.warn('DM索引の更新に失敗しました:', e));
}

async function loadDmList() {
    const list = document.getElementById('dm-list');
    try {
        const snap = await gtDmIndexCol(currentUser.uid).get();
        gtDmChannels = {};
        const items = [];
        snap.forEach(d => {
            const idx = d.data();
            const channelId = idx.channelId || d.id;
            const partnerUid = idx.partnerUid;
            if (!partnerUid) return;
            const memberNames = {};
            memberNames[currentUser.uid] = userData.name;
            memberNames[partnerUid] = idx.partnerName || 'メンバー';
            gtDmChannels[channelId] = { type: 'dm', memberUids: [currentUser.uid, partnerUid], memberNames: memberNames };
            items.push({
                id: channelId,
                partnerName: idx.partnerName || 'メンバー',
                updatedAtMs: (idx.updatedAt && idx.updatedAt.toMillis) ? idx.updatedAt.toMillis() : 0
            });
        });
        items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        list.innerHTML = '';
        if (items.length === 0) {
            list.innerHTML = '<p class="text-gray-400 text-sm">DMはまだありません。「DMを始める」から相手を選んで始められます。</p>';
            return;
        }
        items.forEach(({ id, partnerName }) => {
            const card = document.createElement('div');
            card.className = "bg-white p-4 rounded-2xl shadow-sm border border-gray-100 cursor-pointer transition hover:shadow-md hover:border-indigo-300 flex items-center justify-between gap-2";
            card.setAttribute('role', 'button');
            card.setAttribute('tabindex', '0');
            card.setAttribute('aria-label', partnerName + 'さんとのDMを開く');
            card.addEventListener('click', () => enterDm(id));
            card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); enterDm(id); } });
            card.innerHTML = `
                <div class="flex items-center gap-2 min-w-0">
                    <span class="text-xs font-bold px-2 py-1 rounded bg-green-50 text-green-600">DM</span>
                    <span class="font-bold text-gray-800 truncate">${escapeHtml(partnerName)}</span>
                </div>
                <span id="dm-badge-${escapeHtml(id)}"></span>
            `;
            list.appendChild(card);
        });
        for (const { id } of items) {
            const count = await gtComputeUnread(id);
            const el = document.getElementById('dm-badge-' + id);
            if (el) el.innerHTML = gtBadgeHtml(count, !!gtMuted[id]);
        }
        gtSaveUnreadCache();
        gtUpdateTitleBadge();
    } catch (e) {
        console.error(e);
        list.innerHTML = '<p class="text-gray-400 text-sm">DMの読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。</p>';
    }
}

function gtMyClassIds() {
    const ids = [];
    if (userData && typeof userData.classId === 'string' && userData.classId) ids.push(userData.classId);
    if (userData && Array.isArray(userData.affiliations)) {
        userData.affiliations.forEach(a => {
            if (a && typeof a.classId === 'string' && a.classId && !ids.includes(a.classId)) ids.push(a.classId);
        });
    }
    return ids;
}

async function gtCollectTeacherVisibleUsers(classIds) {
    const map = {};
    const addSnap = snap => snap.forEach(d => { if (!map[d.id]) map[d.id] = d.data(); });
    const baseQuery = () => {
        let q = db.collection('users').where('schoolId', '==', userData.schoolId);
        if (userData.tenantId) q = q.where('tenantId', '==', userData.tenantId);
        return q;
    };
    const queries = [];
    ['teacher', 'school_admin'].forEach(role => {
        queries.push(baseQuery().where('role', '==', role).limit(300).get()
            .then(addSnap)
            .catch(e => console.warn('先生・学校管理者の取得に失敗しました:', role, e)));
    });
    (classIds || []).forEach(classId => {
        queries.push(baseQuery().where('role', '==', 'student').where('classId', '==', classId).limit(300).get()
            .then(addSnap)
            .catch(e => console.warn('担当クラス生徒の取得に失敗しました:', classId, e)));
        queries.push(baseQuery().where('role', '==', 'student').where('classIds', 'array-contains', classId).limit(300).get()
            .then(addSnap)
            .catch(e => console.warn('classIds 名簿マージに失敗しました (主クエリ分で続行):', classId, e)));
    });
    await Promise.all(queries);
    return map;
}

async function gtCollectDmCandidates() {
    const map = {};
    const add = (uid, name, role) => {
        if (!uid || uid === currentUser.uid || !name) return;
        if (!map[uid]) map[uid] = { uid: uid, name: name, role: role || '' };
        else if (!map[uid].role && role) map[uid].role = role;
        if (role) gtDmPartnerRoles[uid] = role;
    };
    if (userData.schoolId && userData.role === 'teacher') {
        const visible = await gtCollectTeacherVisibleUsers(gtMyClassIds());
        Object.keys(visible).forEach(uid => {
            const u = visible[uid];
            add(uid, u.name || u.displayName, u.role);
        });
    } else if (userData.schoolId && gtIsStaffRole(userData.role)) {
        try {
            const snap = await db.collection('users').where('schoolId', '==', userData.schoolId).limit(300).get();
            snap.forEach(d => { const u = d.data(); add(d.id, u.name || u.displayName, u.role); });
        } catch (e) { console.warn('DM候補の取得 (users) に失敗しました:', e); }
    }
    for (const g of gtLastGroups) {
        try {
            let q = db.collection('channels').where('classId', '==', g.id);
            if (userData.schoolId) q = q.where('schoolId', '==', userData.schoolId);
            const csnap = await q.get();
            const chanIds = [];
            csnap.forEach(d => chanIds.push(d.id));
            for (const cid of chanIds) {
                const msnap = await db.collection('channels').doc(cid).collection('messages')
                    .orderBy('createdAt', 'desc').limit(50).get();
                msnap.forEach(d => { const m = d.data(); add(m.senderId, m.senderName, ''); });
                const rsnap = await db.collection('channels').doc(cid).collection('reads').get();
                rsnap.forEach(d => { const r = d.data(); add(d.id, r.userName, r.role); });
            }
        } catch (e) { console.warn('DM候補の取得 (messages) に失敗しました:', g.id, e); }
    }
    return Object.values(map).sort((a, b) => a.name < b.name ? -1 : 1);
}

async function gtOpenDmPicker() {
    const picker = document.getElementById('dm-picker');
    const box = document.getElementById('dm-candidates');
    const titleEl = document.getElementById('dm-picker-title');
    if (titleEl) {
        titleEl.textContent = (userData && userData.role === 'teacher')
            ? '相手を選んでください（担当クラスの生徒と先生・学校管理者）'
            : '相手を選んでください（同じ学校のメンバー）';
    }
    picker.classList.remove('hidden');
    box.innerHTML = '<p class="text-gray-400 text-sm py-2">読み込み中...</p>';
    await gtLoadStudentDmSetting();
    let candidates = await gtCollectDmCandidates();
    if (userData.role === 'student' && !gtAllowStudentDm) {
        candidates = candidates.filter(c => c.role !== 'student');
    }
    box.innerHTML = '';
    if (candidates.length === 0) {
        box.innerHTML = (userData.role === 'teacher')
            ? '<p class="text-gray-400 text-sm py-2">候補が見つかりませんでした（担当クラスの生徒と先生・学校管理者が対象です）</p>'
            : '<p class="text-gray-400 text-sm py-2">候補が見つかりませんでした（同じ学校で GAKU-Talk を使っているメンバーが対象です）</p>';
        return;
    }
    candidates.forEach(c => {
        const row = document.createElement('button');
        row.className = "w-full text-left py-2 px-2 hover:bg-indigo-50 rounded flex items-center justify-between gap-2";
        row.innerHTML = `<span class="font-medium text-gray-800">${escapeHtml(c.name)}</span><span class="text-xs text-gray-400">${escapeHtml(c.role === 'teacher' ? '先生' : (c.role === 'school_admin' ? '学校管理者' : (c.role === 'student' ? '生徒' : '')))}</span>`;
        row.addEventListener('click', () => { picker.classList.add('hidden'); gtCreateOrOpenDm(c.uid, c.name, c.role); });
        box.appendChild(row);
    });
}

async function gtCreateOrOpenDm(partnerUid, partnerName, partnerRole) {
    if (partnerRole) gtDmPartnerRoles[partnerUid] = partnerRole;
    const channelId = gtDmChannelId(currentUser.uid, partnerUid);
    try {
        const ref = db.collection('channels').doc(channelId);
        let snap = null;
        try {
            snap = await ref.get();
        } catch (e) {
            if (e && e.code === 'permission-denied') {
                snap = null;
            } else {
                throw e;
            }
        }
        if (snap && snap.exists) {
            gtDmChannels[channelId] = snap.data();
            if (!gtDmChannels[channelId].memberRoles && partnerRole) {
                const memberRoles = {};
                memberRoles[currentUser.uid] = (userData && userData.role) || '';
                memberRoles[partnerUid] = partnerRole;
                gtDmChannels[channelId].memberRoles = memberRoles;
                ref.update({ memberRoles: memberRoles })
                    .catch(e => console.warn('DMの役割情報の補完に失敗しました:', e));
            }
            enterDm(channelId);
            gtEnsureMyDmIndex(channelId);
            return;
        }
        const memberUids = [currentUser.uid, partnerUid].sort();
        const memberNames = {};
        memberNames[currentUser.uid] = userData.name;
        memberNames[partnerUid] = partnerName;
        const memberRoles = {};
        memberRoles[currentUser.uid] = (userData && userData.role) || '';
        memberRoles[partnerUid] = partnerRole || '';
        try {
            await ref.set({
                type: 'dm',
                memberUids: memberUids,
                memberNames: memberNames,
                memberRoles: memberRoles,
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        } catch (e) {
            let retry = null;
            try { retry = await ref.get(); } catch (e2) { }
            if (retry && retry.exists) {
                gtDmChannels[channelId] = retry.data();
                enterDm(channelId);
                gtEnsureMyDmIndex(channelId);
                return;
            }
            throw e;
        }
        gtDmChannels[channelId] = { type: 'dm', memberUids: memberUids, memberNames: memberNames, memberRoles: memberRoles };
        try {
            await gtSetDmIndex(currentUser.uid, channelId, partnerUid, partnerName);
        } catch (e) { console.warn('自分のDM索引の作成に失敗しました:', e); }
        try {
            await gtSetDmIndex(partnerUid, channelId, currentUser.uid, userData.name);
        } catch (e) { console.warn('相手側DM索引の作成に失敗しました:', e); }
        enterDm(channelId);
    } catch (e) {
        console.error(e);
        await showDialog('DMの作成に失敗しました: ' + e.message);
    }
}

function gtIsInvitedMember(data) {
    return !!(data && currentUser && Array.isArray(data.memberUids)
        && data.memberUids.includes(currentUser.uid));
}

function gtCanInvite(data) {
    if (!data || !userData || !currentUser || data.type === 'dm') return false;
    if (userData.role === 'super_admin') return true;
    if (data.createdBy && data.createdBy === currentUser.uid) return true;
    if (userData.role === 'tenant_admin' && data.tenantId && userData.tenantId
        && data.tenantId === userData.tenantId) return true;
    if ((userData.role === 'teacher' || userData.role === 'school_admin')
        && data.schoolId && userData.schoolId && data.schoolId === userData.schoolId) return true;
    return false;
}

function gtUpdateMemberButton() {
    const btn = document.getElementById('btn-invite-member');
    if (!btn) return;
    const data = currentChannelId ? gtChannelsById[currentChannelId] : null;
    const show = !isDmMode && !!data && data.type !== 'dm'
        && (gtCanInvite(data) || gtIsInvitedMember(data));
    btn.classList.toggle('hidden', !show);
}

async function gtClassName(classId) {
    if (!classId) return '';
    if (gtClassNameCache[classId] !== undefined) return gtClassNameCache[classId];
    const g = gtLastGroups.find(x => x.id === classId);
    if (g) { gtClassNameCache[classId] = g.name || ''; return gtClassNameCache[classId]; }
    try {
        const d = await db.collection('classes').doc(classId).get();
        gtClassNameCache[classId] = d.exists ? (d.data().name || '') : '';
    } catch (e) {
        gtClassNameCache[classId] = '';
    }
    return gtClassNameCache[classId];
}

function gtChannelIndexCol(ownerUid) {
    return db.collection('users').doc(ownerUid).collection('channelIndex');
}

function gtSetChannelIndex(ownerUid, channelId, data) {
    return gtChannelIndexCol(ownerUid).doc(channelId).set({
        channelId: channelId,
        channelName: (data && data.name) || '',
        classId: (data && data.classId) || '',
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(e => console.warn('チャンネル索引の書き込みに失敗しました:', e));
}

function gtDeleteChannelIndex(ownerUid, channelId) {
    return gtChannelIndexCol(ownerUid).doc(channelId).delete()
        .catch(e => console.warn('チャンネル索引の削除に失敗しました:', e));
}

async function loadInvitedChannels() {
    const section = document.getElementById('invited-section');
    const list = document.getElementById('invited-list');
    if (!section || !list || !currentUser || !userData) return;
    if (!userData.tenantId || userData.role === 'super_admin') {
        section.classList.add('hidden');
        return;
    }
    try {
        const idxSnap = await gtChannelIndexCol(currentUser.uid).get();
        const homeClassIds = new Set(gtLastGroups.map(g => g.id));
        gtInvitedChannels = {};
        const items = [];
        for (const idxDoc of idxSnap.docs) {
            const channelId = (idxDoc.data() && idxDoc.data().channelId) || idxDoc.id;
            let data = null;
            let stale = false;
            try {
                const chanDoc = await db.collection('channels').doc(channelId).get();
                if (chanDoc.exists) {
                    data = chanDoc.data();
                    stale = data.type === 'dm' || !gtIsInvitedMember(data)
                        || data.tenantId !== userData.tenantId;
                } else {
                    stale = true;
                }
            } catch (e) {
                stale = !!(e && (e.code === 'permission-denied' || e.code === 'not-found'));
                if (!stale) console.warn('招待チャンネルの取得に失敗しました:', channelId, e);
            }
            if (stale) {
                gtDeleteChannelIndex(currentUser.uid, channelId);
                continue;
            }
            if (!data) continue;
            if (data.classId && homeClassIds.has(data.classId)) continue;
            gtInvitedChannels[channelId] = data;
            gtChannelsById[channelId] = data;
            items.push({ id: channelId, data: data });
        }
        if (items.length === 0) {
            section.classList.add('hidden');
            list.innerHTML = '';
            return;
        }
        for (const it of items) it.className = await gtClassName(it.data.classId);
        items.sort((a, b) => (a.data.name || '') < (b.data.name || '') ? -1 : 1);
        section.classList.remove('hidden');
        list.innerHTML = '';
        items.forEach(({ id, data, className }) => {
            const card = document.createElement('div');
            card.className = "bg-white p-4 rounded-2xl shadow-sm border border-gray-100 cursor-pointer transition hover:shadow-md hover:border-indigo-300 flex items-center justify-between gap-2";
            card.setAttribute('role', 'button');
            card.setAttribute('tabindex', '0');
            card.setAttribute('aria-label', '招待されたチャンネル「' + (data.name || 'チャンネル') + '」を開く');
            card.addEventListener('click', () => enterInvitedChannel(id));
            card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); enterInvitedChannel(id); } });
            card.innerHTML = `
                <div class="flex items-center gap-2 min-w-0">
                    <span class="text-xs font-bold px-2 py-1 rounded bg-purple-50 text-purple-600">招待</span>
                    <div class="min-w-0">
                        <p class="font-bold text-gray-800 truncate"># ${escapeHtml(data.name || 'チャンネル')}</p>
                        <p class="text-xs text-gray-400 truncate">${escapeHtml(className || 'クラス')} のチャンネル</p>
                    </div>
                </div>
                <span id="invited-badge-${escapeHtml(id)}"></span>
            `;
            list.appendChild(card);
        });
        for (const { id } of items) {
            const count = await gtComputeUnread(id);
            const el = document.getElementById('invited-badge-' + id);
            if (el) el.innerHTML = gtBadgeHtml(count, !!gtMuted[id]);
        }
        gtSaveUnreadCache();
        gtUpdateTitleBadge();
    } catch (e) {
        console.warn('招待されたチャンネルの読み込みに失敗しました:', e);
        section.classList.add('hidden');
        const emptyEl = document.getElementById('gt-invited-empty');
        if (emptyEl) emptyEl.textContent = '招待されたチャンネルの読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。';
    }
}

function enterInvitedChannel(chanId) {
    const data = gtInvitedChannels[chanId];
    if (!data) return;
    isDmMode = false;
    isInvitedMode = true;
    gtDmPartnerUid = null;
    currentGroupId = null;
    gtChannelsById[chanId] = data;
    gtChannelTopics[chanId] = data.topic || '';
    gtChannelNames[chanId] = data.name || '';

    document.getElementById('group-list-screen').classList.add('hidden');
    document.getElementById('chat-screen').classList.remove('hidden');
    const className = gtClassNameCache[data.classId] || '';
    document.getElementById('selected-group-name').textContent = className ? `${className}（招待）` : '招待されたチャンネル';
    document.getElementById('btn-add-channel').classList.add('hidden');
    document.getElementById('btn-start-meeting').classList.add('hidden');

    const list = document.getElementById('channel-list');
    list.innerHTML = '';
    const div = document.createElement('div');
    div.className = "flex items-center group";
    div.dataset.chanId = chanId;
    const btn = document.createElement('button');
    btn.className = "flex-grow text-left px-3 py-2 rounded text-sm font-medium transition bg-indigo-50 text-indigo-700 font-bold flex items-center justify-between gap-1";
    const nameSpan = document.createElement('span');
    nameSpan.textContent = `# ${data.name || 'チャンネル'}`;
    const badgeSpan = document.createElement('span');
    badgeSpan.id = 'chan-badge-' + chanId;
    badgeSpan.innerHTML = gtBadgeHtml(gtUnread[chanId] || 0, !!gtMuted[chanId]);
    btn.appendChild(nameSpan);
    btn.appendChild(badgeSpan);
    div.appendChild(btn);
    list.appendChild(div);

    selectChannel(chanId, data.name || 'チャンネル');
}

function enterDm(chanId) {
    const data = gtDmChannels[chanId];
    if (!data) return;
    isDmMode = true;
    isInvitedMode = false;
    currentGroupId = null;
    gtDmPartnerUid = (data.memberUids || []).find(u => u !== currentUser.uid) || null;
    if (data.memberRoles) {
        Object.keys(data.memberRoles).forEach(uid => {
            if (!gtDmPartnerRoles[uid] && data.memberRoles[uid]) {
                gtDmPartnerRoles[uid] = data.memberRoles[uid];
            }
        });
    }
    const partnerName = (data.memberNames && gtDmPartnerUid) ? (data.memberNames[gtDmPartnerUid] || 'メンバー') : 'メンバー';

    document.getElementById('group-list-screen').classList.add('hidden');
    document.getElementById('chat-screen').classList.remove('hidden');
    document.getElementById('selected-group-name').textContent = partnerName + '（DM）';
    document.getElementById('btn-add-channel').classList.add('hidden');
    document.getElementById('btn-start-meeting').classList.add('hidden');

    const list = document.getElementById('channel-list');
    list.innerHTML = '';
    const div = document.createElement('div');
    div.className = "flex items-center group";
    const btn = document.createElement('button');
    btn.className = "flex-grow text-left px-3 py-2 rounded text-sm font-medium transition bg-indigo-50 text-indigo-700 font-bold";
    btn.textContent = partnerName;
    div.appendChild(btn);
    list.appendChild(div);

    selectChannel(chanId, partnerName);
    if (userData && userData.role === 'student') gtRefreshStudentDmSetting();
    gtEnsureMyDmIndex(chanId);
}

let gtDeepLinkHandled = false;
function gtInitDeepLink() {
    if (!gtDeepLink || gtDeepLinkHandled) return;
    const timer = setInterval(async () => {
        if (!gtGroupsLoaded) return;
        clearInterval(timer);
        gtDeepLinkHandled = true;
        const link = gtDeepLink;
        if (link.message) pendingJumpId = link.message;
        if (link.dm) {
            if (!gtDmChannels[link.dm]) {
                try {
                    const d = await db.collection('channels').doc(link.dm).get();
                    if (d.exists) gtDmChannels[link.dm] = d.data();
                } catch (e) { console.warn('ディープリンク先 DM の取得に失敗しました:', e); }
            }
            if (gtDmChannels[link.dm]) enterDm(link.dm);
            else showDialog('リンク先のDMを開けませんでした。削除されているか、参加していない会話の可能性があります。一覧から開き直してください。');
            return;
        }
        let name = null;
        const g = gtLastGroups.find(x => x.id === link.group);
        if (g) name = g.name;
        if (!name) {
            try {
                const cd = await db.collection('classes').doc(link.group).get();
                if (cd.exists) name = cd.data().name;
            } catch (e) { }
        }
        pendingChannelSelect = { chanId: link.channel, msgId: link.message };
        enterGroup(link.group, name || 'グループ');
    }, 300);
}

function enterGroup(groupId, groupName) {
    gtResetAnnounceFilter();
    isDmMode = false;
    isInvitedMode = false;
    gtDmPartnerUid = null;
    currentGroupId = groupId;
    document.getElementById('group-list-screen').classList.add('hidden');
    document.getElementById('chat-screen').classList.remove('hidden');
    document.getElementById('selected-group-name').textContent = groupName;
    document.getElementById('btn-start-meeting').classList.remove('hidden');

    if (userData.role === 'teacher' || userData.role === 'school_admin') {
        document.getElementById('btn-add-channel').classList.remove('hidden');
    } else {
        document.getElementById('btn-add-channel').classList.add('hidden');
    }
    if (gtIsStaffRole(userData.role)) gtLoadClassMembers(groupId);

    loadChannels(groupId);
}

function exitGroup() {
    gtResetAnnounceFilter();
    gtClearTyping();
    gtCloseSidePanel();
    currentGroupId = null;
    currentChannelId = null;
    isDmMode = false;
    isInvitedMode = false;
    gtDmPartnerUid = null;
    gtUpdateDmComposerState();
    if (msgUnsubscribe) msgUnsubscribe();
    if (chanUnsubscribe) chanUnsubscribe();
    if (readsUnsubscribe) readsUnsubscribe();
    if (typingInterval) { clearInterval(typingInterval); typingInterval = null; }
    gtUpdateSendTarget(null);
    document.getElementById('chat-screen').classList.add('hidden');
    document.getElementById('group-list-screen').classList.remove('hidden');
    loadGroups();
    loadDmList();
    loadInvitedChannels();
}

async function gtLoadClassMembers(groupId) {
    if (!userData.schoolId) return;
    if (userData.role === 'teacher') {
        const visible = await gtCollectTeacherVisibleUsers([groupId]);
        Object.keys(visible).forEach(uid => {
            const u = visible[uid];
            gtMembers[uid] = { name: u.name || u.displayName || '', role: u.role || '' };
        });
        return;
    }
    try {
        const snap = await db.collection('users').where('schoolId', '==', userData.schoolId).limit(300).get();
        snap.forEach(d => {
            const u = d.data();
            const inClass = u.classId === groupId || (u.affiliations || []).some(a => a.classId === groupId);
            if (inClass || gtIsStaffRole(u.role)) {
                gtMembers[d.id] = { name: u.name || u.displayName || '', role: u.role || '' };
            }
        });
    } catch (e) {
        console.warn('クラス名簿の取得に失敗しました:', e);
    }
}

function loadChannels(groupId) {
    const list = document.getElementById('channel-list');
    list.innerHTML = '';

    if (chanUnsubscribe) chanUnsubscribe();

    const hasSchoolFilter = !!userData.schoolId;
    let chanQuery = db.collection('channels').where('classId', '==', groupId);
    if (hasSchoolFilter) chanQuery = chanQuery.where('schoolId', '==', userData.schoolId);
    if (userData.role === 'tenant_admin' && userData.tenantId) chanQuery = chanQuery.where('tenantId', '==', userData.tenantId);

    const subscribeChannels = (query, isFallback) => {
        chanUnsubscribe = query.onSnapshot(async snap => {
            list.innerHTML = '';
            if (snap.empty && !isFallback && hasSchoolFilter) {
                if (chanUnsubscribe) chanUnsubscribe();
                subscribeChannels(db.collection('channels').where('classId', '==', groupId), true);
                return;
            }
            if (snap.empty) {
                if (userData.role === 'teacher' || userData.role === 'school_admin') {
                    list.innerHTML = '<p class="text-xs text-gray-400">チャンネルを作成中...</p>';
                    const ref = await createDefaultChannel(groupId);
                    if (ref && !currentChannelId) selectChannel(ref.id, '一般');
                    else if (!ref) list.innerHTML = '<p class="text-xs text-red-500">チャンネルを作成できませんでした。通信環境を確認して、一覧に戻って入り直すか、「＋」から作成してください。</p>';
                } else {
                    list.innerHTML = '<p class="text-xs text-gray-400">先生がチャンネルを作成するまでお待ちください</p>';
                }
                return;
            }

            const chanIds = [];
            snap.forEach(doc => {
                const data = doc.data();
                chanIds.push(doc.id);
                gtChannelsById[doc.id] = data;
                gtChannelTopics[doc.id] = data.topic || '';
                gtChannelNames[doc.id] = data.name || '';
                if (currentChannelId === doc.id && !isDmMode && data.name) {
                    document.getElementById('current-channel-name').textContent = `# ${data.name}`;
                    gtUpdateSendTarget(data.name);
                }
                const div = document.createElement('div');
                div.className = "flex items-center group";
                div.dataset.chanId = doc.id;
                const btn = document.createElement('button');
                btn.className = `flex-grow text-left px-3 py-2 rounded text-sm font-medium transition flex items-center justify-between gap-1 ${currentChannelId === doc.id ? 'bg-indigo-50 text-indigo-700 font-bold' : 'text-gray-600 hover:bg-gray-100'}`;
                const nameSpan = document.createElement('span');
                nameSpan.textContent = `# ${data.name}`;
                const badgeSpan = document.createElement('span');
                badgeSpan.id = 'chan-badge-' + doc.id;
                badgeSpan.innerHTML = gtBadgeHtml(gtUnread[doc.id] || 0, !!gtMuted[doc.id]);
                btn.appendChild(nameSpan);
                btn.appendChild(badgeSpan);
                btn.addEventListener('click', () => selectChannel(doc.id, data.name));

                div.appendChild(btn);

                const muteBtn = document.createElement('button');
                muteBtn.className = "text-gray-300 hover:text-indigo-600 px-1 text-xs transition";
                muteBtn.title = gtMuted[doc.id] ? 'ミュートを解除' : 'このチャンネルをミュート';
                muteBtn.setAttribute('aria-label', muteBtn.title);
                muteBtn.innerHTML = gtMuted[doc.id] ? '🔕' : '🔔';
                muteBtn.addEventListener('click', (e) => { e.stopPropagation(); gtToggleMute(doc.id); });
                div.appendChild(muteBtn);

                if (userData.role === 'teacher' || userData.role === 'school_admin') {
                    const editBtn = document.createElement('button');
                    editBtn.className = "opacity-0 group-hover:opacity-100 text-gray-400 hover:text-indigo-600 px-1 text-xs transition";
                    editBtn.title = 'チャンネル名を変更';
                    editBtn.setAttribute('aria-label', 'チャンネル名を変更');
                    editBtn.innerHTML = "✎";
                    editBtn.addEventListener('click', (e) => { e.stopPropagation(); editChannel(doc.id, data.name); });

                    const delBtn = document.createElement('button');
                    delBtn.className = "opacity-0 group-hover:opacity-100 text-gray-400 hover:text-red-600 px-1 text-xs transition";
                    delBtn.title = 'チャンネルを削除';
                    delBtn.setAttribute('aria-label', 'チャンネルを削除');
                    delBtn.innerHTML = "×";
                    delBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteChannel(doc.id, data.name); });

                    div.appendChild(editBtn);
                    div.appendChild(delBtn);
                }

                list.appendChild(div);
            });
            refreshChannelBadges(chanIds);

            if (pendingChannelSelect && chanIds.includes(pendingChannelSelect.chanId)) {
                const target = pendingChannelSelect;
                pendingChannelSelect = null;
                if (target.msgId) pendingJumpId = target.msgId;
                const docSnap = snap.docs.find(d => d.id === target.chanId);
                selectChannel(target.chanId, docSnap ? docSnap.data().name : '');
                return;
            }
            if (pendingChannelSelect && !snap.empty) {
                pendingChannelSelect = null;
                pendingJumpId = null;
                showDialog('リンク先のチャンネルを開けませんでした。削除されているか、参加していないチャンネルの可能性があります。一覧から開き直してください。');
            }

            if (!currentChannelId && !snap.empty) {
                const first = snap.docs.find(d => !(d.metadata && d.metadata.hasPendingWrites));
                if (first) selectChannel(first.id, first.data().name);
            }
        }, err => {
            console.error(err);
            list.innerHTML = '<p class="text-xs text-red-500">チャンネルの読み込みに失敗しました。通信環境を確認して、一覧に戻って入り直してください。</p>';
        });
    };
    subscribeChannels(chanQuery, false);
}

async function gtToggleMute(chanId) {
    const nowMuted = !gtMuted[chanId];
    if (nowMuted) gtMuted[chanId] = true; else delete gtMuted[chanId];
    if (userData) {
        userData.gakutalkMuted = gtMuted;
        if (currentUser) gtWriteCache('profile', currentUser.uid, userData);
    }
    await gtUpdateMyPref('gakutalkMuted.' + chanId, nowMuted ? true : firebase.firestore.FieldValue.delete());
    const badgeEl = document.getElementById('chan-badge-' + chanId);
    if (badgeEl) badgeEl.innerHTML = gtBadgeHtml(gtUnread[chanId] || 0, nowMuted);
    gtUpdateTitleBadge();
    if (currentGroupId && !isDmMode) loadChannels(currentGroupId);
}

async function createDefaultChannel(groupId) {
    let schoolId = gtEffectiveSchoolId(userData);
    try {
        const classDoc = await db.collection('classes').doc(groupId).get();
        if (classDoc.exists && classDoc.data().schoolId) schoolId = classDoc.data().schoolId;
    } catch (e) {
        console.warn('クラス文書からの schoolId 取得に失敗したため、実効 schoolId を使用します:', e);
    }
    try {
        return await db.collection('channels').add({
            classId: groupId,
            schoolId: schoolId,
            tenantId: userData.tenantId,
            name: "一般",
            createdBy: currentUser.uid,
            memberUids: [],
            memberNames: {},
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        console.error('既定チャンネルの自動作成に失敗しました:', e);
        return null;
    }
}

async function createNewChannel() {
    const name = (await showInputDialog("チャンネル名を入力してください（100文字以内）", { title: 'チャンネルの作成', placeholder: '例: 連絡事項', okText: '作成', maxLength: 100, required: true, requiredMessage: 'チャンネル名を入力してください。' }) || '').trim();
    if (!name) return;
    try {
        await db.collection('channels').add({
            classId: currentGroupId,
            schoolId: userData.schoolId,
            tenantId: userData.tenantId,
            name: name,
            createdBy: currentUser.uid,
            memberUids: [],
            memberNames: {},
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        await showDialog("作成に失敗しました: " + e.message);
    }
}

async function editChannel(id, oldName) {
    const name = (await showInputDialog("チャンネル名を変更（100文字以内）", { title: 'チャンネル名の変更', defaultValue: oldName, okText: '変更', maxLength: 100, required: true, requiredMessage: 'チャンネル名を入力してください。' }) || '').trim();
    if (!name || name === oldName) return;
    try {
        await db.collection('channels').doc(id).update({ name: name });
    } catch (e) {
        await showDialog("変更に失敗しました: " + e.message);
    }
}

async function deleteChannel(id, name) {
    const chanName = gtShortName(name || gtChannelNames[id], 'このチャンネル');
    if (!(await showConfirm(`チャンネル「#${chanName}」を削除しますか？メッセージも全て削除され、元に戻せません。`, { danger: true, okText: `「#${chanName}」を削除` }))) return;
    try {
        const msgsRef = db.collection('channels').doc(id).collection('messages');
        while (true) {
            const snap = await msgsRef.limit(400).get();
            if (snap.empty) break;
            const batch = db.batch();
            snap.forEach(d => batch.delete(d.ref));
            await batch.commit();
            if (snap.size < 400) break;
        }
        await db.collection('channels').doc(id).delete();
        if (currentChannelId === id) currentChannelId = null;
    } catch (e) {
        console.error(e);
        await showDialog('チャンネルの削除に失敗しました。一部のメッセージだけ先に削除されている可能性があります。ページを再読み込みして状態を確認し、残っていればもう一度削除してください。');
    }
}

function selectChannel(chanId, chanName) {
    gtResetAnnounceFilter();
    gtSaveDraft();
    gtClearTyping();
    if (msgUnsubscribe) msgUnsubscribe();
    if (readsUnsubscribe) readsUnsubscribe();
    if (typingInterval) { clearInterval(typingInterval); typingInterval = null; }

    currentChannelId = chanId;
    currentMessages = [];
    replyTarget = null;
    gtUpdateReplyBanner();
    msgLimit = pendingJumpId ? 500 : 100;
    document.getElementById('current-channel-name').textContent = isDmMode ? chanName : `# ${chanName}`;
    gtUpdateSendTarget(chanName);

    const topicEl = document.getElementById('channel-topic');
    topicEl.textContent = isDmMode ? 'ダイレクトメッセージ' : (gtChannelTopics[chanId] || '（説明はありません）');
    topicEl.title = (!isDmMode && gtCanModerate()) ? 'クリックで説明を編集' : (gtChannelTopics[chanId] || '');

    const receiptsBtn = document.getElementById('btn-read-receipts');
    if (gtIsStaffRole(userData.role) || isDmMode) receiptsBtn.classList.remove('hidden'); else receiptsBtn.classList.add('hidden');
    const announceWrap = document.getElementById('announce-wrap');
    if (!isDmMode && (gtIsStaffRole(userData.role) || userData.role === 'super_admin')) {
        announceWrap.classList.remove('hidden');
        announceWrap.classList.add('flex');
    } else {
        announceWrap.classList.add('hidden');
        announceWrap.classList.remove('flex');
    }

    gtUpdateMemberButton();

    document.querySelectorAll('#channel-list [data-chan-id]').forEach(div => {
        const btn = div.querySelector('button');
        if (!btn) return;
        const active = div.dataset.chanId === chanId;
        btn.className = `flex-grow text-left px-3 py-2 rounded text-sm font-medium transition flex items-center justify-between gap-1 ${active ? 'bg-indigo-50 text-indigo-700 font-bold' : 'text-gray-600 hover:bg-gray-100'}`;
    });

    const input = document.getElementById('msg-input');
    input.value = gtLoadDraft(chanId);
    gtAutoGrowComposer();
    gtUpdateDmComposerState();

    loadMessages(chanId);
    subscribeReads(chanId);
    gtMarkRead(true);
    typingInterval = setInterval(renderTyping, 10000);
}

function gtMarkRead(force) {
    if (!currentChannelId || !currentUser) return;
    const now = Date.now();
    if (!force && now - lastMarkReadAt < 10000) return;
    lastMarkReadAt = now;
    const chanId = currentChannelId;
    gtReadsRef(chanId).set({
        lastReadAt: firebase.firestore.FieldValue.serverTimestamp(),
        userName: userData.name,
        role: userData.role
    }, { merge: true }).then(() => {
        gtUnread[chanId] = 0;
        gtUnreadCheckedAt[chanId] = Date.now();
        const badgeEl = document.getElementById('chan-badge-' + chanId);
        if (badgeEl) badgeEl.innerHTML = '';
        const dmBadgeEl = document.getElementById('dm-badge-' + chanId);
        if (dmBadgeEl) dmBadgeEl.innerHTML = '';
        gtSaveUnreadCache();
        gtUpdateTitleBadge();
    }).catch(e => console.warn('既読の保存に失敗しました:', e));
}

function subscribeReads(chanId) {
    gtChannelReads = {};
    readsUnsubscribe = db.collection('channels').doc(chanId).collection('reads')
        .onSnapshot(snap => {
            gtChannelReads = {};
            snap.forEach(d => {
                gtChannelReads[d.id] = d.data();
                const r = d.data();
                if (r.userName) gtMembers[d.id] = { name: r.userName, role: r.role || '' };
                if (r.role) gtDmPartnerRoles[d.id] = r.role;
            });
            gtUpdateDmComposerState();
            renderTyping();
            const panel = document.getElementById('side-panel');
            if (panel && !panel.classList.contains('hidden') && panel.dataset.mode === 'receipts') renderReceipts();
        }, err => {
            console.warn('既読情報の読み込みに失敗しました:', err);
        });
}

function gtPingTyping() {
    if (!currentChannelId || !currentUser) return;
    const now = Date.now();
    if (now - lastTypingSentAt > 15000) {
        lastTypingSentAt = now;
        gtReadsRef(currentChannelId).set({
            typingAt: firebase.firestore.FieldValue.serverTimestamp(),
            userName: userData.name,
            role: userData.role
        }, { merge: true }).catch(e => console.warn('入力中表示の更新に失敗しました:', e));
    }
    if (typingIdleTimer) clearTimeout(typingIdleTimer);
    typingIdleTimer = setTimeout(gtClearTyping, 3000);
}

function gtClearTyping() {
    if (typingIdleTimer) { clearTimeout(typingIdleTimer); typingIdleTimer = null; }
    if (!currentChannelId || !currentUser || !lastTypingSentAt) return;
    lastTypingSentAt = 0;
    gtReadsRef(currentChannelId).set({ typingAt: null }, { merge: true })
        .catch(e => console.warn('入力中表示の消去に失敗しました:', e));
}

function renderTyping() {
    const bar = document.getElementById('typing-bar');
    if (!bar) return;
    const now = Date.now();
    const names = [];
    Object.keys(gtChannelReads).forEach(uid => {
        if (uid === currentUser.uid) return;
        const r = gtChannelReads[uid];
        if (r.typingAt && typeof r.typingAt.toMillis === 'function' && now - r.typingAt.toMillis() < 40000) {
            names.push(r.userName || 'メンバー');
        }
    });
    if (names.length > 0) {
        bar.textContent = names.join('、') + ' さんが入力中…';
        bar.classList.remove('hidden');
    } else {
        bar.classList.add('hidden');
    }
}

function loadMessages(chanId) {
    if (msgUnsubscribe) msgUnsubscribe();
    msgFirstSnapshot = true;

    const container = document.getElementById('chat-messages');
    container.innerHTML = '<p class="text-center py-10 text-gray-400">メッセージを読み込み中...</p>';

    msgUnsubscribe = db.collection('channels').doc(chanId).collection('messages')
        .orderBy('createdAt', 'asc')
        .limitToLast(msgLimit)
        .onSnapshot(snap => {
            currentMessages = [];
            snap.forEach(doc => {
                const data = doc.data();
                currentMessages.push({ id: doc.id, data: data });
                if (data.senderId && data.senderName) {
                    gtMembers[data.senderId] = { name: data.senderName, role: gtMembers[data.senderId] ? gtMembers[data.senderId].role : '' };
                }
            });
            if (!msgFirstSnapshot && snap.docChanges) {
                snap.docChanges().forEach(change => {
                    if (change.type !== 'added') return;
                    const d = change.doc.data();
                    if (d.senderId !== currentUser.uid && d.mentions && d.mentions.includes(currentUser.uid) && !gtMuted[chanId]) {
                        gtNotifyMention(d);
                    }
                });
            }
            msgFirstSnapshot = false;
            renderMessages();
            if (currentMessages.length > 0) gtMarkRead(false);
        }, err => {
            console.error(err);
            container.innerHTML = '<p class="text-center py-10 text-red-500">メッセージの読み込みに失敗しました。通信環境を確認して、チャンネルを選び直してください。直らない場合はページを再読み込みしてください。</p>';
        });
}

function renderMessages() {
    const container = document.getElementById('chat-messages');
    const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 140;
    const hadMessages = container.querySelector('.gt-msg') !== null;

    const filtered = announceOnly ? currentMessages.filter(m => m.data.announce === true) : currentMessages;

    container.innerHTML = '';
    if (filtered.length === 0) {
        container.innerHTML = `<p class="text-center py-10 text-gray-400">${announceOnly ? 'お知らせはありません（お知らせのみ表示中です。上の「解除してすべて表示」で全件に戻ります）' : 'メッセージがありません'}</p>`;
        renderPinnedBar();
        return;
    }

    filtered.forEach(({ id, data }) => {
        container.appendChild(buildMessageElement(id, data));
    });
    renderPinnedBar();

    if (pendingJumpId) {
        const el = document.getElementById('msg-' + pendingJumpId);
        if (el) {
            el.scrollIntoView({ block: 'center' });
            el.classList.remove('gt-highlight');
            void el.offsetWidth;
            el.classList.add('gt-highlight');
            pendingJumpId = null;
            return;
        }
    }
    if (wasNearBottom || !hadMessages) {
        container.scrollTop = container.scrollHeight;
    }
}

function gtFormatTextHtml(data) {
    let html = escapeHtml(data.text || '');
    const codeSpans = [];
    html = html.replace(/`([^`\n]+)`/g, (m, p1) => { codeSpans.push(p1); return '\u0001' + (codeSpans.length - 1) + '\u0002'; });
    html = html.replace(/https:(?:&#x2F;){2}[^\s<]+/g, u =>
        '<a href="' + u + '" target="_blank" rel="noopener noreferrer" class="underline break-all">' + u + '</a>');
    html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    html = html.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    html = html.replace(/^- /gm, '・ ');
    if (data.mentions && data.mentionNames) {
        data.mentions.forEach(uid => {
            const name = data.mentionNames[uid];
            if (!name) return;
            const pattern = '@' + escapeHtml(name);
            html = html.split(pattern).join('<span class="gt-mention">' + pattern + '</span>');
        });
    }
    html = html.replace(/\u0001(\d+)\u0002/g, (m, i) => '<code class="bg-black bg-opacity-10 rounded px-1">' + codeSpans[Number(i)] + '</code>');
    return html;
}

let gtEditingId = null;

function buildMessageElement(id, data) {
    const isMe = data.senderId === currentUser.uid;
    const isAnnounce = data.announce === true;
    const mentionMe = !!(data.mentions && data.mentions.includes(currentUser.uid));

    const outer = document.createElement('div');
    outer.id = 'msg-' + id;
    outer.className = `gt-msg flex ${isAnnounce ? 'justify-center' : (isMe ? 'justify-end' : 'justify-start')}`;

    const time = data.createdAt ? data.createdAt.toDate().toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) : '';

    const wrapper = document.createElement('div');
    if (isAnnounce) {
        wrapper.className = "w-full bg-amber-50 border border-amber-300 rounded-xl p-3 shadow-sm relative";
    } else {
        wrapper.className = `max-w-xs md:max-w-md ${isMe ? 'bg-indigo-600 text-white rounded-l-xl rounded-tr-xl' : 'bg-white border text-gray-800 rounded-r-xl rounded-tl-xl'} p-3 shadow-sm relative ${mentionMe ? 'gt-mention-me' : ''}`;
    }

    if (isAnnounce) {
        const label = document.createElement('p');
        label.className = "text-xs font-bold text-amber-600 mb-1";
        label.textContent = '📢 お知らせ';
        wrapper.appendChild(label);
    }
    if (data.pinned) {
        const pin = document.createElement('p');
        pin.className = `text-xs font-bold mb-1 ${isMe && !isAnnounce ? 'text-indigo-200' : 'text-yellow-600'}`;
        pin.textContent = '📌 ピン留め';
        wrapper.appendChild(pin);
    }
    if (!isMe || isAnnounce) {
        const name = document.createElement('p');
        name.className = "text-xs font-bold text-indigo-600 mb-1";
        name.textContent = data.senderName || '';
        wrapper.appendChild(name);
    }

    if (data.replyTo) {
        const quote = document.createElement('div');
        quote.className = `rounded-lg px-2 py-1 mb-2 text-xs cursor-pointer ${isMe && !isAnnounce ? 'bg-white bg-opacity-20' : 'bg-gray-100'}`;
        quote.innerHTML = `<span class="font-bold">${escapeHtml(data.replyTo.senderName || '')}</span><br>${escapeHtml(gtExcerpt(data.replyTo.text || '', 80))}`;
        quote.title = 'クリックで元のメッセージへ移動';
        quote.addEventListener('click', () => jumpToMessage(data.replyTo.id));
        wrapper.appendChild(quote);
    }

    if (gtEditingId === id) {
        const ta = document.createElement('textarea');
        ta.className = "w-full text-sm text-gray-800 border rounded-lg p-2";
        ta.rows = 3;
        ta.maxLength = 4000;
        ta.value = data.text || '';
        ta.id = 'edit-area-' + id;
        wrapper.appendChild(ta);
        const row = document.createElement('div');
        row.className = "flex gap-2 mt-2";
        const saveBtn = document.createElement('button');
        saveBtn.className = "text-xs bg-indigo-600 text-white rounded-lg px-3 py-1 font-bold";
        saveBtn.textContent = '保存';
        saveBtn.addEventListener('click', () => gtSaveEdit(id));
        const cancelBtn = document.createElement('button');
        cancelBtn.className = "text-xs border rounded-lg px-3 py-1 text-gray-500 bg-white";
        cancelBtn.textContent = 'キャンセル';
        cancelBtn.addEventListener('click', () => { gtEditingId = null; renderMessages(); });
        row.appendChild(saveBtn);
        row.appendChild(cancelBtn);
        wrapper.appendChild(row);
    } else if (data.type === 'poll') {
        wrapper.appendChild(buildPollElement(id, data));
    } else if (data.audioData) {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.preload = 'metadata';
        const mime = /^audio\/[a-z0-9.+-]+$/i.test(data.audioMime || '') ? data.audioMime : 'audio/webm';
        audio.src = 'data:' + mime + ';base64,' + data.audioData;
        audio.className = "w-56 max-w-full";
        wrapper.appendChild(audio);
        const dur = document.createElement('p');
        dur.className = `text-xs mt-1 ${isMe && !isAnnounce ? 'text-indigo-200' : 'text-gray-400'}`;
        dur.textContent = '音声メッセージ' + (data.audioDuration ? `（${Math.round(data.audioDuration)}秒）` : '');
        wrapper.appendChild(dur);
        if (data.text) {
            const msgBody = document.createElement('p');
            msgBody.className = "text-sm whitespace-pre-wrap mt-1";
            msgBody.innerHTML = gtFormatTextHtml(data);
            wrapper.appendChild(msgBody);
        }
    } else {
        const msgBody = document.createElement('p');
        msgBody.className = "text-sm whitespace-pre-wrap";
        msgBody.innerHTML = gtFormatTextHtml(data);
        wrapper.appendChild(msgBody);
    }

    const reactions = data.reactions || {};
    const activeEmojis = GT_REACTION_EMOJIS.filter(e => Array.isArray(reactions[e]) && reactions[e].length > 0);
    if (activeEmojis.length > 0) {
        const row = document.createElement('div');
        row.className = "flex flex-wrap gap-1 mt-2";
        activeEmojis.forEach(emoji => {
            const uids = reactions[emoji];
            const chip = document.createElement('button');
            chip.className = 'gt-reaction-chip' + (uids.includes(currentUser.uid) ? ' mine' : '');
            chip.textContent = `${emoji} ${uids.length}`;
            chip.addEventListener('click', () => gtToggleReaction(id, emoji));
            row.appendChild(chip);
        });
        wrapper.appendChild(row);
    }

    const timeEl = document.createElement('p');
    timeEl.className = `text-right text-xs mt-1 ${isMe && !isAnnounce ? 'text-indigo-200' : 'text-gray-400'}`;
    timeEl.textContent = (data.editedAt ? '（編集済み） ' : '') + time;
    wrapper.appendChild(timeEl);

    const actions = document.createElement('div');
    actions.className = "gt-msg-actions flex flex-wrap gap-1 mt-1";
    const addAction = (label, fn) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.addEventListener('click', (e) => { e.stopPropagation(); fn(e); });
        actions.appendChild(b);
    };
    addAction('返信', () => gtStartReply(id, data));
    addAction('リアクション', (e) => gtShowReactionPopup(id, e.currentTarget));
    const bmKey = currentChannelId + '_' + id;
    addAction(gtBookmarks[bmKey] ? '保存済み' : '保存', () => gtToggleBookmark(id, data));
    addAction('リンク', () => gtCopyMessageLink(id));
    if (isMe && data.type !== 'poll' && !data.audioData) {
        addAction('編集', () => { gtEditingId = id; renderMessages(); });
    }
    if (gtCanModerate()) {
        addAction(data.pinned ? 'ピン解除' : 'ピン留め', () => gtTogglePin(id, data));
    }
    if (isMe || gtCanModerate()) {
        addAction('削除', () => gtDeleteMessage(id));
    }
    wrapper.appendChild(actions);

    outer.appendChild(wrapper);
    return outer;
}

function buildPollElement(id, data) {
    const box = document.createElement('div');
    const question = document.createElement('p');
    question.className = "text-sm whitespace-pre-wrap font-bold mb-2";
    question.innerHTML = gtFormatTextHtml(data);
    box.appendChild(question);

    const votes = (data.pollVotes && typeof data.pollVotes === 'object') ? data.pollVotes : {};
    const total = Object.keys(votes).length;
    const myVote = votes[currentUser.uid];
    (Array.isArray(data.pollOptions) ? data.pollOptions : []).forEach(opt => {
        const count = Object.values(votes).filter(v => v === opt.id).length;
        const pct = total > 0 ? Math.round(count * 100 / total) : 0;
        const btn = document.createElement('button');
        btn.className = "block w-full text-left mb-1.5 rounded-lg border overflow-hidden relative bg-white";
        btn.innerHTML = `
            <span class="gt-poll-bar absolute inset-y-0 left-0"></span>
            <span class="relative flex justify-between px-2 py-1.5 text-xs text-gray-800">
                <span>${myVote === opt.id ? '✓ ' : ''}${escapeHtml(opt.text)}</span>
                <span>${count}票 (${pct}%)</span>
            </span>`;
        btn.querySelector('.gt-poll-bar').style.width = pct + '%';
        btn.addEventListener('click', () => gtVote(id, opt.id));
        box.appendChild(btn);
    });
    const totalEl = document.createElement('p');
    totalEl.className = "text-xs text-gray-400";
    totalEl.textContent = `合計 ${total} 票`;
    box.appendChild(totalEl);
    return box;
}

async function gtVote(msgId, optId) {
    const msg = currentMessages.find(m => m.id === msgId);
    if (!msg) return;
    const votes = Object.assign({}, msg.data.pollVotes || {});
    if (votes[currentUser.uid] === optId) delete votes[currentUser.uid];
    else votes[currentUser.uid] = optId;
    try {
        await db.collection('channels').doc(currentChannelId).collection('messages').doc(msgId).update({ pollVotes: votes });
    } catch (e) {
        await showDialog('投票に失敗しました: ' + e.message);
    }
}

async function gtToggleReaction(msgId, emoji) {
    const msg = currentMessages.find(m => m.id === msgId);
    if (!msg) return;
    const reactions = JSON.parse(JSON.stringify(msg.data.reactions || {}));
    let arr = Array.isArray(reactions[emoji]) ? reactions[emoji] : [];
    if (arr.includes(currentUser.uid)) arr = arr.filter(u => u !== currentUser.uid);
    else arr.push(currentUser.uid);
    if (arr.length > 0) reactions[emoji] = arr; else delete reactions[emoji];
    try {
        await db.collection('channels').doc(currentChannelId).collection('messages').doc(msgId).update({ reactions: reactions });
    } catch (e) {
        await showDialog('リアクションに失敗しました: ' + e.message);
    }
}

let gtReactionPopup = null;
let gtReactionTargetId = null;
function gtShowReactionPopup(msgId, anchorEl) {
    gtCloseReactionPopup();
    gtReactionTargetId = msgId;
    const popup = document.createElement('div');
    popup.id = 'gt-reaction-popup';
    popup.className = "fixed bg-white border rounded-full shadow-lg px-2 py-1 flex gap-1 z-50";
    GT_REACTION_EMOJIS.forEach(emoji => {
        const b = document.createElement('button');
        b.className = "text-xl hover:scale-125 transition px-0.5";
        b.textContent = emoji;
        b.addEventListener('click', () => { gtToggleReaction(msgId, emoji); gtCloseReactionPopup(); });
        popup.appendChild(b);
    });
    document.body.appendChild(popup);
    const rect = anchorEl.getBoundingClientRect();
    popup.style.left = Math.max(8, rect.left) + 'px';
    popup.style.top = Math.max(8, rect.top - 48) + 'px';
    gtReactionPopup = popup;
    setTimeout(() => document.addEventListener('click', gtReactionOutsideClick), 0);
}
function gtReactionOutsideClick(e) {
    if (gtReactionPopup && !gtReactionPopup.contains(e.target)) gtCloseReactionPopup();
}
function gtCloseReactionPopup() {
    if (gtReactionPopup) { gtReactionPopup.remove(); gtReactionPopup = null; }
    document.removeEventListener('click', gtReactionOutsideClick);
}

function gtStartReply(id, data) {
    replyTarget = { id: id, senderName: data.senderName || '', text: data.text || (data.type === 'poll' ? '（投票）' : (data.audioData ? '（音声メッセージ）' : '')) };
    gtUpdateReplyBanner();
    document.getElementById('msg-input').focus();
}
function gtUpdateReplyBanner() {
    const banner = document.getElementById('reply-banner');
    if (!replyTarget) { banner.classList.add('hidden'); return; }
    document.getElementById('reply-banner-name').textContent = replyTarget.senderName + ' さんへの返信';
    document.getElementById('reply-banner-text').textContent = gtExcerpt(replyTarget.text, 100);
    banner.classList.remove('hidden');
}

async function gtTogglePin(msgId, data) {
    try {
        await db.collection('channels').doc(currentChannelId).collection('messages').doc(msgId)
            .update({ pinned: !(data.pinned === true) });
    } catch (e) {
        await showDialog('ピン留めの変更に失敗しました: ' + e.message);
    }
}

function renderPinnedBar() {
    const bar = document.getElementById('pinned-bar');
    const pinned = currentMessages.filter(m => m.data.pinned === true);
    if (pinned.length === 0) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
    bar.innerHTML = '';
    pinned.slice(-3).forEach(({ id, data }) => {
        const chip = document.createElement('button');
        chip.className = "text-xs bg-white border border-yellow-300 rounded-full px-3 py-1 truncate max-w-xs text-left hover:bg-yellow-100";
        chip.textContent = `📌 ${data.senderName || ''}: ${gtExcerpt(data.text || (data.type === 'poll' ? '投票' : '音声メッセージ'), 40)}`;
        chip.addEventListener('click', () => jumpToMessage(id));
        bar.appendChild(chip);
    });
    bar.classList.remove('hidden');
}

function jumpToMessage(msgId) {
    const el = document.getElementById('msg-' + msgId);
    if (el) {
        el.scrollIntoView({ block: 'center' });
        el.classList.remove('gt-highlight');
        void el.offsetWidth;
        el.classList.add('gt-highlight');
        return;
    }
    pendingJumpId = msgId;
    if (msgLimit < 500 && currentChannelId) {
        msgLimit = 500;
        loadMessages(currentChannelId);
    }
    setTimeout(() => { if (pendingJumpId === msgId) pendingJumpId = null; }, 8000);
}

async function gtToggleBookmark(msgId, data) {
    const key = currentChannelId + '_' + msgId;
    if (gtBookmarks[key]) {
        delete gtBookmarks[key];
        if (userData) userData.gakutalkBookmarks = gtBookmarks;
        await gtUpdateMyPref('gakutalkBookmarks', gtBookmarks);
    } else {
        gtBookmarks[key] = {
            channelId: currentChannelId,
            messageId: msgId,
            groupId: isDmMode ? null : currentGroupId,
            dm: isDmMode,
            groupName: document.getElementById('selected-group-name').textContent || '',
            channelName: gtChannelNames[currentChannelId] || '',
            senderName: data.senderName || '',
            text: gtExcerpt(data.text || (data.type === 'poll' ? '（投票）' : (data.audioData ? '（音声メッセージ）' : '')), 120),
            createdAtMs: gtMsgTimeMs(data),
            savedAtMs: Date.now()
        };
        if (userData) userData.gakutalkBookmarks = gtBookmarks;
        await gtUpdateMyPref('gakutalkBookmarks', gtBookmarks);
    }
    if (currentUser) gtWriteCache('profile', currentUser.uid, userData);
    renderMessages();
}

async function gtCopyMessageLink(msgId) {
    const base = window.location.origin + window.location.pathname;
    const url = isDmMode
        ? `${base}?dm=${encodeURIComponent(currentChannelId)}&message=${encodeURIComponent(msgId)}`
        : `${base}?group=${encodeURIComponent(currentGroupId)}&channel=${encodeURIComponent(currentChannelId)}&message=${encodeURIComponent(msgId)}`;
    try {
        await navigator.clipboard.writeText(url);
        showToast('メッセージへのリンクをコピーしました');
    } catch (e) {
        await showDialog('リンクは次のとおりです:\n' + url);
    }
}

async function gtSaveEdit(msgId) {
    const ta = document.getElementById('edit-area-' + msgId);
    if (!ta) return;
    const text = ta.value.trim();
    if (!text) { await showDialog('メッセージが空です'); return; }
    try {
        await db.collection('channels').doc(currentChannelId).collection('messages').doc(msgId)
            .update({ text: text, editedAt: firebase.firestore.FieldValue.serverTimestamp() });
        gtEditingId = null;
    } catch (e) {
        await showDialog('編集に失敗しました: ' + e.message);
    }
}

async function gtDeleteMessage(msgId) {
    const msg = currentMessages.find(m => m.id === msgId);
    const excerpt = gtShortName(msg && msg.data && (msg.data.text || (msg.data.poll && msg.data.poll.question)), 'このメッセージ');
    if (!(await showConfirm(`メッセージ「${excerpt}」を削除しますか？\n元に戻せません。`, { danger: true, okText: `「${excerpt}」を削除` }))) return;
    try {
        await db.collection('channels').doc(currentChannelId).collection('messages').doc(msgId).delete();
    } catch (e) {
        await showDialog('削除に失敗しました: ' + e.message);
    }
}

function gtCollectMentions(text) {
    const uids = [];
    const names = {};
    const addUid = (uid, name) => {
        if (uid && !uids.includes(uid)) { uids.push(uid); names[uid] = name; }
    };
    Object.keys(pendingMentions).forEach(name => {
        if (text.includes('@' + name)) addUid(pendingMentions[name], name);
    });
    Object.keys(gtMembers).forEach(uid => {
        const name = gtMembers[uid].name;
        if (name && text.includes('@' + name)) addUid(uid, name);
    });
    return { uids: uids, names: names };
}

async function sendMessage() {
    const input = document.getElementById('msg-input');
    const text = input.value.trim();
    if (!text || !currentChannelId) return;
    if (text.length > 4000) { await showDialog('メッセージは4000文字以内で入力してください'); return; }
    if (gtUpdateDmComposerState()) return;

    const chanId = currentChannelId;
    input.value = '';
    gtAutoGrowComposer();
    gtClearDraft(chanId);
    const sendBtn = document.getElementById('btn-send-message');
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '送信中...'; }
    try {
        const payload = {
            senderId: currentUser.uid,
            senderName: userData.name,
            text: text,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        };
        if (replyTarget) {
            payload.replyTo = { id: replyTarget.id, senderName: replyTarget.senderName, text: gtExcerpt(replyTarget.text, 80) };
        }
        const men = gtCollectMentions(text);
        if (men.uids.length > 0) { payload.mentions = men.uids; payload.mentionNames = men.names; }
        const announceToggle = document.getElementById('announce-toggle');
        if (announceToggle && announceToggle.checked && (gtIsStaffRole(userData.role) || userData.role === 'super_admin')) {
            payload.announce = true;
            announceToggle.checked = false;
        }
        await db.collection('channels').doc(chanId).collection('messages').add(payload);
        gtTouchMyDmIndex(chanId);
        replyTarget = null;
        gtUpdateReplyBanner();
        pendingMentions = {};
        gtClearTyping();
    } catch (e) {
        console.error(e);
        if (!input.value) input.value = text;
        if (await gtDmSendDeniedBySetting(e)) {
            await showDialog('学校の設定で、この会話への送信は停止中です');
        } else {
            await showDialog("送信に失敗しました: " + e.message);
        }
    } finally {
        if (sendBtn) { sendBtn.textContent = '送信'; }
        gtUpdateDmComposerState();
    }
}

async function gtSendPoll() {
    if (!currentChannelId) return;
    if (gtUpdateDmComposerState()) return;
    const question = document.getElementById('poll-question').value.trim();
    const options = Array.from(document.querySelectorAll('.poll-opt-input'))
        .map(i => i.value.trim()).filter(t => t.length > 0);
    if (!question) { await showDialog('質問を入力してください'); return; }
    if (options.length < 2) { await showDialog('選択肢を2つ以上入力してください'); return; }
    if (new Set(options).size !== options.length) { await showDialog('同じ選択肢が重複しています。選択肢を変えてください。'); return; }
    if (question.length > 200 || options.some(o => o.length > 100)) { await showDialog('質問は200文字以内、選択肢は100文字以内で入力してください'); return; }
    try {
        await db.collection('channels').doc(currentChannelId).collection('messages').add({
            senderId: currentUser.uid,
            senderName: userData.name,
            text: question,
            type: 'poll',
            pollOptions: options.map((t, i) => ({ id: 'o' + (i + 1), text: t })),
            pollVotes: {},
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        gtTouchMyDmIndex(currentChannelId);
        document.getElementById('poll-panel').classList.add('hidden');
        document.getElementById('poll-question').value = '';
        document.getElementById('poll-options').innerHTML = '';
        gtInitPollOptions();
    } catch (e) {
        if (await gtDmSendDeniedBySetting(e)) {
            await showDialog('学校の設定で、この会話への送信は停止中です');
        } else {
            await showDialog('投票の送信に失敗しました: ' + e.message);
        }
    }
}

function gtInitPollOptions() {
    const box = document.getElementById('poll-options');
    if (!box || box.children.length > 0) return;
    for (let i = 0; i < 2; i++) gtAddPollOption();
}
function gtAddPollOption() {
    const box = document.getElementById('poll-options');
    if (box.children.length >= 6) { showToast('選択肢は6つまでです'); return; }
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'poll-opt-input w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';
    input.placeholder = '選択肢';
    input.maxLength = 100;
    box.appendChild(input);
}

let gtRecorder = null;
let gtRecChunks = [];
let gtRecStream = null;
let gtRecMime = '';
let gtRecStartedAt = 0;
let gtRecTimer = null;
let gtRecSend = false;

async function gtStartRecording() {
    if (gtRecorder) return;
    if (gtUpdateDmComposerState()) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
        await showDialog('このブラウザでは音声の録音ができません。別のブラウザでお試しください。');
        return;
    }
    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
        await showDialog('マイクの使用が許可されませんでした。ブラウザのアドレスバー付近の設定で、このサイトのマイクを許可してからお試しください。');
        return;
    }
    gtRecStream = stream;
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    gtRecMime = candidates.find(m => { try { return MediaRecorder.isTypeSupported(m); } catch (e) { return false; } }) || '';
    gtRecChunks = [];
    gtRecorder = new MediaRecorder(stream, gtRecMime ? { mimeType: gtRecMime } : undefined);
    gtRecorder.addEventListener('dataavailable', (e) => { if (e.data && e.data.size > 0) gtRecChunks.push(e.data); });
    gtRecorder.addEventListener('stop', gtOnRecordingStop);
    gtRecSend = false;
    gtRecStartedAt = Date.now();
    gtRecorder.start(250);
    document.getElementById('recording-bar').classList.remove('hidden');
    document.getElementById('recording-time').textContent = '0:00';
    gtRecTimer = setInterval(() => {
        const sec = Math.floor((Date.now() - gtRecStartedAt) / 1000);
        document.getElementById('recording-time').textContent = '0:' + String(sec).padStart(2, '0');
        if (sec >= 30) { gtRecSend = true; gtStopRecording(); }
    }, 250);
}

function gtStopRecording() {
    if (gtRecTimer) { clearInterval(gtRecTimer); gtRecTimer = null; }
    if (gtRecorder && gtRecorder.state !== 'inactive') gtRecorder.stop();
    gtRecorder = null;
    document.getElementById('recording-bar').classList.add('hidden');
}

async function gtOnRecordingStop() {
    const durationSec = (Date.now() - gtRecStartedAt) / 1000;
    if (gtRecStream) { gtRecStream.getTracks().forEach(t => t.stop()); gtRecStream = null; }
    const shouldSend = gtRecSend;
    gtRecSend = false;
    if (!shouldSend || !currentChannelId) return;
    if (gtStudentDmSendBlocked()) { gtUpdateDmComposerState(); return; }
    const blob = new Blob(gtRecChunks, { type: gtRecMime || 'audio/webm' });
    gtRecChunks = [];
    if (blob.size === 0) { await showDialog('録音データが空でした'); return; }
    if (blob.size > 500 * 1024) {
        await showDialog('音声が大きすぎて送信できませんでした（録音環境のビットレートが高いようです）');
        return;
    }
    const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.addEventListener('load', () => resolve(reader.result));
        reader.addEventListener('error', reject);
        reader.readAsDataURL(blob);
    });
    const base64 = String(dataUrl).split(',')[1] || '';
    if (base64.length > 700000) {
        await showDialog('音声データが上限を超えたため送信できませんでした');
        return;
    }
    try {
        await db.collection('channels').doc(currentChannelId).collection('messages').add({
            senderId: currentUser.uid,
            senderName: userData.name,
            text: '',
            audioData: base64,
            audioMime: (blob.type || 'audio/webm').split(';')[0],
            audioDuration: Math.round(durationSec),
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        gtTouchMyDmIndex(currentChannelId);
    } catch (e) {
        if (await gtDmSendDeniedBySetting(e)) {
            await showDialog('学校の設定で、この会話への送信は停止中です');
        } else {
            await showDialog('音声メッセージの送信に失敗しました: ' + e.message);
        }
    }
}

function gtDraftKey(chanId) { return 'gtdraft:' + (currentUser ? currentUser.uid : '') + ':' + chanId; }
const GT_DRAFT_MAX_LENGTH = 4000;
const GT_DRAFT_TTL_MS = 7 * 24 * 3600 * 1000;
// 下書きは平文で端末に残さない。鍵が取れない場合は保存しない（入力中の内容は画面に残る）。
function gtSaveDraft() {
    if (!currentChannelId || !currentUser || !gtIsValidId(currentChannelId)) return;
    const input = document.getElementById('msg-input');
    if (!input) return;
    const key = gtDraftKey(currentChannelId);
    try {
        if (!input.value) { localStorage.removeItem(key); return; }
        if (!window.FieldCrypto) return;
        const savedAt = Date.now();
        const enc = window.FieldCrypto.encryptLocalDraft(currentUser.uid, key, {
            text: String(input.value).slice(0, GT_DRAFT_MAX_LENGTH), savedAt: savedAt
        });
        localStorage.setItem(key, JSON.stringify({ v: 2, uid: currentUser.uid, savedAt: savedAt, enc: enc }));
    } catch (e) { }
}
function gtLoadDraft(chanId) {
    if (!gtIsValidId(chanId) || !currentUser) return '';
    const key = gtDraftKey(chanId);
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return '';
        let v = null;
        try { v = JSON.parse(raw); } catch (e) { v = null; }
        if (!v || v.v !== 2 || typeof v.enc !== 'string' || v.uid !== currentUser.uid
                || typeof v.savedAt !== 'number' || Date.now() - v.savedAt > GT_DRAFT_TTL_MS) {
            // 旧形式の平文下書き・期限切れは残さず消す。
            try { localStorage.removeItem(key); } catch (e) { }
            return '';
        }
        if (!window.FieldCrypto) return '';
        const value = window.FieldCrypto.decryptLocalDraft(currentUser.uid, key, v.enc);
        if (!value || typeof value.text !== 'string') return '';
        if (typeof value.savedAt === 'number' && Date.now() - value.savedAt > GT_DRAFT_TTL_MS) {
            try { localStorage.removeItem(key); } catch (e) { }
            return '';
        }
        return value.text.slice(0, GT_DRAFT_MAX_LENGTH);
    } catch (e) { return ''; }
}
function gtSweepLegacyPlaintextDrafts() {
    try {
        const remove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key || key.indexOf('gtdraft:') !== 0) continue;
            let v = null;
            try { v = JSON.parse(localStorage.getItem(key)); } catch (e) { v = null; }
            if (!v || v.v !== 2 || typeof v.enc !== 'string'
                    || typeof v.savedAt !== 'number'
                    || Date.now() - v.savedAt > GT_DRAFT_TTL_MS) remove.push(key);
        }
        remove.forEach(key => { try { localStorage.removeItem(key); } catch (e) { } });
    } catch (e) { }
}
function gtClearDraft(chanId) {
    if (!gtIsValidId(chanId)) return;
    try { localStorage.removeItem(gtDraftKey(chanId)); } catch (e) { }
}

async function gtRunSearch() {
    const kw = document.getElementById('search-input').value.trim();
    const box = document.getElementById('search-results');
    if (!kw || !currentChannelId) return;
    box.innerHTML = '<p class="text-xs text-gray-400 py-2">検索中...</p>';
    try {
        const merged = {};
        currentMessages.forEach(m => { merged[m.id] = m; });
        const snap = await db.collection('channels').doc(currentChannelId).collection('messages')
            .orderBy('createdAt', 'desc').limit(500).get();
        snap.forEach(d => { if (!merged[d.id]) merged[d.id] = { id: d.id, data: d.data() }; });
        const hits = Object.values(merged)
            .filter(m => (m.data.text || '').includes(kw))
            .sort((a, b) => gtMsgTimeMs(a.data) - gtMsgTimeMs(b.data));
        box.innerHTML = '';
        if (hits.length === 0) {
            box.innerHTML = '<p class="text-xs text-gray-400 py-2">見つかりませんでした。言葉を変えてお試しください（検索対象は最近のメッセージです）。</p>';
            return;
        }
        const escKw = escapeHtml(kw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const kwRe = new RegExp('(' + escKw + ')', 'gi');
        hits.slice(0, 50).forEach(({ id, data }) => {
            const time = data.createdAt ? data.createdAt.toDate().toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
            const excerptHtml = escapeHtml(gtExcerpt(data.text || '', 140)).replace(kwRe, '<mark>$1</mark>');
            const row = document.createElement('button');
            row.className = "w-full text-left py-2 px-1 hover:bg-indigo-50 rounded";
            row.innerHTML = `<p class="text-xs text-gray-400">${escapeHtml(data.senderName || '')} ・ ${escapeHtml(time)}</p><p class="text-sm text-gray-700">${excerptHtml}</p>`;
            row.addEventListener('click', () => jumpToMessage(id));
            box.appendChild(row);
        });
        if (hits.length > 50) {
            const note = document.createElement('p');
            note.className = "text-xs text-gray-400 py-1";
            note.textContent = `他 ${hits.length - 50} 件（古い順に 50 件まで表示しています。言葉を絞ると見つけやすくなります）`;
            box.appendChild(note);
        }
    } catch (e) {
        console.error(e);
        box.innerHTML = '<p class="text-xs text-red-500 py-2">検索に失敗しました。通信環境を確認して、もう一度お試しください。</p>';
    }
}

function gtOpenSidePanel(title, mode) {
    const panel = document.getElementById('side-panel');
    document.getElementById('side-panel-title').textContent = title;
    panel.dataset.mode = mode;
    panel.classList.remove('hidden');
    document.body.classList.add('gt-panel-open');
}
function gtCloseSidePanel() {
    const panel = document.getElementById('side-panel');
    if (panel) panel.classList.add('hidden');
    document.body.classList.remove('gt-panel-open');
}

function renderBookmarksPanel() {
    gtOpenSidePanel('ブックマーク', 'bookmarks');
    const body = document.getElementById('side-panel-body');
    body.innerHTML = '';
    const items = Object.values(gtBookmarks).sort((a, b) => (b.savedAtMs || 0) - (a.savedAtMs || 0));
    if (items.length === 0) {
        body.innerHTML = '<p class="text-sm text-gray-400">保存したメッセージはありません。メッセージの「保存」から追加できます。</p>';
        return;
    }
    items.forEach(bm => {
        const key = bm.channelId + '_' + bm.messageId;
        const row = document.createElement('div');
        row.className = "border rounded-xl p-3 hover:border-indigo-300 cursor-pointer";
        row.setAttribute('role', 'button');
        row.setAttribute('tabindex', '0');
        row.setAttribute('aria-label', '保存したメッセージを開く');
        const context = bm.dm ? 'DM' : `${bm.groupName || ''} / #${bm.channelName || ''}`;
        row.innerHTML = `
            <div class="flex justify-between items-start gap-2">
                <p class="text-xs font-bold text-indigo-600">${escapeHtml(bm.senderName || '')}</p>
                <button class="text-gray-300 hover:text-red-500 text-sm leading-none" title="ブックマークを削除" aria-label="ブックマークを削除">×</button>
            </div>
            <p class="text-sm text-gray-700 mt-1">${escapeHtml(bm.text || '')}</p>
            <p class="text-xs text-gray-400 mt-1">${escapeHtml(context)}</p>`;
        row.querySelector('button').addEventListener('click', async (e) => {
            e.stopPropagation();
            delete gtBookmarks[key];
            if (userData) userData.gakutalkBookmarks = gtBookmarks;
            await gtUpdateMyPref('gakutalkBookmarks', gtBookmarks);
            renderBookmarksPanel();
            if (currentChannelId) renderMessages();
        });
        row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); } });
        row.addEventListener('click', async () => {
            gtCloseSidePanel();
            pendingJumpId = bm.messageId;
            if (bm.dm) {
                if (!gtDmChannels[bm.channelId]) {
                    try {
                        const d = await db.collection('channels').doc(bm.channelId).get();
                        if (d.exists) gtDmChannels[bm.channelId] = d.data();
                    } catch (e) { console.warn('ブックマーク先 DM の取得に失敗しました:', e); }
                }
                if (gtDmChannels[bm.channelId]) enterDm(bm.channelId);
                else showDialog('保存したメッセージの会話を開けませんでした。削除されている可能性があります。');
            } else if (bm.groupId) {
                pendingChannelSelect = { chanId: bm.channelId, msgId: bm.messageId };
                const g = gtLastGroups.find(x => x.id === bm.groupId);
                enterGroup(bm.groupId, bm.groupName || (g ? g.name : 'グループ'));
            } else if (gtInvitedChannels[bm.channelId]) {
                enterInvitedChannel(bm.channelId);
            }
        });
        body.appendChild(row);
    });
}

function renderReceipts() {
    const body = document.getElementById('side-panel-body');
    if (!body) return;
    const latestMs = currentMessages.length > 0 ? gtMsgTimeMs(currentMessages[currentMessages.length - 1].data) : 0;
    const roster = {};
    Object.keys(gtChannelReads).forEach(uid => {
        const r = gtChannelReads[uid];
        roster[uid] = { name: r.userName || 'メンバー', lastReadAt: r.lastReadAt ? gtMsgTimeMs(r) : 0, hasDoc: true };
    });
    if (isDmMode) {
        const data = gtDmChannels[currentChannelId];
        if (data && data.memberNames) {
            Object.keys(data.memberNames).forEach(uid => {
                if (!roster[uid]) roster[uid] = { name: data.memberNames[uid], lastReadAt: 0, hasDoc: false };
            });
        }
    } else if (gtIsStaffRole(userData.role)) {
        Object.keys(gtMembers).forEach(uid => {
            if (!roster[uid]) roster[uid] = { name: gtMembers[uid].name, lastReadAt: 0, hasDoc: false };
        });
    }
    if (currentUser && !roster[currentUser.uid]) {
        roster[currentUser.uid] = { name: userData.name, lastReadAt: Date.now(), hasDoc: true };
    }
    body.innerHTML = '';
    const head = document.createElement('p');
    head.className = "text-xs text-gray-400";
    head.textContent = latestMs > 0
        ? '最新メッセージ: ' + new Date(latestMs).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : 'このチャンネルにはまだメッセージがありません';
    body.appendChild(head);
    const rows = Object.values(roster).sort((a, b) => a.name < b.name ? -1 : 1);
    if (rows.length === 0) {
        body.innerHTML += '<p class="text-sm text-gray-400">メンバー情報がありません</p>';
        return;
    }
    rows.forEach(r => {
        let status, cls;
        if (latestMs === 0) { status = '—'; cls = 'text-gray-400'; }
        else if (r.hasDoc && r.lastReadAt >= latestMs) { status = '既読'; cls = 'text-green-600 font-bold'; }
        else if (r.hasDoc) { status = '未読あり'; cls = 'text-amber-600 font-bold'; }
        else { status = '未開封'; cls = 'text-gray-400'; }
        const timeStr = r.hasDoc && r.lastReadAt ? new Date(r.lastReadAt).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
        const row = document.createElement('div');
        row.className = "flex items-center justify-between border rounded-xl px-3 py-2";
        row.innerHTML = `<span class="text-sm font-medium text-gray-800">${escapeHtml(r.name)}</span><span class="text-xs ${cls}">${status}${timeStr ? ` ・ ${escapeHtml(timeStr)}` : ''}</span>`;
        body.appendChild(row);
    });
}

function gtCurrentChannelData() {
    return currentChannelId ? gtChannelsById[currentChannelId] : null;
}

async function gtFindInvitableUser(email, chanData) {
    const tenantId = (chanData && chanData.tenantId) || userData.tenantId;
    if (!tenantId) return null;
    const toTarget = snap => {
        if (!snap || snap.empty) return null;
        for (const d of snap.docs) {
            const u = d.data();
            if (u.tenantId !== tenantId) continue;
            if ((u.email || '').toLowerCase() !== email.toLowerCase()) continue;
            return { uid: d.id, name: u.name || u.displayName || 'メンバー', role: u.role || '' };
        }
        return null;
    };
    if (userData.role === 'teacher') {
        if (!userData.schoolId) return null;
        const base = () => db.collection('users')
            .where('tenantId', '==', tenantId)
            .where('schoolId', '==', userData.schoolId);
        const myClassIds = gtMyClassIds();
        const attempts = [
            () => base().where('role', '==', 'teacher'),
            () => base().where('role', '==', 'school_admin'),
            ...myClassIds.map(classId => () => base().where('role', '==', 'student').where('classId', '==', classId)),
            ...myClassIds.map(classId => () => base().where('role', '==', 'student').where('classIds', 'array-contains', classId))
        ];
        for (const makeQuery of attempts) {
            let snap = null;
            try {
                snap = await makeQuery().get();
            } catch (e) {
                console.warn('招待先の検索に失敗しました (次の形を試します):', e);
                continue;
            }
            const target = toTarget(snap);
            if (target) return target;
        }
        return null;
    }
    let q = db.collection('users').where('tenantId', '==', tenantId);
    if (userData.role === 'school_admin') {
        if (!userData.schoolId) return null;
        q = q.where('schoolId', '==', userData.schoolId);
    }
    const snap = await q.get();
    return toTarget(snap);
}

function gtOpenMembersPanel() {
    if (!currentChannelId || isDmMode) return;
    gtOpenSidePanel('チャンネルのメンバー', 'members');
    renderMembersPanel();
}

function renderMembersPanel(statusMsg) {
    const body = document.getElementById('side-panel-body');
    if (!body) return;
    const data = gtCurrentChannelData();
    body.innerHTML = '';
    if (!data) {
        body.innerHTML = '<p class="text-sm text-gray-400">チャンネル情報を読み込めませんでした。チャンネルを選び直してから開いてください。</p>';
        return;
    }
    const canInvite = gtCanInvite(data);
    const memberUids = Array.isArray(data.memberUids) ? data.memberUids : [];
    const memberNames = data.memberNames || {};

    if (statusMsg) {
        const p = document.createElement('p');
        p.className = "text-sm text-green-700 bg-green-50 border border-green-100 rounded-lg px-3 py-2";
        p.textContent = statusMsg;
        body.appendChild(p);
    }

    if (canInvite) {
        const box = document.createElement('div');
        box.className = "border rounded-xl p-3 space-y-2";
        const title = document.createElement('p');
        title.className = "text-sm font-bold text-gray-700";
        title.textContent = 'メンバーを招待';
        box.appendChild(title);
        const note = document.createElement('p');
        note.className = "text-xs text-gray-400";
        note.textContent = userData.role === 'teacher'
            ? '担当クラスの生徒と先生・学校管理者を、メールアドレスで招待できます。'
            : (userData.role === 'school_admin'
                ? '同じ学校に登録されているユーザーを、メールアドレスで招待できます（別クラスでも招待できます）。'
                : '同じテナントに登録されているユーザーを、メールアドレスで招待できます。');
        box.appendChild(note);
        const row = document.createElement('div');
        row.className = "flex gap-2";
        const input = document.createElement('input');
        input.type = 'email';
        input.maxLength = 254;
        input.setAttribute('aria-label', '招待する人のメールアドレス');
        input.placeholder = '招待する人のメールアドレス';
        input.className = "flex-grow border rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500";
        const btn = document.createElement('button');
        btn.className = "bg-indigo-600 text-white text-sm px-4 py-1.5 rounded-lg font-bold hover:bg-indigo-700 flex-shrink-0";
        btn.textContent = '招待';
        btn.addEventListener('click', () => gtInviteByEmail(input.value));
        row.appendChild(input);
        row.appendChild(btn);
        box.appendChild(row);
        body.appendChild(box);
    }

    const head = document.createElement('p');
    head.className = "text-xs font-bold text-gray-400 uppercase tracking-wider";
    head.textContent = '招待メンバー' + (memberUids.length > 0 ? ` (${memberUids.length})` : '');
    body.appendChild(head);
    if (memberUids.length === 0) {
        const p = document.createElement('p');
        p.className = "text-sm text-gray-400";
        p.textContent = '招待されたメンバーはまだいません。クラス所属のメンバーは通常どおり参加できます。';
        body.appendChild(p);
    }
    memberUids.forEach(uid => {
        const rowEl = document.createElement('div');
        rowEl.className = "flex items-center justify-between border rounded-xl px-3 py-2";
        const name = memberNames[uid] || (gtMembers[uid] && gtMembers[uid].name) || 'メンバー';
        const span = document.createElement('span');
        span.className = "text-sm font-medium text-gray-800";
        span.textContent = uid === currentUser.uid ? `${name}（自分）` : name;
        rowEl.appendChild(span);
        if (canInvite && uid !== currentUser.uid) {
            const rm = document.createElement('button');
            rm.className = "text-xs text-gray-400 hover:text-red-600 flex-shrink-0 ml-2";
            rm.textContent = '外す';
            rm.addEventListener('click', () => gtRemoveMember(uid, name));
            rowEl.appendChild(rm);
        }
        body.appendChild(rowEl);
    });

    if (memberUids.includes(currentUser.uid)
        && !gtLastGroups.some(g => g.id === data.classId)) {
        const leave = document.createElement('button');
        leave.className = "w-full text-sm border border-red-200 text-red-600 rounded-lg px-3 py-2 hover:bg-red-50";
        leave.textContent = 'このチャンネルから退出する';
        leave.addEventListener('click', () => gtLeaveChannel());
        body.appendChild(leave);
    }
}

async function gtInviteByEmail(rawEmail) {
    const data = gtCurrentChannelData();
    if (!data || !currentChannelId) return;
    const email = (rawEmail || '').trim().toLowerCase();
    if (!email) {
        await showDialog('招待する人のメールアドレスを入力してください。');
        return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        await showDialog('メールアドレスの形式が正しくありません。入力を確認してください。');
        return;
    }
    let target = null;
    try {
        target = await gtFindInvitableUser(email, data);
    } catch (e) {
        console.warn('招待先の検索に失敗しました:', e);
    }
    if (!target) {
        await showDialog('そのメールアドレスのユーザーが見つかりませんでした。同じテナントに登録されているか'
            + (userData.role === 'teacher' ? '、担当クラスの生徒または先生・学校管理者か'
                : (userData.role === 'school_admin' ? '、同じ学校のユーザーか' : ''))
            + 'を確認してください。');
        return;
    }
    if (target.uid === currentUser.uid) {
        await showDialog('自分自身は招待できません');
        return;
    }
    const memberUids = Array.isArray(data.memberUids) ? data.memberUids : [];
    if (memberUids.includes(target.uid)) {
        gtSetChannelIndex(target.uid, currentChannelId, data);
        await showDialog('そのユーザーは既に招待メンバーです');
        return;
    }
    try {
        const update = { memberUids: firebase.firestore.FieldValue.arrayUnion(target.uid),
            memberNames: Object.assign({}, (data.memberNames && typeof data.memberNames === 'object') ? data.memberNames : {}, { [target.uid]: target.name }) };
        await db.collection('channels').doc(currentChannelId).update(update);
        gtSetChannelIndex(target.uid, currentChannelId, data);
        data.memberUids = [...memberUids, target.uid];
        data.memberNames = Object.assign({}, data.memberNames || {}, { [target.uid]: target.name });
        renderMembersPanel(`${target.name} さんを招待しました`);
    } catch (e) {
        console.error(e);
        await showDialog('招待に失敗しました: ' + e.message);
    }
}

async function gtRemoveMember(uid, name) {
    const data = gtCurrentChannelData();
    if (!data || !currentChannelId) return;
    const memberName = gtShortName(name, 'このメンバー');
    if (!(await showConfirm(`${memberName} さんをこのチャンネルの招待メンバーから外しますか？`, { danger: true, okText: `${memberName}さんを外す` }))) return;
    try {
        const mn = Object.assign({}, (data.memberNames && typeof data.memberNames === 'object') ? data.memberNames : {}); delete mn[uid];
        const update = { memberUids: firebase.firestore.FieldValue.arrayRemove(uid), memberNames: mn };
        await db.collection('channels').doc(currentChannelId).update(update);
        gtDeleteChannelIndex(uid, currentChannelId);
        data.memberUids = (data.memberUids || []).filter(u => u !== uid);
        if (data.memberNames) delete data.memberNames[uid];
        renderMembersPanel(`${name} さんを外しました`);
    } catch (e) {
        console.error(e);
        await showDialog('メンバーの削除に失敗しました: ' + e.message);
    }
}

async function gtLeaveChannel() {
    const data = gtCurrentChannelData();
    if (!data || !currentChannelId) return;
    const leaveName = gtShortName(data.name || gtChannelNames[currentChannelId], 'このチャンネル');
    if (!(await showConfirm(`チャンネル「#${leaveName}」から退出しますか？再度参加するには招待が必要です。`, { danger: true, okText: `「#${leaveName}」から退出` }))) return;
    const chanId = currentChannelId;
    try {
        const mn2 = Object.assign({}, (data.memberNames && typeof data.memberNames === 'object') ? data.memberNames : {}); delete mn2[currentUser.uid];
        const update = { memberUids: firebase.firestore.FieldValue.arrayRemove(currentUser.uid), memberNames: mn2 };
        await db.collection('channels').doc(chanId).update(update);
    } catch (e) {
        console.error(e);
        await showDialog('退出に失敗しました: ' + e.message);
        return;
    }
    gtDeleteChannelIndex(currentUser.uid, chanId);
    delete gtInvitedChannels[chanId];
    gtCloseSidePanel();
    exitGroup();
}

function gtBeep() {
    try {
        if (!gtAudioCtx) gtAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
        const ctx = gtAudioCtx;
        if (ctx.state === 'suspended') ctx.resume();
        const t = ctx.currentTime;
        [880, 1174].forEach((f, i) => {
            const o = ctx.createOscillator();
            const g = ctx.createGain();
            o.type = 'sine';
            o.frequency.value = f;
            g.gain.setValueAtTime(0.0001, t + i * 0.15);
            g.gain.exponentialRampToValueAtTime(0.1, t + i * 0.15 + 0.02);
            g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.15 + 0.18);
            o.connect(g);
            g.connect(ctx.destination);
            o.start(t + i * 0.15);
            o.stop(t + i * 0.15 + 0.2);
        });
    } catch (e) { }
}

function gtNotifyMention(data) {
    gtBeep();
    try {
        if (window.Notification && Notification.permission === 'granted') {
            new Notification('GAKU-Talk: メンションされました', {
                body: (data.senderName || '') + ': ' + gtExcerpt(data.text || '', 60)
            });
        }
    } catch (e) { }
}

async function gtEditTopic() {
    if (isDmMode || !currentChannelId || !gtCanModerate()) return;
    const current = gtChannelTopics[currentChannelId] || '';
    const value = await showInputDialog('チャンネルの説明（トピック）を入力してください（500文字以内。空にすると説明なしになります）', {
        title: 'チャンネルの説明', defaultValue: current, okText: '保存', maxLength: 500
    });
    if (value === null) return;
    const topic = value.trim();
    try {
        await db.collection('channels').doc(currentChannelId).update({ topic: topic });
        gtChannelTopics[currentChannelId] = topic;
        const el = document.getElementById('channel-topic');
        el.textContent = topic || '（説明はありません）';
    } catch (e) {
        await showDialog('説明の保存に失敗しました: ' + e.message);
    }
}

function gtAutoGrowComposer() {
    const input = document.getElementById('msg-input');
    if (!input || input.tagName !== 'TEXTAREA') return;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 128) + 'px';
}

function initComposer() {
    if (gtComposerInited) return;
    gtComposerInited = true;
    const input = document.getElementById('msg-input');
    if (!input) return;

    let mentionIndex = 0;
    const mentionPopup = document.getElementById('mention-popup');

    const closeMentionPopup = () => { mentionPopup.classList.add('hidden'); mentionPopup.innerHTML = ''; };

    const selectMention = (uid, name) => {
        const cursor = input.selectionStart || input.value.length;
        const before = input.value.slice(0, cursor);
        const m = before.match(/@([^\s@]*)$/);
        if (!m) { closeMentionPopup(); return; }
        const start = cursor - m[0].length;
        input.value = input.value.slice(0, start) + '@' + name + ' ' + input.value.slice(cursor);
        const pos = start + name.length + 2;
        input.focus();
        input.selectionStart = input.selectionEnd = pos;
        pendingMentions[name] = uid;
        closeMentionPopup();
        gtAutoGrowComposer();
    };

    const updateMentionPopup = () => {
        const cursor = input.selectionStart || 0;
        const before = input.value.slice(0, cursor);
        const m = before.match(/@([^\s@]*)$/);
        if (!m) { closeMentionPopup(); return; }
        const query = m[1];
        const candidates = Object.keys(gtMembers)
            .map(uid => ({ uid: uid, name: gtMembers[uid].name }))
            .filter(c => c.name && (query === '' || c.name.includes(query)))
            .slice(0, 8);
        if (candidates.length === 0) { closeMentionPopup(); return; }
        mentionIndex = 0;
        mentionPopup.innerHTML = '';
        candidates.forEach((c, i) => {
            const row = document.createElement('button');
            row.className = "block w-full text-left px-3 py-2 text-sm hover:bg-indigo-50" + (i === 0 ? ' bg-indigo-50' : '');
            row.dataset.uid = c.uid;
            row.dataset.name = c.name;
            row.textContent = '@' + c.name;
            row.addEventListener('mousedown', (e) => { e.preventDefault(); selectMention(c.uid, c.name); });
            mentionPopup.appendChild(row);
        });
        mentionPopup.classList.remove('hidden');
    };

    input.addEventListener('keydown', e => {
        if (!mentionPopup.classList.contains('hidden')) {
            const rows = mentionPopup.querySelectorAll('button');
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                mentionIndex = (mentionIndex + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
                rows.forEach((r, i) => r.classList.toggle('bg-indigo-50', i === mentionIndex));
                return;
            }
            if ((e.key === 'Enter' || e.key === 'Tab') && rows[mentionIndex]) {
                e.preventDefault();
                selectMention(rows[mentionIndex].dataset.uid, rows[mentionIndex].dataset.name);
                return;
            }
            if (e.key === 'Escape') { closeMentionPopup(); return; }
        }
        if (e.key !== 'Enter' || e.shiftKey) return;
        if (e.isComposing || e.keyCode === 229) return;
        if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return;
        e.preventDefault();
        sendMessage();
    });

    let draftTimer = null;
    input.addEventListener('input', () => {
        gtAutoGrowComposer();
        gtPingTyping();
        if (draftTimer) clearTimeout(draftTimer);
        draftTimer = setTimeout(gtSaveDraft, 300);
        updateMentionPopup();
    });
    input.addEventListener('blur', () => setTimeout(closeMentionPopup, 200));

    document.getElementById('btn-cancel-reply').addEventListener('click', () => {
        replyTarget = null;
        gtUpdateReplyBanner();
    });

    const gtLoadRecentEmojis = () => {
        try {
            const v = JSON.parse(localStorage.getItem('gakutalk:recentEmojis') || '[]');
            if (!Array.isArray(v)) return [];
            return v.filter(x => typeof x === 'string' && x.length > 0 && x.length <= 16).slice(0, 12);
        } catch (e) { return []; }
    };

    const emojiPanel = document.getElementById('emoji-panel');
    const renderEmojis = () => {
        const recentsBox = document.getElementById('emoji-recents');
        const grid = document.getElementById('emoji-grid');
        const recents = gtLoadRecentEmojis();
        recentsBox.innerHTML = '';
        if (recents.length > 0) {
            const label = document.createElement('span');
            label.className = "text-xs text-gray-400 w-full";
            label.textContent = '最近使った絵文字';
            recentsBox.appendChild(label);
            recents.forEach(em => recentsBox.appendChild(makeEmojiButton(em)));
        }
        grid.innerHTML = '';
        GT_EMOJI_LIST.forEach(em => grid.appendChild(makeEmojiButton(em)));
    };
    const makeEmojiButton = (em) => {
        const b = document.createElement('button');
        b.className = "text-xl p-1 hover:bg-indigo-50 rounded";
        b.textContent = em;
        b.addEventListener('click', () => {
            const s = input.selectionStart || input.value.length;
            const en = input.selectionEnd || s;
            input.value = input.value.slice(0, s) + em + input.value.slice(en);
            input.focus();
            input.selectionStart = input.selectionEnd = s + em.length;
            let recents = gtLoadRecentEmojis();
            recents = [em].concat(recents.filter(x => x !== em)).slice(0, 12);
            try { localStorage.setItem('gakutalk:recentEmojis', JSON.stringify(recents)); } catch (e) { }
            renderEmojis();
            gtSaveDraft();
            gtAutoGrowComposer();
        });
        return b;
    };
    document.getElementById('btn-emoji').addEventListener('click', () => {
        if (emojiPanel.classList.contains('hidden')) { renderEmojis(); emojiPanel.classList.remove('hidden'); }
        else emojiPanel.classList.add('hidden');
    });

    document.getElementById('btn-record').addEventListener('click', gtStartRecording);
    document.getElementById('btn-recording-send').addEventListener('click', () => { gtRecSend = true; gtStopRecording(); });
    document.getElementById('btn-recording-cancel').addEventListener('click', () => { gtRecSend = false; gtStopRecording(); });

    document.getElementById('btn-poll').addEventListener('click', () => {
        const panel = document.getElementById('poll-panel');
        panel.classList.toggle('hidden');
        if (!panel.classList.contains('hidden')) gtInitPollOptions();
    });
    document.getElementById('btn-add-poll-option').addEventListener('click', gtAddPollOption);
    document.getElementById('btn-send-poll').addEventListener('click', gtSendPoll);
    document.getElementById('btn-cancel-poll').addEventListener('click', () => {
        document.getElementById('poll-panel').classList.add('hidden');
    });

    document.getElementById('btn-toggle-search').addEventListener('click', () => {
        const bar = document.getElementById('search-bar');
        bar.classList.toggle('hidden');
        if (!bar.classList.contains('hidden')) document.getElementById('search-input').focus();
    });
    document.getElementById('btn-do-search').addEventListener('click', gtRunSearch);
    document.getElementById('search-input').addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); gtRunSearch(); }
    });
    document.getElementById('btn-clear-search').addEventListener('click', () => {
        document.getElementById('search-bar').classList.add('hidden');
        document.getElementById('search-results').innerHTML = '';
        document.getElementById('search-input').value = '';
    });

    document.getElementById('btn-announce-only').addEventListener('click', () => {
        gtSetAnnounceOnly(!announceOnly);
        renderMessages();
    });
    const announceClearBtn = document.getElementById('btn-announce-filter-clear');
    if (announceClearBtn) {
        announceClearBtn.addEventListener('click', () => {
            gtSetAnnounceOnly(false);
            renderMessages();
        });
    }
    gtSetAnnounceOnly(announceOnly);

    document.getElementById('btn-bookmarks').addEventListener('click', renderBookmarksPanel);
    document.getElementById('btn-read-receipts').addEventListener('click', () => {
        gtOpenSidePanel('既読状況', 'receipts');
        renderReceipts();
    });
    document.getElementById('btn-invite-member').addEventListener('click', gtOpenMembersPanel);
    document.getElementById('btn-close-side-panel').addEventListener('click', gtCloseSidePanel);
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const panel = document.getElementById('side-panel');
        if (panel && !panel.classList.contains('hidden')) gtCloseSidePanel();
    });

    document.getElementById('btn-new-dm').addEventListener('click', gtOpenDmPicker);
    document.getElementById('btn-close-dm-picker').addEventListener('click', () => {
        document.getElementById('dm-picker').classList.add('hidden');
    });

    document.getElementById('channel-topic').addEventListener('click', gtEditTopic);

    document.addEventListener('pointerdown', () => {
        try {
            if (window.Notification && Notification.permission === 'default') {
                Notification.requestPermission().catch(() => {});
            }
        } catch (e) { }
    }, { once: true });
}

function startMeeting() {
    if (!currentChannelId || isDmMode || isInvitedMode) return;
    const url = `meeting.html?groupId=${encodeURIComponent(currentGroupId)}&channelId=${encodeURIComponent(currentChannelId)}`;
    const win = window.open(url, '_blank', 'noopener,noreferrer,width=1200,height=800');
    if (!win) showDialog('会議画面を開けませんでした。ブラウザのポップアップブロックを解除して、もう一度お試しください。');
}
