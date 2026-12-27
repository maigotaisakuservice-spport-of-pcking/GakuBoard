// escape.js 未読込ページでも安全側に倒すためのフォールバック (通常は js/escape.js が先に読まれる)
if (typeof window !== 'undefined' && typeof window.escapeHtml !== 'function') {
    window.escapeHtml = function (v) { if (v === null || v === undefined) return ''; return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\//g, '&#x2F;'); };
    window.sanitizeUrl = function (v) { if (v === null || v === undefined) return '#'; var u = String(v).replace(/[\u0000-\u0020\u007f]/g, ''); if (/^[\/\\]{2}/.test(u)) return '#'; return /^(https?:\/\/|\/(?![\/\\])|\.\/|\.\.\/|#)/i.test(u) ? window.escapeHtml(u) : '#'; };
}
// js/gakutalk.js

// --- GAKU-Talk 初回表示の高速化 (A-1) ---
// - 所属クラスの取得は Promise.all で並列化 (逐次 await の for ループを廃止)
// - テナントの GAKU-Talk 有効チェックはグループ一覧の描画をブロックしない
// - プロフィール＋グループ一覧をキャッシュし、再訪時は即描画→裏で最新化
// - キャッシュは localStorage＋sessionStorage の二重書き。GAKU-Talk は別タブで
//   開かれるため sessionStorage は引き継がれず、ダッシュボード (別タブ) の先読みは
//   localStorage 経由で受け取る。localStorage のエントリは保存から5分以内だけ
//   初期表示に採用し、それより古ければ sessionStorage (同一タブ再訪用) を見る。
// - キャッシュキーは uid 付き (他ユーザーのデータを誤表示しない)。ログアウト時は
//   js/auth.js の handleLogout() が両ストレージ分を消去する。
const GT_DEBUG = false; // true にすると初期化の各段の所要時間 (ms) を console.info に出す
const GT_CACHE_TTL_MS = 60 * 60 * 1000; // sessionStorage キャッシュの有効期間 (1時間)。sessionStorage はタブを閉じると消える。
const GT_LOCAL_TTL_MS = 5 * 60 * 1000; // localStorage (別タブ先読み) キャッシュを初期表示に採用する期間 (5分)。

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
// --- キャッシュ検証・最小化 ---
// localStorage / sessionStorage は同一オリジンの他コードや端末利用者が
// 書き換えられるため、読込時は型・ID形式を検証し、不正なエントリは
// 破棄する (未読数に文字列等が混ざるとバッジ描画の innerHTML へ
// そのまま流れ得るため)。書込時も必要最小限のフィールドだけに絞り、
// メールアドレス・ブックマーク本文等の平文を端末に残さない。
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
// 保存済みエントリ (JSON { savedAt, value }) を TTL 付きで解釈する。形式が壊れて
// いる・期限切れの場合は null。値そのものが null の場合も null として扱う
// (キャッシュ対象はプロフィール/グループ一覧/未読マップで null にはならない)。
function gtParseCacheEntry(raw, ttlMs) {
    if (!raw || typeof raw !== 'string' || raw.length > 512 * 1024) return null;
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        if (typeof parsed.savedAt !== 'number' || !isFinite(parsed.savedAt)) return null;
        const age = Date.now() - parsed.savedAt;
        if (age < -60 * 1000 || age > ttlMs) return null;
        return parsed.value;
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
            const value = gtSanitizeCacheValue(kind, gtParseCacheEntry(raw, src.ttl));
            if (value !== null && value !== undefined) return value;
            // 不正・期限切れエントリは残さず破棄する
            try { storage.removeItem(key); } catch (e) { /* 無視 */ }
        } catch (e) { /* 使えない環境では次の保存先へ */ }
    }
    return null;
}
function gtWriteCache(kind, uid, value) {
    if (!gtIsValidId(uid)) return;
    const minimal = gtSanitizeCacheValue(kind, value);
    if (minimal === null) return;
    const payload = JSON.stringify({ savedAt: Date.now(), value: minimal });
    // 別タブから開かれた場合に効くよう localStorage にも書く (採用期間は読み側で5分)。
    try { localStorage.setItem(gtCacheKey(kind, uid), payload); } catch (e) { /* 容量不足等は無視 */ }
    try { sessionStorage.setItem(gtCacheKey(kind, uid), payload); } catch (e) { /* 容量不足等は無視 */ }
}
// グループ一覧の同一性判定 (id/name/type のみで比較)
function gtGroupsKey(gs) {
    return JSON.stringify((gs || []).map(g => [g.id, g.name, g.type || null]).sort((a, b) => a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
}
// プロフィールのうちグループ一覧に影響する部分の同一性判定
function gtProfileGroupsKey(p) {
    return JSON.stringify({ c: p.classId || null, a: p.affiliations || null, s: p.schoolId || null, r: p.role || null });
}
function gtHasAffiliation(p) {
    return !!(p.classId || (p.affiliations && p.affiliations.length > 0));
}
function gtIsAdminRole(role) {
    return role === 'school_admin' || role === 'tenant_admin' || role === 'super_admin';
}
// 実効 schoolId の解決: profile-setup は affiliations のみ更新するため、トップレベル
// schoolId が無い／null のままの users 文書が正規の経路で生まれる。その場合は
// affiliations[0].schoolId を実効値として採用する。
function gtEffectiveSchoolId(p) {
    if (!p) return null;
    if (p.schoolId) return p.schoolId;
    if (p.affiliations && p.affiliations.length > 0 && p.affiliations[0] && p.affiliations[0].schoolId) {
        return p.affiliations[0].schoolId;
    }
    return null;
}
// userData.schoolId を実効値で揃える (以降のクエリ・自動作成は userData.schoolId を参照する)
function gtNormalizeSchoolId(p) {
    if (p && !p.schoolId) {
        const eff = gtEffectiveSchoolId(p);
        if (eff) p.schoolId = eff;
    }
    return p;
}
// 学校の「生徒同士の DM」設定は、GAKU-Talk 表示時に1回だけ読む。購読や
// 定期読み取りはしない。未設定・文書なし・読み取り失敗は全て禁止として扱う。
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
// 管理者が設定を変更した後に開いたままの画面でも最新の設定を反映するため、
// メモ化を破棄して読み直す。読み込み完了時に gtUpdateDmComposerState() が
// 呼ばれる既存の仕組みで、入力欄の有効・無効も追随する。
function gtRefreshStudentDmSetting() {
    gtStudentDmSettingPromise = null;
    return gtLoadStudentDmSetting();
}
// DM 送信がルールで拒否された場合に、学校設定を読み直して「設定で停止中」に
// なっていないか判定する。停止中であれば true（呼び出し側は専用文言を出す）。
// それ以外の拒否・失敗は false のままにし、従来のエラー表示に任せる。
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
// 生徒同士 DM が学校設定で停止中のときだけ、送信系コントロールをまとめて無効化する。
// 先生・管理者側と通常チャンネルでは従来どおり使える。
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
// 空一覧の表示。所属が無い一般ユーザーには従来の専用メッセージを出す。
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

// ============================================================
// GAKU-Talk 強化 (Teams 化 20件) の状態
// 既読・入力中は channels/{channelId}/reads/{uid} に保持する
// （users 文書のマップでは生徒同士が互いの文書を読めず、入力中表示と
// チャンネル単位の既読状況が成立しないため、ルールの最小追加で新設した）。
// ブックマークとミュートは本人のみの個人設定なので users 文書のマップに保持する
// （本人 update の既存分岐で role 等を変えずに読み書きできる）。
// ============================================================
const GT_REACTION_EMOJIS = ['👍', '❤️', '🎉', '😄', '😮', '👏'];
const GT_EMOJI_LIST = ['😀','😄','😆','😊','😍','🤔','😮','😢','😴','👍','👎','👏','🙏','💪','🎉','🎂','❤️','💯','🔥','⭐','🌸','🍀','☀️','🌙','⚽','🏀','🎵','🎨','📚','✏️','💡','✅','❌','⭕','🔺','❓','❗','️','🆗','🆒','🆕','🍙','🍜','🍦','🐶','🐱','🐰','🦊','🐼','🚀','🏫','📅','⏰','📌','📎','✂️','🔑'];
let gtGroupsLoaded = false;
let gtLastGroups = [];
let gtUnread = {};              // channelId -> 未読件数 (メモリ＋localStorage/sessionStorage キャッシュ)
let gtUnreadCheckedAt = {};     // channelId -> 未読を実計算した時刻 (ms)。短時間の再計算を省略するため
let gtMuted = {};               // channelId -> true (users 文書の gakutalkMuted)
let gtBookmarks = {};           // key -> bookmark (users 文書の gakutalkBookmarks)
let gtDmChannels = {};          // channelId -> DM チャンネル文書データ
let gtChannelTopics = {};       // channelId -> topic
let gtChannelNames = {};        // channelId -> name
let gtMembers = {};             // uid -> {name, role} (メンション候補・既読状況の名簿の元)
let gtChannelReads = {};        // uid -> reads 文書データ (現在開いているチャンネル分)
let readsUnsubscribe = null;
let typingInterval = null;
let lastTypingSentAt = 0;
let typingIdleTimer = null;
let lastMarkReadAt = 0;
let currentMessages = [];       // {id, data} の配列 (描画・検索・ピンの元)
let msgLimit = 100;
let announceOnly = false;
// お知らせのみフィルタの切替を一元化する。有効な間は一覧上部に
// バー (解除ボタン付き) を出し、メニュー項目にも表示中であることを
// 示す。チャンネル・画面遷移時は gtResetAnnounceFilter で必ず解除する
// (フィルタが残ったまま別チャンネルを開くと一覧が空に見えるため)。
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
    else gtSetAnnounceOnly(false); // 表示側の残留も確実に消す
}

// 削除確認のボタン文言用に長い対象名を切り詰める
function gtShortName(name, fallback) {
    const s = String(name || '').trim() || fallback || '';
    return s.length > 30 ? s.slice(0, 30) + '…' : s;
}
// 送信欄近くの「送信先」表示と入力欄プレースホルダを現在のチャンネルに合わせる。
// 同名チャンネル (一般など) がクラスごとに存在するため、クラス名も併記する。
// 追加の読み取りはしない (表示済みの selected-group-name を使う)。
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
let replyTarget = null;         // {id, senderName, text}
let pendingMentions = {};      // name -> uid (補完で選んだメンション)
let pendingChannelSelect = null; // {chanId, msgId} (ブックマーク/ディープリンク用)
let pendingJumpId = null;
let isDmMode = false;
let isInvitedMode = false;      // v3.10: 招待されたチャンネル (クラス外) を表示中か
let gtInvitedChannels = {};     // v3.10: channelId -> 招待されたチャンネルの文書データ
let gtChannelsById = {};        // v3.10: channelId -> チャンネル文書データ (一覧で見た分。招待可否判定とメンバー表示の元)
let gtClassNameCache = {};      // v3.10: classId -> クラス名 (招待チャンネルの所属表示用)
let gtDmPartnerUid = null;
let gtAllowStudentDm = false;          // 学校設定 allowStudentDm。未読込・失敗時は安全側の禁止
let gtStudentDmSettingPromise = null;  // 学校設定は表示時に1回だけ読む
const gtDmPartnerRoles = {};           // uid -> role (DM 候補・作成経路で分かった相手の役割)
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
    // メッセージは createdAt、既読 (reads) 文書は lastReadAt に時刻を持つ
    const ts = data.createdAt || data.lastReadAt;
    return (ts && typeof ts.toMillis === 'function') ? ts.toMillis() : 0;
}
function gtExcerpt(text, len) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    const max = len || 80;
    return t.length > max ? t.slice(0, max) + '…' : t;
}

// ディープリンク (?group=&channel=&message= / ?dm=&message=) の解析
(function () {
    try {
        const q = new URLSearchParams(window.location.search);
        const g = q.get('group'), c = q.get('channel'), m = q.get('message'), dm = q.get('dm');
        if (dm) gtDeepLink = { dm: dm, message: m || null };
        else if (g && c) gtDeepLink = { group: g, channel: c, message: m || null };
    } catch (e) { /* 解析失敗時は通常起動 */ }
})();

// Phase C: Firebase 初期化 (モジュール) の完了後に登録する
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

    // 共通チェック (プロフィール必須・suspended / locked / parent / 不明ロール拒否)。
    // キャッシュ描画より前に最新プロフィールで判定する。キャッシュは停止前の
    // 状態のまま残り得るため、判定には使わない (グループ一覧キャッシュの
    // 即描画はチェック通過後に loadGroups() が行う)。
    // 判定と強制サインアウトは auth.js の共通関数を使う。
    let doc;
    try {
        doc = await db.collection('users').doc(user.uid).get();
    } catch (e) {
        console.error(e);
        // 自分のアカウント情報が無い場合、存在しない文書への get は
        // 権限エラーになる (ルールが文書の存在を要求するため)。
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
            try { await auth.signOut(); } catch (e) { /* 遷移は続ける */ }
            window.location.href = 'login.html';
        }
        return;
    }

    userData = profile;
    // 別タブでは鍵キャッシュが無いため、描画・購読前に鍵を確保する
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
    if (!userData.name && userData.displayName) userData.name = userData.displayName; // 管理者作成アカウントは displayName のみの場合がある
    gtNormalizeSchoolId(userData);
    gtLoadPrefs();
    gtWriteCache('profile', user.uid, userData);

    document.getElementById('user-info').textContent = `${userData.name} さん`;
    // テナントチェックとグループ一覧を並行開始 (一覧はチェック完了を待たない)
    checkTenantGakutalk(userData.tenantId);
    gtLoadStudentDmSetting();
    loadGroups(); // キャッシュがあれば即描画、裏で最新化
    loadDmList();
    loadInvitedChannels();
    gtInitDeepLink();
});
});

// 本人の個人設定 (ブックマーク/ミュート) を userData から取り込む
function gtLoadPrefs() {
    gtBookmarks = (userData && userData.gakutalkBookmarks &&
        typeof userData.gakutalkBookmarks === 'object') ? userData.gakutalkBookmarks : {};
    gtMuted = (userData && userData.gakutalkMuted &&
        typeof userData.gakutalkMuted === 'object') ? userData.gakutalkMuted : {};
}

// users 文書の個人設定マップを部分更新する (role 等は変えない。本人 update の既存分岐で可)
async function gtUpdateMyPref(fieldPath, value) {
    try {
        const data = {};
        data[fieldPath] = value;
        await db.collection('users').doc(currentUser.uid).update(data);
    } catch (e) {
        console.error('個人設定の保存に失敗しました:', e);
    }
}

// テナントの GAKU-Talk 有効チェック。グループ一覧の描画はブロックしない。
// 無効ならダイアログを出して後から閉じる。取得失敗時はログイン画面へ戻る (従来どおり)。
function checkTenantGakutalk(tenantId) {
    var backToDashboard = function () {
        var map = { student: 'student-dashboard.html', teacher: 'teacher-dashboard.html',
            school_admin: 'school-admin.html', tenant_admin: 'tenant-admin.html',
            super_admin: 'super-admin.html' };
        window.close();
        // window.close() が効かないタブ (スクリプトで開いていない場合) の保険:
        // ログイン済みなのでログイン画面ではなく自分の画面へ戻す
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

    // キャッシュがあれば即描画し、裏で最新化する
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
    // キャッシュと内容が変わった場合のみ再描画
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
    // 管理者ロールの取得方法はロールごとに異なる。
    // - tenant_admin: schoolId を持たないため tenantId で絞る
    //   (schoolId === undefined のクエリは例外になり一覧全体が落ちるため)
    // - school_admin: 所属校の schoolId で絞る (従来どおり)
    // - super_admin: schoolId を持たないのが通常のため絞り込みなしで全件取得
    // クエリに使うキーが undefined/null の場合はクエリを発行せず空結果として扱う。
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
    // classId: null の所属エントリ (クラスなし招待) を documentId クエリに入れない
    if (userData.affiliations) userData.affiliations.forEach(a => { if (a && typeof a.classId === 'string' && a.classId) ids.push(a.classId); });

    if (ids.length === 0) return groups;

    // Split into chunks of 10 for Firestore 'in' query
    const chunks = [];
    for (let i = 0; i < ids.length; i += 10) {
        chunks.push(ids.slice(i, i + 10));
    }

    // 逐次 await だったループを Promise.all で並列化 (所属が多いほど効く)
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
        card.onclick = () => enterGroup(data.id, data.name);
        card.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); enterGroup(data.id, data.name); } };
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

// ============================================================
// 未読バッジ (強化1): reads/{uid}.lastReadAt より新しい他人のメッセージ数を数える。
// 負荷削減: 以前はチャンネルごとに最新 100 件を毎回読んでいたが、
// 「最終既読より後」だけをクエリで読む方式に変えた。全て既読なら結果は
// 空で、読み取りは reads 文書 1件＋クエリ最小 1件分で済む。未読がある
// 場合も読むのは未読分 (上限 100 件) だけになる。初回 (既読記録なし) は
// 従来どおり最新 100 件範囲で数える (全件走査はしない)。開いている
// チャンネルは購読側で自動既読になるため、バッジ計算は一覧表示のタイミングで行う。
// あわせて、実計算は 30 秒に 1 回までとし、一覧⇔グループの行き来で
// 全チャンネル分の再計算が繰り返されるのを防ぐ (既読化した場合は
// gtMarkRead 側で計算時刻も更新するので、開いたチャンネルの 0 は保たれる)。
// ============================================================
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

// グループカードのバッジ: そのグループの全チャンネルの未読合計 (裏で計算して差し込む)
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
                // schoolId を持たない旧チャンネル向けの再試行 (loadChannels の N9 追随と同じ)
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

// チャンネル一覧のバッジ差し込み (loadChannels の描画後に呼ぶ)
async function refreshChannelBadges(chanIds) {
    for (const id of chanIds) {
        const count = await gtComputeUnread(id);
        const el = document.getElementById('chan-badge-' + id);
        if (el) el.innerHTML = gtBadgeHtml(count, !!gtMuted[id]);
    }
    gtSaveUnreadCache();
    gtUpdateTitleBadge();
}

// タイトルとファビコンへの未読件数表示 (強化16)。ミュート中は数えない。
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
    } catch (e) { /* ファビコン生成失敗は無視 */ }
}

// ============================================================
// ダイレクトメッセージ: type == 'dm' + memberUids の 1 対 1 チャンネル。
// DM 文書には schoolId / classId / tenantId を入れない (学校単位の既存分岐で
// 第三者に開かないようにするため。読み書きはルールの DM 分岐のみで許可される)。
//
// 【再設計】channels への一覧クエリ (memberUids の array-contains) が、本番
// ルールで証明不能のまま 403 になり続けたため、一覧と既存検索をクエリに
// 頼らない経路へ置き換えた:
//   - チャンネル ID は決定的: dm_<小さい方の uid>_<大きい方の uid>。
//     相手との DM はこの ID の単独 get だけで開け、重複スレッドは生まれない。
//     ただし存在しない文書への get は、read ルールが resource.data 依存の
//     ため permission-denied になる (Firestore の仕様)。作成経路ではそれを
//     「文書なし」とみなして set に進む (gtCreateOrOpenDm を参照)。
//   - 一覧は本人の索引 users/{uid}/dmIndex/{channelId} だけを読む。
//     索引が無い相手との DM を開いたときに、その場で自分の索引へ補完する。
//   - 旧来のランダム ID の DM 文書は移行しない (ディープリンクでは従来どおり
//     開けるが、一覧には出ない)。
// ============================================================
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

// 自分の索引が無い DM を開いたときの自己修復 (既存分があれば何もしない)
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

// メッセージ送信時: 自分の索引の updatedAt を最新化する (相手分は更新しない)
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
        // 一覧は本人の索引だけを読む (channels への一覧クエリは使わない)。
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
            card.onclick = () => enterDm(id);
            card.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); enterDm(id); } };
            card.innerHTML = `
                <div class="flex items-center gap-2 min-w-0">
                    <span class="text-xs font-bold px-2 py-1 rounded bg-green-50 text-green-600">DM</span>
                    <span class="font-bold text-gray-800 truncate">${escapeHtml(partnerName)}</span>
                </div>
                <span id="dm-badge-${escapeHtml(id)}"></span>
            `;
            list.appendChild(card);
        });
        // 未読バッジ (裏で計算)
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

// 自分の担当クラス ID 一覧 (トップ classId + affiliations)。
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

// ルール v3.22: 先生が読める users は自校の先生・学校管理者と担当クラスの
// 生徒のみ。証明できる形に分割して集める:
//   - 先生・学校管理者: schoolId (+tenantId) + role ごとのクエリ
//   - 生徒: 対象クラスがトップ classId の主クエリ + classIds array-contains
//     の併合クエリ
// 各クエリは個別に try/catch し、証明できない分 (担当外クラス・
// array-contains 証明失敗等) があっても取れた分で続行する。
// 戻り値は uid -> users データ。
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

// DM の相手候補: 学校管理者は同校の users 一覧から、先生は担当クラスの
// 生徒と自校の先生・学校管理者から (ルール v3.22)、その他は自分の
// グループのチャンネルで発言・既読したメンバーから集める (生徒は他人の
// users 文書を読めないため、候補は GAKU-Talk 上の接点がある人に限られる)。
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
    // 自分のグループのチャンネルの発言者・既読者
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
    // ルール v3.22: 先生の候補は担当クラスの生徒と先生・学校管理者のみ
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
    // 自分が student で学校設定が禁止のときは、生徒を候補から外す
    // (先生・学校管理者は従来どおり表示する)。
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
        row.onclick = () => { picker.classList.add('hidden'); gtCreateOrOpenDm(c.uid, c.name, c.role); };
        box.appendChild(row);
    });
}

async function gtCreateOrOpenDm(partnerUid, partnerName, partnerRole) {
    if (partnerRole) gtDmPartnerRoles[partnerUid] = partnerRole;
    // チャンネル ID が決定的なため、既存検索はクエリではなく単独 get で足りる。
    const channelId = gtDmChannelId(currentUser.uid, partnerUid);
    try {
        const ref = db.collection('channels').doc(channelId);
        // 存在確認の get: 文書が存在しない場合、channels の read ルールが
        // resource.data (memberUids 等) に依存しているため、Firestore は
        // not found ではなく permission-denied を返す (既知の仕様で、本番で
        // 「DMの作成に失敗しました」の原因になった)。その場合は「文書は
        // 無い (または自分には見えない)」とみなして作成に進む。作成の
        // set 自体がルール (dmCreateIsValid) で検証されるため安全側は保たれる。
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
            // 旧形式の DM (memberRoles 無し) を、相手の役割が分かる経路で開いた
            // ときに補完する。ルール上も DM メンバー本人は type / memberUids を
            // 変えない update が許可されている。失敗しても表示は続行する。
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
            // 実は既存文書だった場合 (相手が同時に作った等) の競合への備え:
            // 再度 get して開けるならそちらを使う。それも無理なら元のエラーを出す。
            let retry = null;
            try { retry = await ref.get(); } catch (e2) { /* 再取得も失敗: 元のエラーを優先 */ }
            if (retry && retry.exists) {
                gtDmChannels[channelId] = retry.data();
                enterDm(channelId);
                gtEnsureMyDmIndex(channelId);
                return;
            }
            throw e;
        }
        gtDmChannels[channelId] = { type: 'dm', memberUids: memberUids, memberNames: memberNames, memberRoles: memberRoles };
        // 索引は両者分を書く。自分の分は一覧表示に必須。相手分は失敗しても
        // 致命的ではない (相手がこの DM を開いた時点で自己修復される)。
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

// ============================================================
// クラスをまたぐチャンネル招待 (v3.10): 同じテナント内の別クラスのユーザーが
// channels.memberUids に招待されたチャンネル。ホームクラスのチャンネルは
// 従来のグループ画面で扱うため、ここでは「自分の所属クラスではない
// チャンネル」だけを対象にする。リスナーは張らない (負荷制約)。
//
// 【v3.10 追補2: 一覧取得を索引方式に変更】当初は channels への
// 「tenantId 一致 + memberUids array-contains」クエリ1本で一覧を引いたが、
// 本番で permission-denied になり続け、招待された側に一覧が出なかった。
// channels の read ルールには、resource.data.classId をキーに親クラス文書を
// get() する分岐 (channelClassSchoolIsMine 等) があり、classId を制約しない
// 一覧クエリではルール全体が証明不能になるためである (DM 一覧クエリが
// 証明不能で 403 になり続け、dmIndex 方式へ再設計された前例と同一の原因。
// フォールバックの array-contains 単独クエリも同じ理由で拒否される)。
// そのため DM と同じく、本人の索引 users/{uid}/channelIndex を読み、
// チャンネル文書は単独 get で取得する方式に変えた。単独 get は実文書で
// ルールが評価されるため、招待メンバーは channelInvitedMemberDoc() で
// 必ず読める。索引の正はあくまで channels.memberUids で、索引は
// 招待・取り消し・退出のタイミングで付随的に維持する。
// ============================================================
function gtIsInvitedMember(data) {
    return !!(data && currentUser && Array.isArray(data.memberUids)
        && data.memberUids.includes(currentUser.uid));
}

// このチャンネルへ招待できるか (作成者本人、またはスタッフ)。
// 実際に許可される範囲はルール v3.10 (channelMembersUpdateAllowed) が決める。
// userData.schoolId はログイン時に実効値へ正規化済み。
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

// ヘッダーの「メンバー」ボタンの表示制御: 招待できる人と、招待メンバー
// 本人 (メンバー確認・退出のため) にだけ出す。DM では常に出さない。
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

// 招待された側の索引 (users/{uid}/channelIndex/{channelId}) の書き込み。
// 索引は一覧表示のための補助で、正は channels.memberUids。失敗しても
// 招待・取り消しそのものは成立させるため、呼び出し側では完了を待たない。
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
    // super_admin は全クラスをグループ一覧で見られるため対象外。
    // tenantId の無いユーザーも対象外 (索引が作られない)。
    if (!userData.tenantId || userData.role === 'super_admin') {
        section.classList.add('hidden');
        return;
    }
    try {
        // 一覧は本人の索引だけを読み、チャンネル文書は単独 get で取得する
        // (channels への memberUids 一覧クエリは使わない。理由はこの
        // セクション冒頭のコメントを参照)。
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
                    stale = true; // チャンネル自体が削除されている
                }
            } catch (e) {
                // 権限喪失 (招待取り消し等) の場合は索引を掃除する。
                // それ以外の一時的な失敗では索引を残し、表示だけ見送る。
                stale = !!(e && (e.code === 'permission-denied' || e.code === 'not-found'));
                if (!stale) console.warn('招待チャンネルの取得に失敗しました:', channelId, e);
            }
            if (stale) {
                gtDeleteChannelIndex(currentUser.uid, channelId);
                continue;
            }
            if (!data) continue;
            if (data.classId && homeClassIds.has(data.classId)) continue; // 自分のクラスは通常一覧で見る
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
            card.onclick = () => enterInvitedChannel(id);
            card.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); enterInvitedChannel(id); } };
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
        // 未読バッジ (裏で計算。DM 一覧と同じ方式)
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
    // チャンネル文書に役割情報 (memberRoles) があれば取り込む。相手が一度も
    // スレッドを開いていない DM でも相手の役割がここで分かるようになる
    // (生徒同士 DM の送信ブロック判定に必要)。既に分かっている値は上書きしない。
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
    // 生徒は DM を開くたびに学校設定を読み直し、管理者の設定変更（許可→禁止等）を
    // 開いたままの画面にも反映する（学校ドキュメント1件の読み取りのみ）。
    if (userData && userData.role === 'student') gtRefreshStudentDmSetting();
    // 索引に無い DM (相手が作った分・旧ディープリンク等) は開いた場で補完する
    gtEnsureMyDmIndex(chanId);
}

// ディープリンクの処理 (グループ一覧と DM 一覧の読み込み完了後に一度だけ)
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
            // DM 一覧に無ければ文書を直接取得する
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
            } catch (e) { /* 名前が取れなくても入室は試みる */ }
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

// クラス名簿 (先生・学校管理者のみ取得可能)。メンション候補と既読状況の元にする。
// ルール v3.22: 先生は自校の先生・学校管理者と、このクラス (担当クラス) の
// 生徒だけを分割クエリで集める。担当外クラスでは生徒分が証明できず
// 先生・学校管理者分だけになるが、全体は落とさない。
// 学校管理者は従来どおり同校全員からクラス所属で絞る。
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

    // ルール v3: チャンネル文書に schoolId が無いと、配下メッセージの所属判定 (親チャンネルの schoolId 照合) が通らない
    const hasSchoolFilter = !!userData.schoolId;
    let chanQuery = db.collection('channels').where('classId', '==', groupId);
    if (hasSchoolFilter) chanQuery = chanQuery.where('schoolId', '==', userData.schoolId);
    // 学校を持たない tenant_admin は schoolId 絞り込みが付かず classId のみになる。
    // その場合ルールは「自テナントのチャンネルである」ことをクエリ条件から証明
    // できないため一覧全体が拒否される。schoolId と同じ並びで tenantId 絞り
    // 込みを加え、ルールの tenant 分岐を証明できる形にする。
    if (userData.role === 'tenant_admin' && userData.tenantId) chanQuery = chanQuery.where('tenantId', '==', userData.tenantId);

    const subscribeChannels = (query, isFallback) => {
        chanUnsubscribe = query.onSnapshot(async snap => {
            list.innerHTML = '';
            if (snap.empty && !isFallback && hasSchoolFilter) {
                // N9 追随: schoolId を持たない旧チャンネルは schoolId 絞り込み
                // では結果に入らない。空の場合に限り classId のみのクエリで
                // 再試行する (ルール v3.5 で親クラス経由の所属判定が追加され、
                // classId のみのクエリでも許可を証明できるようになったため)。
                // ここで空と断定して自動作成に進むと、旧チャンネルがあるのに
                // 「一般」が二重作成されてしまうため、必ず再試行が先。
                if (chanUnsubscribe) chanUnsubscribe();
                subscribeChannels(db.collection('channels').where('classId', '==', groupId), true);
                return;
            }
            if (snap.empty) {
                // Auto create "一般" if teacher
                if (userData.role === 'teacher' || userData.role === 'school_admin') {
                    list.innerHTML = '<p class="text-xs text-gray-400">チャンネルを作成中...</p>';
                    // 作成の完了 (サーバー確定) を待ってから選択する。未確定の
                    // ローカル文書のまま選択すると、親チャンネル文書がサーバーに
                    // 存在せず rules の get が評価エラーになり、メッセージ
                    // 読み込みで一度だけ権限エラーが表示されるため。
                    const ref = await createDefaultChannel(groupId);
                    if (ref && !currentChannelId) selectChannel(ref.id, '一般');
                    else if (!ref) list.innerHTML = '<p class="text-xs text-red-500">チャンネルを作成できませんでした。通信環境を確認して、一覧に戻って入り直すか、「＋」から作成してください。</p>';
                } else {
                    // 生徒等はチャンネルを作成できないため、自動作成を待つ表示にはしない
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
                btn.onclick = () => selectChannel(doc.id, data.name);

                div.appendChild(btn);

                const muteBtn = document.createElement('button');
                muteBtn.className = "text-gray-300 hover:text-indigo-600 px-1 text-xs transition";
                muteBtn.title = gtMuted[doc.id] ? 'ミュートを解除' : 'このチャンネルをミュート';
                muteBtn.setAttribute('aria-label', muteBtn.title);
                muteBtn.innerHTML = gtMuted[doc.id] ? '🔕' : '🔔';
                muteBtn.onclick = (e) => { e.stopPropagation(); gtToggleMute(doc.id); };
                div.appendChild(muteBtn);

                if (userData.role === 'teacher' || userData.role === 'school_admin') {
                    const editBtn = document.createElement('button');
                    editBtn.className = "opacity-0 group-hover:opacity-100 text-gray-400 hover:text-indigo-600 px-1 text-xs transition";
                    editBtn.title = 'チャンネル名を変更';
                    editBtn.setAttribute('aria-label', 'チャンネル名を変更');
                    editBtn.innerHTML = "✎";
                    editBtn.onclick = (e) => { e.stopPropagation(); editChannel(doc.id, data.name); };

                    const delBtn = document.createElement('button');
                    delBtn.className = "opacity-0 group-hover:opacity-100 text-gray-400 hover:text-red-600 px-1 text-xs transition";
                    delBtn.title = 'チャンネルを削除';
                    delBtn.setAttribute('aria-label', 'チャンネルを削除');
                    delBtn.innerHTML = "×";
                    delBtn.onclick = (e) => { e.stopPropagation(); deleteChannel(doc.id, data.name); };

                    div.appendChild(editBtn);
                    div.appendChild(delBtn);
                }

                list.appendChild(div);
            });
            refreshChannelBadges(chanIds);

            // ブックマーク/ディープリンクからの遷移: 対象チャンネルを選ぶ
            if (pendingChannelSelect && chanIds.includes(pendingChannelSelect.chanId)) {
                const target = pendingChannelSelect;
                pendingChannelSelect = null;
                if (target.msgId) pendingJumpId = target.msgId;
                const docSnap = snap.docs.find(d => d.id === target.chanId);
                selectChannel(target.chanId, docSnap ? docSnap.data().name : '');
                return;
            }
            // リンク/ブックマーク先のチャンネルが一覧に無い場合は無言で
            // 先頭チャンネルを開かず、開けなかったことを伝える
            if (pendingChannelSelect && !snap.empty) {
                pendingChannelSelect = null;
                pendingJumpId = null;
                showDialog('リンク先のチャンネルを開けませんでした。削除されているか、参加していないチャンネルの可能性があります。一覧から開き直してください。');
            }

            if (!currentChannelId && !snap.empty) {
                // サーバー未確定 (hasPendingWrites) の文書は自動選択しない。
                // 親チャンネル文書がサーバーに存在しない間は rules の get が
                // 評価エラーになり、メッセージ読み込みで権限エラーが出るため
                // (手動作成直後の自動選択でも同種の競合が起きる)。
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

// チャンネルのミュート切替 (強化12)。設定は users 文書の gakutalkMuted に保存する。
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
    // ミュートボタンの表示を更新するためチャンネル一覧を再購読する
    if (currentGroupId && !isDmMode) loadChannels(currentGroupId);
}

// 既定チャンネル「一般」の自動作成。schoolId は作成者の値ではなく対象クラス文書から引く。
// 作成者の schoolId が null のまま書かれると、配下メッセージの所属判定 (親チャンネルの
// schoolId 照合) が通らず読み書きできなくなるため。クラス文書から引けない場合のみ
// 実効 schoolId にフォールバックする。
// 戻り値: 作成したチャンネルの DocumentReference (失敗時は null)。呼び出し側は
// サーバー確定後に選択できるよう、この完了を await すること。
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
            // v3.10: クラスをまたぐ招待のため、作成者と招待メンバー置き場を持たせる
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
            // v3.10: クラスをまたぐ招待のため、作成者と招待メンバー置き場を持たせる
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
        // 確認文のとおり、配下の messages サブコレクションを全て削除してから
        // チャンネル文書を削除する。件数が多い場合に備え、バッチ上限 (500件)
        // 未満の 400 件ずつに分割して確実に消す。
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
    // チャンネル遷移でお知らせのみフィルタを持ち越さない
    gtResetAnnounceFilter();
    // 切り替え前に下書きを保存し、入力中表示を消す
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

    // チャンネルの説明 (強化17)
    const topicEl = document.getElementById('channel-topic');
    topicEl.textContent = isDmMode ? 'ダイレクトメッセージ' : (gtChannelTopics[chanId] || '（説明はありません）');
    topicEl.title = (!isDmMode && gtCanModerate()) ? 'クリックで説明を編集' : (gtChannelTopics[chanId] || '');

    // 既読状況ボタン: 先生・学校管理者、または DM のとき表示
    const receiptsBtn = document.getElementById('btn-read-receipts');
    if (gtIsStaffRole(userData.role) || isDmMode) receiptsBtn.classList.remove('hidden'); else receiptsBtn.classList.add('hidden');
    // お知らせ送信チェック: 先生・学校管理者・super_admin のみ (DM では出さない)
    const announceWrap = document.getElementById('announce-wrap');
    if (!isDmMode && (gtIsStaffRole(userData.role) || userData.role === 'super_admin')) {
        announceWrap.classList.remove('hidden');
        announceWrap.classList.add('flex');
    } else {
        announceWrap.classList.add('hidden');
        announceWrap.classList.remove('flex');
    }

    // メンバー (招待) ボタンの表示制御 (v3.10)
    gtUpdateMemberButton();

    // サイドバーの選択状態
    document.querySelectorAll('#channel-list [data-chan-id]').forEach(div => {
        const btn = div.querySelector('button');
        if (!btn) return;
        const active = div.dataset.chanId === chanId;
        btn.className = `flex-grow text-left px-3 py-2 rounded text-sm font-medium transition flex items-center justify-between gap-1 ${active ? 'bg-indigo-50 text-indigo-700 font-bold' : 'text-gray-600 hover:bg-gray-100'}`;
    });

    // 下書きの復元 (強化9)
    const input = document.getElementById('msg-input');
    input.value = gtLoadDraft(chanId);
    gtAutoGrowComposer();
    gtUpdateDmComposerState();

    loadMessages(chanId);
    subscribeReads(chanId);
    gtMarkRead(true);
    typingInterval = setInterval(renderTyping, 10000);
}

// ============================================================
// 既読・入力中 (強化1・2・13): channels/{id}/reads/{uid}
// ============================================================
function gtMarkRead(force) {
    if (!currentChannelId || !currentUser) return;
    const now = Date.now();
    // 負荷削減: 自動既読の書き込み間隔は 4秒→10秒に広げた (受信が続く間も
    // 書き込みは最大 1回/10秒)。チャンネルを開いた直後の強制既読 (force) は従来どおり即時。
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
    // 負荷削減: 入力中の維持書き込みは 4秒→8秒間隔に広げた。停止時は
    // アイドルタイマー (3秒) で明示的に消すため、表示の消え方は変わらない。
    // renderTyping 側の残存上限 (TTL) は間隔の約 2.5 回分の 20 秒に合わせた
    // (異常終了した場合に「入力中」が残る上限が 8秒→20秒になる)。
    if (now - lastTypingSentAt > 15000) { // 入力中書き込みを約半減 (2026-12-26)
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

// ============================================================
// メッセージの読み込みと描画
// ============================================================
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
            // メンション通知 (強化16): 初回スナップショット以降の新規分だけ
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
            // 開いているチャンネルは自動で既読にする (スロットル付き)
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

// 簡易書式 (強化14): エスケープ済み文字列に対してのみ適用する。
// **太字** / *斜体* / ~~取消~~ / `コード` / URL のリンク化 / 行頭 "- " の箇条書き化。
// escapeHtml は '/' を &#x2F; に変えるため、URL はその形で検出する (href 内の
// エンティティはブラウザが属性値として解釈する)。
function gtFormatTextHtml(data) {
    let html = escapeHtml(data.text || '');
    const codeSpans = [];
    html = html.replace(/`([^`\n]+)`/g, (m, p1) => { codeSpans.push(p1); return '\u0001' + (codeSpans.length - 1) + '\u0002'; });
    html = html.replace(/https?:(?:&#x2F;){2}[^\s<]+/g, u =>
        '<a href="' + u + '" target="_blank" rel="noopener noreferrer" class="underline break-all">' + u + '</a>');
    html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    html = html.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    html = html.replace(/^- /gm, '・ ');
    // メンションの強調 (強化3)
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

    // 引用 (強化4)
    if (data.replyTo) {
        const quote = document.createElement('div');
        quote.className = `rounded-lg px-2 py-1 mb-2 text-xs cursor-pointer ${isMe && !isAnnounce ? 'bg-white bg-opacity-20' : 'bg-gray-100'}`;
        quote.innerHTML = `<span class="font-bold">${escapeHtml(data.replyTo.senderName || '')}</span><br>${escapeHtml(gtExcerpt(data.replyTo.text || '', 80))}`;
        quote.title = 'クリックで元のメッセージへ移動';
        quote.onclick = () => jumpToMessage(data.replyTo.id);
        wrapper.appendChild(quote);
    }

    // 本文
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
        saveBtn.onclick = () => gtSaveEdit(id);
        const cancelBtn = document.createElement('button');
        cancelBtn.className = "text-xs border rounded-lg px-3 py-1 text-gray-500 bg-white";
        cancelBtn.textContent = 'キャンセル';
        cancelBtn.onclick = () => { gtEditingId = null; renderMessages(); };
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

    // リアクションのチップ (強化5)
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
            chip.onclick = () => gtToggleReaction(id, emoji);
            row.appendChild(chip);
        });
        wrapper.appendChild(row);
    }

    const timeEl = document.createElement('p');
    timeEl.className = `text-right text-xs mt-1 ${isMe && !isAnnounce ? 'text-indigo-200' : 'text-gray-400'}`;
    timeEl.textContent = (data.editedAt ? '（編集済み） ' : '') + time;
    wrapper.appendChild(timeEl);

    // アクション行
    const actions = document.createElement('div');
    actions.className = "gt-msg-actions flex flex-wrap gap-1 mt-1";
    const addAction = (label, fn) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.onclick = (e) => { e.stopPropagation(); fn(e); };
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

// 投票 (強化10)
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
            <span class="gt-poll-bar absolute inset-y-0 left-0" style="width:${pct}%"></span>
            <span class="relative flex justify-between px-2 py-1.5 text-xs text-gray-800">
                <span>${myVote === opt.id ? '✓ ' : ''}${escapeHtml(opt.text)}</span>
                <span>${count}票 (${pct}%)</span>
            </span>`;
        btn.onclick = () => gtVote(id, opt.id);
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

// リアクション (強化5): reactions マップ (絵文字 -> uid 配列) を丸ごと更新する。
// ルール側は所属者が reactions / pollVotes だけを変える update を許可している。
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
        b.onclick = () => { gtToggleReaction(msgId, emoji); gtCloseReactionPopup(); };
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

// 返信 (強化4)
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

// ピン留め (強化6): モデレーション update 分岐の範囲で pinned を切り替える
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
        chip.onclick = () => jumpToMessage(id);
        bar.appendChild(chip);
    });
    bar.classList.remove('hidden');
}

// メッセージへジャンプ (強化7・19)。読み込み範囲外なら上限を広げて再購読する。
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

// ブックマーク (強化8): users 文書の gakutalkBookmarks にスナップショットを保存する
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

// メッセージへのリンク (強化19)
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

// 自分のメッセージの編集 (送信者本人 update 分岐の範囲)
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

// ============================================================
// 送信
// ============================================================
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
        if (!input.value) input.value = text; // 送信失敗で本文を失わない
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

// 投票の送信 (強化10)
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

// ============================================================
// 音声メッセージ (強化20): 最大30秒。Firestore 文書上限に収めるため、
// 本体サイズと Base64 長の両方にガードをかける。
// ============================================================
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
    gtRecorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) gtRecChunks.push(e.data); };
    gtRecorder.onstop = gtOnRecordingStop;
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
    // Firestore 文書は約 1MiB が上限。Base64 は元の約 1.33 倍になるため余裕を見る。
    if (blob.size > 500 * 1024) {
        await showDialog('音声が大きすぎて送信できませんでした（録音環境のビットレートが高いようです）');
        return;
    }
    const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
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

// ============================================================
// 下書き (強化9): 端末の localStorage にチャンネル単位で自動保存する
// ============================================================
function gtDraftKey(chanId) { return 'gtdraft:' + (currentUser ? currentUser.uid : '') + ':' + chanId; }
const GT_DRAFT_MAX_LENGTH = 4000; // メッセージ入力欄の maxlength と一致
function gtSaveDraft() {
    if (!currentChannelId || !currentUser || !gtIsValidId(currentChannelId)) return;
    const input = document.getElementById('msg-input');
    if (!input) return;
    try {
        if (input.value) localStorage.setItem(gtDraftKey(currentChannelId), String(input.value).slice(0, GT_DRAFT_MAX_LENGTH));
        else localStorage.removeItem(gtDraftKey(currentChannelId));
    } catch (e) { /* 保存失敗は無視 */ }
}
function gtLoadDraft(chanId) {
    if (!gtIsValidId(chanId)) return '';
    try {
        const v = localStorage.getItem(gtDraftKey(chanId)) || '';
        // 入力欄の上限を超える下書きは改変されたものとして破棄する
        if (v.length > GT_DRAFT_MAX_LENGTH) {
            try { localStorage.removeItem(gtDraftKey(chanId)); } catch (e) { /* 無視 */ }
            return '';
        }
        return v;
    } catch (e) { return ''; }
}
function gtClearDraft(chanId) {
    if (!gtIsValidId(chanId)) return;
    try { localStorage.removeItem(gtDraftKey(chanId)); } catch (e) { /* 無視 */ }
}

// ============================================================
// メッセージ検索 (強化7): 読み込み済み＋追加取得 (最大500件) の範囲で検索する
// ============================================================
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
            row.onclick = () => jumpToMessage(id);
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

// ============================================================
// サイドパネル (ブックマーク一覧 / 既読状況)
// ============================================================
function gtOpenSidePanel(title, mode) {
    const panel = document.getElementById('side-panel');
    document.getElementById('side-panel-title').textContent = title;
    panel.dataset.mode = mode;
    panel.classList.remove('hidden');
    // 固定パネルが右端のボタン等を覆わないよう、本体側をパネル幅ぶんずらす
    document.body.classList.add('gt-panel-open');
}
function gtCloseSidePanel() {
    // 表示状態 (hidden) と body.gt-panel-open は必ずセットで付け外しする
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
        row.querySelector('button').onclick = async (e) => {
            e.stopPropagation();
            delete gtBookmarks[key];
            if (userData) userData.gakutalkBookmarks = gtBookmarks;
            await gtUpdateMyPref('gakutalkBookmarks', gtBookmarks);
            renderBookmarksPanel();
            if (currentChannelId) renderMessages();
        };
        row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.onclick(); } };
        row.onclick = async () => {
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
                // v3.10: 招待チャンネル内のブックマーク
                enterInvitedChannel(bm.channelId);
            }
        };
        body.appendChild(row);
    });
}

// 既読状況 (強化13): reads の lastReadAt と最新メッセージ時刻を比べる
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

// ============================================================
// チャンネルのメンバー管理 (v3.10): 招待・招待メンバーの削除・本人の退出。
// 招待はメールアドレス指定で、検索は users への1クエリ。users の read
// ルール上、証明できる範囲はロールで異なる:
//   - super_admin / tenant_admin: email + テナント (チャンネルの tenantId)
//   - 学校管理者: 自校のユーザーまでしか証明できないため schoolId も
//     付ける (同じ学校内なら別クラスでも招待できる。他校のユーザーの
//     招待はテナント管理者が行う)
//   - 先生 (ルール v3.22): 読めるのは自校の先生・学校管理者と担当クラスの
//     生徒のみのため、role / 担当クラスで分割して順に検索する
// 追加・削除は channels 文書の memberUids / memberNames だけを更新する
// (許可範囲はルール v3.10 の channelMembersUpdateAllowed が決める)。
// ============================================================
function gtCurrentChannelData() {
    return currentChannelId ? gtChannelsById[currentChannelId] : null;
}

async function gtFindInvitableUser(email, chanData) {
    const tenantId = (chanData && chanData.tenantId) || userData.tenantId;
    if (!tenantId) return null;
    // email は暗号化対象のためクエリでは引けない。範囲内の候補を取得し
    // 復号後の email で照合する (名簿規模を想定)。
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
        // ルール v3.22: 先生が検索できるのは自校の先生・学校管理者と
        // 担当クラスの生徒のみ。証明できる形に分割して順に探す。
        // 各検索は個別に try/catch し、証明できない形があっても次を試す。
        if (!userData.schoolId) return null;
        const base = () => db.collection('users')
            .where('tenantId', '==', tenantId)
            .where('schoolId', '==', userData.schoolId);
        const myClassIds = gtMyClassIds();
        const attempts = [
            () => base().where('role', '==', 'teacher'),
            () => base().where('role', '==', 'school_admin'),
            ...myClassIds.map(classId => () => base().where('role', '==', 'student').where('classId', '==', classId)),
            // affiliations のみで担当クラスに所属する生徒 (部活等) 向け。
            // array-contains は証明できない場合があるため最後に試す。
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
        btn.onclick = () => gtInviteByEmail(input.value);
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
            rm.onclick = () => gtRemoveMember(uid, name);
            rowEl.appendChild(rm);
        }
        body.appendChild(rowEl);
    });

    // 招待メンバーとして参加している本人の退出 (自クラス所属なら通常参加が
    // 優先されるため、クラス外からの参加の場合だけ出す)
    if (memberUids.includes(currentUser.uid)
        && !gtLastGroups.some(g => g.id === data.classId)) {
        const leave = document.createElement('button');
        leave.className = "w-full text-sm border border-red-200 text-red-600 rounded-lg px-3 py-2 hover:bg-red-50";
        leave.textContent = 'このチャンネルから退出する';
        leave.onclick = () => gtLeaveChannel();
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
        // 既にメンバーの場合も索引だけは書き直す (索引が無い旧データの修復)。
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

// ============================================================
// メンション通知 (強化16): 通知音＋ブラウザ通知
// ============================================================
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
    } catch (e) { /* 音が出ない環境では無視 */ }
}

function gtNotifyMention(data) {
    gtBeep();
    try {
        if (window.Notification && Notification.permission === 'granted') {
            new Notification('GAKU-Talk: メンションされました', {
                body: (data.senderName || '') + ': ' + gtExcerpt(data.text || '', 60)
            });
        }
    } catch (e) { /* 通知が使えない環境では無視 */ }
}

// チャンネルの説明の編集 (強化17): チャンネル update 権限の範囲 (先生・学校管理者は
// schoolId 一致、tenant_admin は tenantId 一致の既存分岐) で topic を更新する。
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

// メッセージ入力欄 (textarea) を内容に合わせて伸ばす (最大は CSS の max-height)。
// 改行は Shift+Enter (タッチ端末では改行キー)。送信は Enter か「送信」ボタン。
function gtAutoGrowComposer() {
    const input = document.getElementById('msg-input');
    if (!input || input.tagName !== 'TEXTAREA') return;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 128) + 'px';
}

// ============================================================
// 入力欄まわりの初期化 (一度だけ)
// ============================================================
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
            row.onmousedown = (e) => { e.preventDefault(); selectMention(c.uid, c.name); };
            mentionPopup.appendChild(row);
        });
        mentionPopup.classList.remove('hidden');
    };

    input.addEventListener('keydown', e => {
        // メンション補完が開いている間は Enter 等を補完の操作に使う (強化3)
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
        // Enter 送信 (キーボード端末)。日本語IMEの変換確定 Enter (isComposing 中) では送信しない。
        // Shift+Enter は改行。タッチ端末 (pointer: coarse) では Enter も改行にし、
        // 送信は明示した「送信」ボタンで行う (誤送信防止)。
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

    // 返信バナー
    document.getElementById('btn-cancel-reply').addEventListener('click', () => {
        replyTarget = null;
        gtUpdateReplyBanner();
    });

    // 最近使った絵文字は改変され得るため、短い文字列だけを採用する
    const gtLoadRecentEmojis = () => {
        try {
            const v = JSON.parse(localStorage.getItem('gakutalk:recentEmojis') || '[]');
            if (!Array.isArray(v)) return [];
            return v.filter(x => typeof x === 'string' && x.length > 0 && x.length <= 16).slice(0, 12);
        } catch (e) { return []; }
    };

    // 絵文字ピッカー (強化15)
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
        b.onclick = () => {
            const s = input.selectionStart || input.value.length;
            const en = input.selectionEnd || s;
            input.value = input.value.slice(0, s) + em + input.value.slice(en);
            input.focus();
            input.selectionStart = input.selectionEnd = s + em.length;
            let recents = gtLoadRecentEmojis();
            recents = [em].concat(recents.filter(x => x !== em)).slice(0, 12);
            try { localStorage.setItem('gakutalk:recentEmojis', JSON.stringify(recents)); } catch (e) { /* 無視 */ }
            renderEmojis();
            gtSaveDraft();
            gtAutoGrowComposer();
        };
        return b;
    };
    document.getElementById('btn-emoji').addEventListener('click', () => {
        if (emojiPanel.classList.contains('hidden')) { renderEmojis(); emojiPanel.classList.remove('hidden'); }
        else emojiPanel.classList.add('hidden');
    });

    // 音声メッセージ (強化20)
    document.getElementById('btn-record').addEventListener('click', gtStartRecording);
    document.getElementById('btn-recording-send').addEventListener('click', () => { gtRecSend = true; gtStopRecording(); });
    document.getElementById('btn-recording-cancel').addEventListener('click', () => { gtRecSend = false; gtStopRecording(); });

    // 投票 (強化10)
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

    // 検索 (強化7)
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

    // お知らせのみ表示 (強化11)。有効表示バーと解除ボタンも連動させる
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

    // パネル類
    document.getElementById('btn-bookmarks').addEventListener('click', renderBookmarksPanel);
    document.getElementById('btn-read-receipts').addEventListener('click', () => {
        gtOpenSidePanel('既読状況', 'receipts');
        renderReceipts();
    });
    // メンバー (招待) パネル (v3.10)
    document.getElementById('btn-invite-member').addEventListener('click', gtOpenMembersPanel);
    document.getElementById('btn-close-side-panel').addEventListener('click', gtCloseSidePanel);
    // Escape キーでもサイドパネルを閉じられるようにする (× が押せない状況への備え)
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const panel = document.getElementById('side-panel');
        if (panel && !panel.classList.contains('hidden')) gtCloseSidePanel();
    });

    // DM
    document.getElementById('btn-new-dm').addEventListener('click', gtOpenDmPicker);
    document.getElementById('btn-close-dm-picker').addEventListener('click', () => {
        document.getElementById('dm-picker').classList.add('hidden');
    });

    // チャンネルの説明 (強化17)
    document.getElementById('channel-topic').addEventListener('click', gtEditTopic);

    // ブラウザ通知の許可はユーザー操作のタイミングで求める (強化16)
    document.addEventListener('pointerdown', () => {
        try {
            if (window.Notification && Notification.permission === 'default') {
                Notification.requestPermission().catch(() => {});
            }
        } catch (e) { /* 無視 */ }
    }, { once: true });
}

// Meeting
function startMeeting() {
    if (!currentChannelId || isDmMode || isInvitedMode) return;
    const url = `meeting.html?groupId=${encodeURIComponent(currentGroupId)}&channelId=${encodeURIComponent(currentChannelId)}`;
    const win = window.open(url, '_blank', 'noopener,width=1200,height=800');
    if (!win) showDialog('会議画面を開けませんでした。ブラウザのポップアップブロックを解除して、もう一度お試しください。');
}
