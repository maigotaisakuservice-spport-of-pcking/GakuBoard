// js/meeting.js

const urlParams = new URLSearchParams(window.location.search);
const groupId = urlParams.get('groupId');
const channelId = urlParams.get('channelId');
// URLの ?mode= は信頼しない。役割はログイン中ユーザーの Firestore プロフィールから決める。
let peer = null;
let myStream = null;
let myId = null;
let userData = null;
let currentUser = null;
let isTeacher = false; // プロフィール読込後に確定する。読めなければ入室を拒否する (M-2)

const peers = {}; // pid -> call
const MAX_PEER_CONNECTIONS = 30; // 同時接続数の上限 (着信・発信共通)
const pendingIncomingCalls = new Map(); // pid -> { call, timer } 参加者スナップショット反映待ちの着信
let peerTornDown = false; // 退出・終了・退出処分で Peer/メディアを破棄済みか
let profileRejected = false; // プロフィール不備で入室を拒否済みか (サインアウト時の二重処理防止)
// M-4: 参加者の氏名・先生判定は自己申告の参加者文書ではなく users 文書で検証する。
// uid -> { name, role, isTeacher, blocked } / null (取得不可)。取得不可の間は
// 先生扱いせず、氏名も自己申告値を使わない。
const verifiedProfiles = new Map();
const verifiedProfileCheckedAt = new Map();
const verifiedProfilePending = new Set();
let isMicOn = true;
let isCamOn = isTeacher;
let isSharing = false;

// --- 会議強化の状態 ---
let isHandRaised = false; // 自分の挙手状態 (参加者文書の handRaised と同期)
const participantsState = new Map(); // pid -> 参加者文書データ (鮮度内の参加者のみ。自分を含む)
let participantsInitialized = false; // 初回スナップショット済みか (参加/退出トーストの判定用)
let prevActiveIds = new Set(); // 前回スナップショットの参加中 pid 集合
const sharingPrev = new Map(); // pid -> 前回の isSharing (共有開始/停止の検知用)
let pinnedKey = null; // ピン留め中のタイル ('local' または pid)。null は未ピン
let pinnedAuto = false; // ピンが画面共有による自動ピンかどうか
let pinnedOriginalIndex = -1; // ピンしたタイルのグリッド内元の位置 (戻すときに使う)
let meetingStartTime = null; // 自分が参加した時刻 (経過時間表示用)
let elapsedTimer = null;
let meetingDocUnsub = null; // 会議文書 (終了フラグ) の購読解除用
let participantsUnsub = null; // 参加者コレクションの購読解除用
let meetingEnded = false; // 終了フラグを検知済みか

// --- 会議強化 第2弾の状態 ---
let meetingDocData = null; // 会議文書の最新データ (muteRequests / removedUids / spotlightUid / lobby 等)
let lastParticipantsSnap = null; // 参加者スナップショットの再処理用
let lastAdmissionSignature = null; // 入室状態に関わる会議文書フィールドの署名 (変化時のみ再処理)
const waitingState = new Map(); // pid -> 参加者文書データ (鮮度内だが未入室 = 待機中)
let selfAdmitted = true; // 自分が入室済みか (待機室が有効な場合のみ false になりうる)
let handQueueNumbers = new Map(); // pid -> 挙手キューの順番 (1始まり)
let hasJoined = false; // PeerJS 再接続時に joinMeetingRoom を再実行しないためのガード
// チャット
let chatUnsub = null;
let chatInitialized = false;
let chatOpen = false;
let chatUnread = 0;
const chatSeenIds = new Set();
// ホスト機能
let pendingMuteRequestAt = 0; // 表示中のミュート依頼の時刻
let lastMuteRequestAt = 0; // 処理済み (ミュート/却下) のミュート依頼の時刻
let lastMuteCleanupSig = ''; // ミュート依頼クリーンアップの二重書き込み防止
let removedHandled = false; // 退出させられた場合の処理済みフラグ
let prevSpotlightUid = null; // 前回の指名先 uid
let pinnedSpotlight = false; // 現在のピンが指名によるものか
// 発言者ハイライト / 接続品質
const audioMonitors = new Map(); // key ('local' or pid) -> { source, analyser, data }
let sharedAudioCtx = null;
let speakerTimer = null;
const qualityState = new Map(); // pid -> 'good' | 'mid' | 'bad'
let qualityTimer = null;
// 録画
let mediaRecorder = null;
let recordedChunks = [];
let recordingStartAt = null;
let recordingTimer = null;
// ライブ字幕 (実験的)
let captionOn = false;
let captionRecognition = null;
let ownCaptionText = '';
let ownCaptionAt = 0;
let captionSentText = '';
let captionFlushTimer = null;
let captionSweepTimer = null;
const CAPTION_FRESH_MS = 9000;
// リアクション
const reactionPrevAt = new Map(); // key -> lastReaction.at (表示済み判定)

// Optimization logic:
// 38 people mesh is impossible. We implement "Teacher/Speaker Broadcast" logic.
// All students start with camera OFF.
// Only the Teacher and those with camera explicitly ON send video.

// Phase C: Firebase 初期化 (モジュール) の完了後に登録する
window.__firebaseReady.then(() => {
auth.onAuthStateChanged(async user => {
    if (profileRejected) return;
    if (user) {
        currentUser = user;
        let doc;
        try {
            doc = await db.collection('users').doc(user.uid).get();
        } catch (e) {
            console.error(e);
            await rejectMeetingProfile(e && e.code === 'permission-denied'
                ? 'アカウント情報が見つかりませんでした。招待が完了しているか確認し、学校の管理者に連絡してください。ログイン画面に戻ります。'
                : 'アカウント情報の読み込みに失敗しました。通信環境を確認して、ログインし直してください。\n(' + (e && e.message ? e.message : e) + ')');
            return;
        }
        // M-2: プロフィール必須。無い/停止中/ロック中/保護者/不明ロールは
        // 生徒扱いで入室させず、サインアウトしてログイン画面へ戻す。
        if (!doc.exists) {
            await rejectMeetingProfile('アカウント情報が見つかりませんでした。招待が完了しているか確認し、学校の管理者に連絡してください。ログイン画面に戻ります。');
            return;
        }
        userData = doc.data() || {};
        if (userData.locked === true) {
            await rejectMeetingProfile('このアカウントは緊急停止中です。学校の管理者にお問い合わせください。');
            return;
        }
        if (userData.suspended === true) {
            await rejectMeetingProfile('このアカウントは利用停止中です。学校の管理者に連絡してください。');
            return;
        }
        if (userData.role === 'parent') {
            await rejectMeetingProfile('保護者アカウントは終了しました。お子さんのアカウントからご覧ください。');
            return;
        }
        if (!['student', 'teacher', 'school_admin', 'tenant_admin', 'super_admin'].includes(userData.role)) {
            await rejectMeetingProfile('アカウントの種類を確認できませんでした。学校の管理者にお問い合わせください。');
            return;
        }
        // 別タブでは鍵キャッシュが無いため、描画・参加前に鍵を確保する
        if (window.gbEnsureKey) {
            var keyOk = await window.gbEnsureKey(user, userData);
            if (!keyOk) {
                await rejectMeetingProfile('データを安全に扱う準備ができていないため入室できません。再ログインしてください。直らない場合は学校の管理者に連絡してください。');
                return;
            }
            if (window.FieldCrypto && window.FieldCrypto.isEncryptedValue(userData.name)) {
                var fresh = await db.collection('users').doc(user.uid).get();
                if (fresh.exists) userData = fresh.data() || userData;
            }
        }
        if (!userData.name && userData.displayName) userData.name = userData.displayName; // 管理者作成アカウントは displayName のみの場合がある
        isTeacher = userData.role === 'teacher' || userData.role === 'school_admin' || userData.role === 'tenant_admin' || userData.role === 'super_admin';
        isCamOn = isTeacher;
        // 参加直後から自分のタイルにカメラ状態を表示する (生徒はOFF表示)
        updateLocalPreview();
        // 会議の全員終了はホスト/先生・管理者のみ (ルール上も meetings 文書の
        // update は先生・学校管理者・テナント管理者・スーパー管理者に限られる)
        if (isTeacher) {
            const endBtn = document.getElementById('btn-end-meeting');
            if (endBtn) endBtn.classList.remove('hidden');
        }
        init();
    } else { window.location.href = 'login.html'; }
});
});


// js/auth.js の clearLocalUserData と同じ利用者キーの消去 (この画面は
// auth.js を読み込まないため、拒否時サインアウト用に最小限を持つ)。
function clearLocalUserKeys() {
    var prefixes = ['gakutalk:', 'gtdraft:', 'gb-sos-last-sent:'];
    var exact = ['gb-qa-role', 'gb-role', 'gb_role', 'gakuboard-role', 'userRole', 'role',
            '_gb_tk_v1', '_gb_tk_tenant_v1', '_gb_mfa_v1'];
    try { if (window.FieldCrypto) window.FieldCrypto.clearKeys(); } catch (e) {}
    try { if (window.AdminMfa) window.AdminMfa.clear(); } catch (e) {}
    [window.sessionStorage, window.localStorage].forEach(function (storage) {
        try {
            Object.keys(storage).forEach(function (k) {
                if (exact.indexOf(k) !== -1 || prefixes.some(function (p) { return k.indexOf(p) === 0; })) {
                    storage.removeItem(k);
                }
            });
        } catch (e) { /* 使えない環境では無視 */ }
    });
}

// M-2: プロフィール不備時の共通拒否処理 (案内 -> サインアウト -> ログイン画面)
async function rejectMeetingProfile(message) {
    profileRejected = true;
    const roomEl = document.getElementById('room-name');
    if (roomEl) roomEl.textContent = '入室できません';
    if (typeof showDialog === 'function') {
        await showDialog(message);
    }
    try { await auth.signOut(); } catch (e) { /* 遷移は続ける */ }
    clearLocalUserKeys();
    window.location.href = 'login.html';
}

// 自分の映像タイルの初期表示・状態表示を実状態に合わせる。
// 生徒はカメラOFFで参加する設計のため、参加直後は真っ黒なタイルではなく
// 「カメラはオフです」を表示し、カメライボタンもOFF状態に合わせる。
// カメラ/画面共有の映像トラックがあるときはローカル映像を表示する。
function updateLocalPreview() {
    const videoEl = document.getElementById('local-video');
    const note = document.getElementById('local-cam-off-note');
    if (videoEl && myStream && videoEl.srcObject !== myStream) {
        videoEl.srcObject = myStream;
    }
    const hasVideo = !!(myStream && myStream.getVideoTracks().some(t => t.readyState === 'live'));
    if (note) {
        // カメラ・マイク自体が使えない案内 (local-no-media) と重ねない
        const noMedia = document.getElementById('local-no-media');
        note.classList.toggle('hidden', hasVideo || !!noMedia);
        if (!hasVideo && !noMedia) {
            const title = document.getElementById('local-cam-off-title');
            const sub = document.getElementById('local-cam-off-sub');
            if (isCamOn) {
                if (title) title.textContent = 'カメラを準備しています…';
                if (sub) sub.textContent = '映像が表示されるまでお待ちください';
            } else {
                if (title) title.textContent = 'カメラはオフです';
                if (sub) sub.textContent = '下の「カメラ」ボタンでオンにできます';
            }
        }
    }
    if (videoEl && hasVideo) {
        videoEl.style.display = '';
        const playPromise = videoEl.play && videoEl.play();
        if (playPromise && playPromise.catch) playPromise.catch(() => {});
    }
    // カメライボタンの見た目も初期状態から合わせる (画面共有中は触らない)
    if (!isSharing) {
        const btn = document.getElementById('btn-cam');
        const icon = document.getElementById('icon-cam');
        if (btn) btn.classList.toggle('bg-red-600', !isCamOn);
        if (icon) icon.innerHTML = isCamOn ? '<i class="fa-solid fa-video"></i>' : '<i class="fa-solid fa-video-slash"></i>';
    }
}

async function init() {
    // D14: channelId が無い URL (ブックマーク等からの直接アクセス) では doc(null) で
    // 例外になるため、初期化前に分かりやすいエラーで案内する。
    if (!channelId) {
        document.getElementById('room-name').textContent = '会議の指定が正しくありません';
        if (typeof showDialog === 'function') {
            await showDialog('会議の指定が正しくありません。ダッシュボードから入り直してください。');
        }
        window.location.href = isTeacher ? 'teacher-dashboard.html' : 'student-dashboard.html';
        return;
    }
    // PeerJS の読み込み失敗時はカメラを点ける前に案内して戻る
    // (カメラ・マイクを掴んだまま無言で止まらないようにする)。
    if (typeof Peer === 'undefined') {
        document.getElementById('room-name').textContent = '接続できません';
        if (typeof showDialog === 'function') {
            await showDialog('会議の接続プログラムを読み込めませんでした。通信環境を確認して、入り直してください。');
        }
        window.location.href = isTeacher ? 'teacher-dashboard.html' : 'student-dashboard.html';
        return;
    }
    document.getElementById('room-name').textContent = "接続準備中...";
    try {
        // Reduced resolution for scalability
        myStream = await acquireLocalStream();
        document.getElementById('local-video').srcObject = myStream;
        updateLocalPreview();
        attachAudioMonitor('local', myStream);
    } catch (e) {
        console.warn("Media failed", e);
        // カメラ/マイクが無い環境では壊れた映像タイルの代わりに案内を出す
        const videoEl = document.getElementById('local-video');
        if (videoEl) videoEl.style.display = 'none';
        const container = document.getElementById('local-video-container');
        if (container && !document.getElementById('local-no-media')) {
            const note = document.createElement('div');
            note.id = 'local-no-media';
            note.className = 'text-gray-400 text-sm text-center py-8';
            note.textContent = 'カメラ・マイクが利用できません（音声のみで参加します）';
            container.insertBefore(note, container.firstChild);
        }
        updateLocalPreview();
    }

    peer = new Peer({ host: '0.peerjs.com', port: 443, secure: true });
    // PeerJS への接続が確立しないまま放置されると「接続準備中...」のまま
    // 原因不明になるため、タイムアウトとエラーを明示する。
    const peerOpenTimeout = setTimeout(() => {
        if (!myId) {
            const roomEl = document.getElementById('room-name');
            if (roomEl) roomEl.textContent = '接続できません（ネットワークを確認してください）';
            if (typeof showDialog === 'function') {
                showDialog('会議サーバーに接続できませんでした。ネットワーク環境を確認して、入り直してください。');
            }
        }
    }, 15000);
    peer.on('open', id => {
        clearTimeout(peerOpenTimeout);
        myId = id;
        if (!hasJoined) {
            hasJoined = true;
            joinMeetingRoom();
        } else {
            // 再接続が成功した: 既存の通話は切れているため張り直す
            showReconnectBanner(false);
            Object.keys(peers).forEach(pid => removeVideoStream(pid));
            sendPresenceHeartbeat();
            if (lastParticipantsSnap) processParticipantsSnapshot(lastParticipantsSnap);
            showToast('再接続しました');
        }
    });
    peer.on('disconnected', () => {
        if (peerTornDown) return;
        // シグナリング切断: 同じ Peer ID のまま再接続を試みる
        showReconnectBanner(true);
        try { peer.reconnect(); } catch (e) { console.warn('Peer reconnect failed:', e); }
    });
    peer.on('close', () => {
        if (peerTornDown) return;
        showReconnectBanner(true, '接続が切断されました。ページを再読み込みしてください。');
    });
    peer.on('error', err => {
        console.error('Peer error:', err);
        const roomEl = document.getElementById('room-name');
        if (roomEl) roomEl.textContent = '接続エラーが発生しました';
    });
    peer.on('call', call => {
        handleIncomingCall(call);
    });

    // ライブ字幕: Web Speech API に対応するブラウザでのみボタンを出す
    if (window.SpeechRecognition || window.webkitSpeechRecognition) {
        const captionBtn = document.getElementById('btn-caption');
        if (captionBtn) captionBtn.classList.remove('hidden');
    }

    // ピン留め: タイルのクリックでステージ表示/解除 (イベント委譲で一括登録)
    const mainEl = document.getElementById('meeting-main');
    if (mainEl && !mainEl.dataset.pinHandlerAttached) {
        mainEl.dataset.pinHandlerAttached = '1';
        mainEl.addEventListener('click', e => {
            const wrapper = e.target.closest('.video-wrapper');
            if (!wrapper) return;
            const key = wrapper.id === 'local-video-container'
                ? 'local'
                : (wrapper.id.startsWith('video-wrapper-') ? wrapper.id.substring('video-wrapper-'.length) : null);
            if (key) togglePin(key);
        });
    }
}

// 参加者の鮮度判定: 最終活動からこの秒数以内なら「現在参加中」とみなす。
// beforeunload が発火せずに残った過去セッションの presence を数えないため。
// バックグラウンドタブではタイマーが絞られハートビートが遅延するため、
// 旧値 120秒では参加中なのに鮮度切れになることがあった。180秒に広げて耐性を上げる。
// 負荷削減 (Spark の書き込み上限対策): ハートビート間隔は 20秒→60秒に広げた
// (自分の presence 書き込みは 1/3)。鮮度窓 180秒 = ハートビート 3回分を確保し、
// バックグラウンドタブのタイマー絞り (Chrome では約1分間隔) でも鮮度切れしない。
// 可視に戻ったタイミングでは即時ハートビートを打つ (visibilitychange)。
const PRESENCE_FRESH_MS = 540 * 1000; // 2026-12-26 クォータ削減: ハートビート180秒×3
const PRESENCE_HEARTBEAT_MS = 180 * 1000; // 60→180秒: 参加者全員購読への増幅を1/3に
let presenceHeartbeat = null;
let lastHeartbeatSentAt = 0;

// ハートビート本体 (定期実行と visibilitychange からの即時実行で共用)
// 直近 (間隔の半分未満) に送ったばかりなら二重書き込みを避けて省略する
// (定期タイマーと visibilitychange / 再接続時の即時実行が重なった場合)。
function sendPresenceHeartbeat() {
    if (!myId || !channelId) return;
    const now = Date.now();
    if (now - lastHeartbeatSentAt < PRESENCE_HEARTBEAT_MS / 2) return;
    lastHeartbeatSentAt = now;
    db.collection('meetings').doc(channelId).collection('participants').doc(myId).set(
        { lastActive: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true }
    ).catch(e => console.warn('Presence heartbeat failed:', e));
}

function isPresenceFresh(data) {
    if (!data) return false;
    const ts = data.lastActive;
    // サーバータイムスタンプ反映待ち (書き込み直後) は参加中とみなす
    if (!ts) return true;
    const ms = typeof ts.toMillis === 'function' ? ts.toMillis() : (ts.seconds ? ts.seconds * 1000 : 0);
    if (!ms) return true;
    return (Date.now() - ms) <= PRESENCE_FRESH_MS;
}

// 公開プロフィール (氏名・role・schoolId のみ) の同期。
// 会議画面は js/auth.js を読み込まないため、ここに同等の処理を持つ
// (ログイン画面経由の同期は js/auth.js の syncPublicProfile)。
function syncOwnPublicProfile(schoolIdOverride) {
    try {
        if (!currentUser || !userData || !userData.role) return;
        const aff0 = (Array.isArray(userData.affiliations) && userData.affiliations[0]) || {};
        const tenantId = userData.tenantId || aff0.tenantId || null;
        if (tenantId && window.FieldCrypto) window.FieldCrypto.setCurrentTenant(tenantId);
        db.collection('publicProfiles').doc(currentUser.uid).set({
            name: userData.name || currentUser.displayName || '',
            role: userData.role,
            schoolId: schoolIdOverride || userData.schoolId || aff0.schoolId || null,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        }).catch(e => console.warn('Failed to sync public profile:', e));
    } catch (e) { console.warn('Failed to sync public profile:', e); }
}

async function joinMeetingRoom() {
    // URL の groupId/channelId を信頼しない: チャンネル文書を読み、
    // クラス・学校・テナントが自分の所属と一致する場合のみ会議を開始する
    // (他クラス channelId の先取り・学校全体化による乗っ取り防止)。
    let channelData = null;
    try {
        const chSnap = await db.collection('channels').doc(channelId).get();
        channelData = chSnap && chSnap.exists ? chSnap.data() : null;
    } catch (e) {
        console.warn('Channel verification failed:', e);
    }
    const affCheck = (userData && Array.isArray(userData.affiliations) && userData.affiliations[0]) || {};
    const myClassIds = [userData && userData.classId]
        .concat((userData && Array.isArray(userData.affiliations) ? userData.affiliations : [])
            .map(a => a && a.classId))
        .filter(Boolean);
    const mySchoolIds = [userData && userData.schoolId, affCheck.schoolId].filter(Boolean);
    const myTenantIds = [userData && userData.tenantId, affCheck.tenantId].filter(Boolean);
    const isAdminRole = ['school_admin', 'tenant_admin', 'super_admin'].includes(userData && userData.role);
    const channelOk = !!channelData && channelData.type !== 'dm'
        && (!channelData.classId || myClassIds.includes(channelData.classId) || isAdminRole)
        && (!groupId || !channelData.classId || groupId === channelData.classId)
        && (!channelData.schoolId || mySchoolIds.includes(channelData.schoolId)
            || userData.role === 'tenant_admin' || userData.role === 'super_admin')
        && (!channelData.tenantId || myTenantIds.includes(channelData.tenantId)
            || userData.role === 'super_admin');
    if (!channelOk) {
        document.getElementById('room-name').textContent = '入室できません';
        if (typeof showDialog === 'function') {
            await showDialog('この会議のチャンネルを確認できないため入室できません。削除されているか、所属していないクラス・学校の会議の可能性があります。GAKU-Talk から開き直してください。');
        }
        teardownPeerAndMedia();
        window.location.href = isTeacher ? 'teacher-dashboard.html' : 'student-dashboard.html';
        return;
    }
    const meetingRef = db.collection('meetings').doc(channelId);
    // ルールは参加者の読み取りを「親 meetings 文書の schoolId」で判定するため、親文書を必ず用意する。
    // 作成・更新できるのは先生・管理者のみ (ルール)。生徒の場合は失敗しても参加処理は続行する。
    // 親文書の確定を待ってから参加登録と購読を始める (同時に走らせると親が無い
    // 状態で読み取りが拒否されることがあるため)。
    const parentData = {
        classId: channelData.classId || null,
        channelId: channelId,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    // トップレベルに schoolId / tenantId が無く affiliations のみを持つ
    // ユーザーでも親文書に所属を付けられるよう、先頭要素で代替する。
    // 所属の無い親文書は作れず (ルール)、参加者一覧が取得エラーになるため。
    const aff0 = (userData && Array.isArray(userData.affiliations) && userData.affiliations[0]) || {};
    const mySchoolId = (userData && userData.schoolId) || aff0.schoolId;
    const myTenantId = (userData && userData.tenantId) || aff0.tenantId;
    if (channelData.schoolId) parentData.schoolId = channelData.schoolId;
    else if (mySchoolId) parentData.schoolId = mySchoolId;
    // tenantId は作成時に必ず送る (所属不明な管理者等は null)。
    // 既存文書がある場合はその値をそのまま送り、所属の付け替えをしない。
    // 既存文書に tenantId が無い旧文書へ後付けすると update の所属不変
    // ルールで拒否されるため、その場合だけ送らない。
    parentData.tenantId = channelData.tenantId || myTenantId || null;
    // 会議の開始/再開の記録: 文書が無い、または前回が終了済みのときだけ
    // 終了フラグを解除し、開始者 (ホスト) を記録する。開催中の会議に途中
    // 参加した場合は既存の開始記録に触れない。
    let startedMeeting = false;
    let existing = null;
    try {
        const existingSnap = await meetingRef.get();
        existing = existingSnap && existingSnap.exists ? existingSnap.data() : null;
        if (existing) meetingDocData = existing;
    } catch (e) {
        // 親文書がまだ無い場合、ルール上 get が拒否されることがある
        // (存在しない文書は所属判定ができないため)。その場合も「新規開始」
        // として開始記録フィールドを付けて作成を試みる。付けないと生徒の
        // create 条件 (ended / hostUid 等が必須) を満たせず親文書を作れず、
        // 参加者一覧が恒常的に取得できなくなる。親が実在して読めないだけの
        // 場合は merge セットが update として拒否されるだけで実害はない。
        console.warn('Meeting parent doc read skipped:', e);
    }
    if (!existing || existing.ended) {
        parentData.ended = false;
        parentData.startedAt = firebase.firestore.FieldValue.serverTimestamp();
        parentData.hostUid = currentUser.uid;
        parentData.createdBy = currentUser.uid; // M-7: 作成者本人判定用 (hostUid と同値)
        parentData.hostName = userData.name || '';
        // 前回の会議のホスト機能の状態 (指名・ミュート依頼・退出リスト) は引き継がない
        parentData.spotlightUid = null;
        // muteRequests の削除は既存文書がある場合のみ (新規作成では不要で、
        // 生徒 create の許可フィールド一覧にも含まれない)
        if (existing) parentData.muteRequests = firebase.firestore.FieldValue.delete();
        parentData.removedUids = [];
        startedMeeting = true;
    }
    if (existing) {
        if ('tenantId' in existing) parentData.tenantId = existing.tenantId;
        else delete parentData.tenantId;
    }
    let parentSetOk = false;
    try {
        await meetingRef.set(parentData, { merge: true });
        parentSetOk = true;
    } catch (e) {
        console.warn('Meeting parent doc setup skipped:', e);
    }
    // 会議を新規に開始した本人だけが、チャンネルへ開始通知を1回投稿する
    if (startedMeeting && parentSetOk) postMeetingStartMessage();

    // 待機室: 現時点の会議文書から自分の入室状態を先に確定させる
    selfAdmitted = computeSelfAdmitted();
    if (!selfAdmitted) updateWaitingOverlay();

    // 公開プロフィール (氏名・role・schoolId のみ) を同期する。生徒は他人の
    // users 文書を読めないため、参加者表示の検証はこの文書で行う。
    syncOwnPublicProfile(mySchoolId || undefined);

    // 自分の参加登録 (ホスト自身も参加者に含める)
    try {
        // 本人性はルールで本人一致が強制される userId のみで表す。uid フィールドは
        // ルールで照合されず詐称できるため書かない (読み側も参照しない)。
        await meetingRef.collection('participants').doc(myId).set({
            userId: currentUser.uid, name: userData.name, isTeacher, isCameraOn: isCamOn, isMicOn,
            handRaised: false, isSharing: false, waiting: !selfAdmitted,
            lastActive: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        // D14: 参加登録の失敗は無言にしない (親文書未作成などで拒否される場合がある)。
        // 入室自体はできているため、参加者一覧に出ない旨だけを伝える。
        console.error('Participant registration failed:', e);
        if (typeof showDialog === 'function') {
            showDialog('参加者一覧への登録に失敗しました。入室はできていますが、他の参加者に表示されません。\n(' + (e && e.message ? e.message : e) + ')');
        }
    }

    // 参加中を示す (接続準備中表示を解除する)
    const roomEl = document.getElementById('room-name');
    if (roomEl) roomEl.textContent = '会議中';

    // 経過時間表示 (自分が参加してからの時間)
    meetingStartTime = Date.now();
    updateElapsedTime();
    if (elapsedTimer) clearInterval(elapsedTimer);
    elapsedTimer = setInterval(updateElapsedTime, 1000);

    // 会議文書の購読: ホストが「全員終了」を押すと ended が立つので、
    // 全参加者の画面に終了表示を出す (読み取りは所属校の全員に許可されている)。
    if (meetingDocUnsub) meetingDocUnsub();
    meetingDocUnsub = meetingRef.onSnapshot(doc => {
        if (!doc || !doc.exists) return;
        const data = doc.data() || {};
        meetingDocData = data;
        if (data.ended && !meetingEnded) {
            meetingEnded = true;
            if (presenceHeartbeat) { clearInterval(presenceHeartbeat); presenceHeartbeat = null; }
            // H-1: 終了時は Peer を破棄し全トラックを止める (カメラ・マイクを解放)
            teardownPeerAndMedia();
            const overlay = document.getElementById('meeting-ended-overlay');
            if (overlay) overlay.classList.remove('hidden');
        } else if (!data.ended && meetingEnded) {
            if (peerTornDown) {
                // 終了時に接続を破棄済みのため、その場では再開できない。
                // 終了表示のまま入り直しを案内する。
                showToast('会議が再開されました。入り直してください');
            } else {
                meetingEnded = false;
                const overlay = document.getElementById('meeting-ended-overlay');
                if (overlay) overlay.classList.add('hidden');
                if (!presenceHeartbeat) {
                    presenceHeartbeat = setInterval(sendPresenceHeartbeat, PRESENCE_HEARTBEAT_MS);
                    sendPresenceHeartbeat();
                }
            }
        }
        // --- 会議強化 第2弾: ミュート依頼・退出・指名・待機室 ---
        handleMeetingDocFeatures(data);
        const admittedNow = computeSelfAdmitted();
        const admittedChanged = admittedNow !== selfAdmitted;
        if (admittedChanged) {
            selfAdmitted = admittedNow;
            updateWaitingOverlay();
            if (selfAdmitted) updatePresence({ waiting: false });
            flushPendingIncomingCalls();
        }
        const sig = admissionSignature(data);
        if (admittedChanged || sig !== lastAdmissionSignature) {
            lastAdmissionSignature = sig;
            if (lastParticipantsSnap) processParticipantsSnapshot(lastParticipantsSnap);
        }
    }, err => { console.warn('Meeting doc watch failed:', err); });

    // ハートビート: 定期的に最終活動を更新し、自分の presence を生かす。
    if (presenceHeartbeat) clearInterval(presenceHeartbeat);
    presenceHeartbeat = setInterval(sendPresenceHeartbeat, PRESENCE_HEARTBEAT_MS);
    // バックグラウンドに回ったタブではタイマーが絞られハートビートが遅れるため、
    // 可視に戻ったタイミングで即時ハートビートを打って鮮度切れを防ぐ。
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') sendPresenceHeartbeat();
    });

    // 古い presence (過去セッションの残存) をベストエフォートで掃除する。
    // 他人の文書を消せるのは先生・管理者のみ (ルール)。生徒は消せないため、
    // 負荷削減として掃除の読み取り自体を先生・管理者の入室時に限る (生徒の
    // 入室では参加者全件の読み取りを行わない)。掃除されなくても数え方は
    // 鮮度フィルタで正しくなる。
    if (isTeacher) {
        meetingRef.collection('participants').get().then(snap => {
            snap.forEach(doc => {
                if (!isPresenceFresh(doc.data())) {
                    doc.ref.delete().catch(() => {});
                }
            });
        }).catch(() => {});
    }

    subscribeParticipants(meetingRef);

    // 会議内チャット (GAKU-Talk の同じチャンネル) の購読を開始する
    initChat();

    // 接続品質の定期チェックと、字幕の鮮度チェックを開始する
    if (qualityTimer) clearInterval(qualityTimer);
    qualityTimer = setInterval(updateConnectionQuality, 5000);
    if (captionSweepTimer) clearInterval(captionSweepTimer);
    captionSweepTimer = setInterval(refreshRemoteCaptions, 2000);

    const removePresence = () => { meetingRef.collection('participants').doc(myId).delete().catch(() => {}); };
    window.addEventListener('beforeunload', removePresence);
    // beforeunload が発火しない環境でも除去を試みる
    window.addEventListener('pagehide', removePresence);
}

// 参加者一覧の購読。親会議文書がまだ無い (生徒が先生より先に入った) 等で
// 読み取りが拒否されると onSnapshot はエラーで終了し、二度と回復しない。
// そのためエラー時は間隔を空けて購読し直す (親文書ができれば通る)。
// 負荷対策: 再試行は 5秒→最大30秒の間隔で、成功したら間隔を戻す。
let participantsRetryMs = 5000;
let participantsRetryTimer = null;
let participantsErrorCount = 0;
function subscribeParticipants(meetingRef) {
    if (participantsUnsub) participantsUnsub();
    participantsUnsub = meetingRef.collection('participants').onSnapshot(snap => {
        participantsRetryMs = 5000;
        participantsErrorCount = 0;
        processParticipantsSnapshot(snap);
    }, err => {
        console.error(err);
        participantsErrorCount++;
        // 恒常的な権限エラー等で取得できないまま「取得中」と表示し続けない。
        // 再購読自体は続ける (親文書ができれば回復するため)。
        document.getElementById('participant-count').textContent =
            participantsErrorCount >= 3 ? '参加者: 取得できません' : '参加者: 取得中...';
        if (participantsRetryTimer) clearTimeout(participantsRetryTimer);
        participantsRetryTimer = setTimeout(() => subscribeParticipants(meetingRef), participantsRetryMs);
        participantsRetryMs = Math.min(participantsRetryMs * 2, 30000);
    });
}

function connectToNewUser(pid) {
    if (!peer || peerTornDown || meetingEnded || removedHandled || !selfAdmitted) return;
    if (!pid || pid === myId || peers[pid] || pendingIncomingCalls.has(pid)) return;
    if (!participantsState.has(pid)) return; // 入室済み参加者にのみ発信する
    if (Object.keys(peers).length >= MAX_PEER_CONNECTIONS) return;
    const call = peer.call(pid, myStream);
    if (call) { call._gbOutgoing = true; handleIncomingStream(call); }
}

// H-1: 着信は入室済み参加者集合 (participantsState の peerId) に含まれる
// 相手にのみ応答する。参加者スナップショットの反映遅れで正規参加者の着信を
// 落とさないよう、未確認の着信は短時間だけ保留して集合に入れば応答し、
// 入らなければ切断する。待機中と判明している相手・上限超過は即切断する。
function isAdmittedPeer(pid) {
    return !!pid && pid !== myId && selfAdmitted && !meetingEnded && !removedHandled
        && !peerTornDown && participantsState.has(pid);
}

function handleIncomingCall(call) {
    const pid = call && call.peer;
    const reject = () => { try { call.close(); } catch (e) {} };
    if (!pid || pid === myId || peerTornDown || meetingEnded || removedHandled) { reject(); return; }
    if (pendingIncomingCalls.has(pid)) { reject(); return; }
    if (peers[pid]) {
        // 双方が同時に発信した競合 (glare): peerId の大小で残す側を決める。
        // 自分が小さい側なら自分の発信を残して着信を切り、大きい側なら
        // 自分の発信を切って着信に応答する (両方切れる事態を防ぐ)。
        const existing = peers[pid];
        if (!existing._gbOutgoing || (myId && myId < pid)) { reject(); return; }
        delete peers[pid];
        try { existing.close(); } catch (e) {}
    }
    if (Object.keys(peers).length + pendingIncomingCalls.size >= MAX_PEER_CONNECTIONS) { reject(); return; }
    if (isAdmittedPeer(pid)) { answerIncomingCall(call); return; }
    if (waitingState.has(pid)) { reject(); return; } // 待機室で未承認と判明している相手
    const timer = setTimeout(() => {
        pendingIncomingCalls.delete(pid);
        reject();
    }, 15000);
    pendingIncomingCalls.set(pid, { call, timer });
    call.on('close', () => {
        const pending = pendingIncomingCalls.get(pid);
        if (pending && pending.call === call) {
            clearTimeout(pending.timer);
            pendingIncomingCalls.delete(pid);
        }
    });
}

function answerIncomingCall(call) {
    if (Object.keys(peers).length >= MAX_PEER_CONNECTIONS) {
        try { call.close(); } catch (e) {}
        return;
    }
    call.answer(myStream);
    handleIncomingStream(call);
}

// 参加者集合・入室状態が変わったときに保留中の着信を再判定する
function flushPendingIncomingCalls() {
    Array.from(pendingIncomingCalls.entries()).forEach(([pid, pending]) => {
        if (isAdmittedPeer(pid)) {
            clearTimeout(pending.timer);
            pendingIncomingCalls.delete(pid);
            answerIncomingCall(pending.call);
        } else if (waitingState.has(pid) || meetingEnded || removedHandled || peerTornDown) {
            clearTimeout(pending.timer);
            pendingIncomingCalls.delete(pid);
            try { pending.call.close(); } catch (e) {}
        }
    });
}

// H-1: 退出・終了・退出処分時の後始末。保留中/接続中の通話を全て閉じ、
// Peer を破棄し、ローカルの全トラック (カメラ・マイク・画面共有) を止める。
function teardownPeerAndMedia() {
    if (peerTornDown) return;
    peerTornDown = true;
    pendingIncomingCalls.forEach(pending => {
        clearTimeout(pending.timer);
        try { pending.call.close(); } catch (e) {}
    });
    pendingIncomingCalls.clear();
    Object.keys(peers).forEach(pid => {
        try { peers[pid].close(); } catch (e) {}
        delete peers[pid];
    });
    if (peer) {
        try { peer.destroy(); } catch (e) {}
    }
    if (myStream) {
        myStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
    }
    const videoEl = document.getElementById('local-video');
    if (videoEl) videoEl.srcObject = null;
}

function handleIncomingStream(call) {
    const pid = call.peer;
    if (peers[pid] && peers[pid] !== call) {
        try { call.close(); } catch (e) {}
        return;
    }
    if (!peers[pid] && Object.keys(peers).length >= MAX_PEER_CONNECTIONS) {
        try { call.close(); } catch (e) {}
        return;
    }
    peers[pid] = call;
    call.on('stream', userStream => { addVideoStream(pid, userStream); });
    // 競合解消で差し替えた旧通話の close で新しい通話を消さない
    call.on('close', () => { if (peers[pid] === call) removeVideoStream(pid); });
    call.on('error', () => { if (peers[pid] === call) removeVideoStream(pid); });
}

// M-4: 参加者文書の name / isTeacher は自己申告のため信用しない。
// users 文書で検証できた場合のみその氏名・先生判定を使い、検証できない
// 間 (取得中・ルール上読めない等) は「参加者」表示で先生扱いしない。
// 自分自身はログイン時に読んだ自分のプロフィールで判定する。
function verifiedProfileFor(data) {
    const uid = participantUid(data);
    if (!uid || typeof uid !== 'string') return null;
    if (currentUser && uid === currentUser.uid) {
        return { name: (userData && userData.name) || '', role: userData && userData.role, isTeacher, blocked: false };
    }
    return verifiedProfiles.has(uid) ? verifiedProfiles.get(uid) : null;
}

function effectiveParticipantData(data) {
    if (!data) return data;
    const verified = verifiedProfileFor(data);
    return Object.assign({}, data, {
        name: (verified && verified.name) ? verified.name : '参加者',
        isTeacher: !!(verified && verified.isTeacher && !verified.blocked)
    });
}

// 参加者 uid ごとに公開プロフィール (無ければ users 文書) を1回だけ引いて
// 検証結果をキャッシュする。取得不可 (公開プロフィール未同期等) は5分間
// 再試行しない。検証が終わったら参加者スナップショットを再処理して
// 表示・待機室判定・保留中の着信に反映する。
function ensureVerifiedProfiles(docs) {
    let budget = 100;
    docs.forEach(doc => {
        if (budget <= 0) return;
        const uid = participantUid(doc.data());
        if (!uid || typeof uid !== 'string') return;
        if (currentUser && uid === currentUser.uid) return;
        if (verifiedProfilePending.has(uid)) return;
        if (verifiedProfiles.has(uid)) {
            const cached = verifiedProfiles.get(uid);
            if (cached) return;
            if (Date.now() - (verifiedProfileCheckedAt.get(uid) || 0) < 5 * 60 * 1000) return;
        }
        budget--;
        verifiedProfilePending.add(uid);
        // まず公開プロフィール (氏名・role・schoolId のみ、同校所属者が読める) を
        // 引き、無い場合のみ users 文書へフォールバックする (先生・管理者は読める)。
        db.collection('publicProfiles').doc(uid).get()
        .then(pubDoc => (pubDoc.exists ? pubDoc : db.collection('users').doc(uid).get()),
            // 他人の publicProfiles が無い場合、存在しない文書への get は
            // 権限エラーになる。その場合も users 文書へフォールバックする
            // (読めなければ下の catch で未確認として扱う)。
            () => db.collection('users').doc(uid).get())
        .then(profileDoc => {
            if (!profileDoc.exists) {
                verifiedProfiles.set(uid, null);
                return;
            }
            const profile = profileDoc.data() || {};
            const role = profile.role;
            verifiedProfiles.set(uid, {
                name: String(profile.name || profile.displayName || '').slice(0, 100),
                role,
                isTeacher: ['teacher', 'school_admin', 'tenant_admin', 'super_admin'].includes(role),
                blocked: profile.suspended === true || profile.locked === true || role === 'parent'
                    || !['student', 'teacher', 'school_admin', 'tenant_admin', 'super_admin'].includes(role)
            });
        }).catch(() => {
            verifiedProfiles.set(uid, null);
        }).finally(() => {
            verifiedProfilePending.delete(uid);
            verifiedProfileCheckedAt.set(uid, Date.now());
            if (lastParticipantsSnap) processParticipantsSnapshot(lastParticipantsSnap);
        });
    });
}

// 参加者名の表示形式 (映像タイルの名前タグと揃える)
function formatParticipantName(data) {
    if (!data) return '参加者';
    const effective = effectiveParticipantData(data);
    return effective.isTeacher ? `[先生] ${effective.name}` : effective.name;
}

// ストリーム未到達の参加者向けの、名前だけのプレースホルダタイル。
// PeerJS の stream イベントが来ない参加者 (カメラ・マイクなし等) は映像タイルが
// 生成されず、参加者数だけ増えて姿が見えない状態になっていたための対処。
// 映像が届いたら addVideoStream がこのタイルを映像タイルに差し替える。
function ensurePlaceholderTile(pid, rawData) {
    const data = effectiveParticipantData(rawData);
    const existing = document.getElementById(`video-wrapper-${pid}`);
    if (existing) {
        // 既存がプレースホルダなら名前表示だけ最新化する (映像タイルには触らない)
        if (existing.dataset.placeholder === '1') {
            const nameEl = document.getElementById(`placeholder-name-${pid}`);
            if (nameEl) nameEl.textContent = formatParticipantName(rawData);
            existing.classList.toggle('border-2', !!(data && data.isTeacher));
            existing.classList.toggle('border-yellow-400', !!(data && data.isTeacher));
        }
        return;
    }
    const grid = document.getElementById('video-grid');
    if (!grid) return;
    const wrapper = document.createElement('div');
    wrapper.id = `video-wrapper-${pid}`;
    wrapper.className = "video-wrapper border border-gray-700";
    wrapper.dataset.placeholder = '1';
    if (data && data.isTeacher) wrapper.classList.add('border-2', 'border-yellow-400');

    const body = document.createElement('div');
    body.className = 'absolute inset-0 flex flex-col items-center justify-center text-center px-2';
    const nameEl = document.createElement('div');
    nameEl.id = `placeholder-name-${pid}`;
    nameEl.className = 'text-gray-200 font-bold';
    nameEl.textContent = formatParticipantName(data);
    const note = document.createElement('div');
    note.className = 'text-gray-400 text-sm mt-2';
    note.textContent = 'カメラ・マイクなし';
    body.appendChild(nameEl);
    body.appendChild(note);
    wrapper.appendChild(body);
    grid.appendChild(wrapper);
}

function addVideoStream(pid, stream) {
    const existing = document.getElementById(`video-wrapper-${pid}`);
    if (existing && existing.dataset.placeholder !== '1') return;
    const grid = document.getElementById('video-grid');
    let wrapper;
    if (existing) {
        // プレースホルダタイルを映像タイルに差し替える
        wrapper = existing;
        wrapper.innerHTML = '';
        delete wrapper.dataset.placeholder;
    } else {
        wrapper = document.createElement('div');
        wrapper.id = `video-wrapper-${pid}`;
        wrapper.className = "video-wrapper border border-gray-700";
    }

    const video = document.createElement('video');
    video.id = `video-${pid}`; video.srcObject = stream; video.autoplay = true; video.playsInline = true;

    const nameTag = document.createElement('div');
    nameTag.className = "name-tag"; nameTag.textContent = "...";

    // 負荷削減: 参加者文書の個別購読はしない。名前・カメラ表示は参加者
    // コレクションの購読 (processParticipantsSnapshot) から updateTileStreamState
    // で更新する (個別購読があると各参加者の書き込みが二重に配信され、
    // 読み取りが約2倍になっていた)。
    wrapper.appendChild(video); wrapper.appendChild(nameTag);
    if (!existing) grid.appendChild(wrapper);
    attachAudioMonitor(pid, stream);
    // プレースホルダから差し替えた直後はバッジが消えているため、保持中の状態で付け直す
    if (participantsState.has(pid)) {
        updateTileStreamState(pid, participantsState.get(pid));
        updateTileBadges(pid, participantsState.get(pid));
        updateTileCaption(pid, participantsState.get(pid));
        if (qualityState.has(pid)) updateQualityBadge(pid, qualityState.get(pid));
    }
}

// 映像タイルの名前タグとカメラ表示を参加者データに合わせる
// (参加者コレクションの購読から呼ばれる。プレースホルダには触らない)
function updateTileStreamState(pid, rawData) {
    if (!rawData) return;
    const data = effectiveParticipantData(rawData);
    const wrapper = document.getElementById(`video-wrapper-${pid}`);
    if (!wrapper || wrapper.dataset.placeholder === '1') return;
    const nameTag = wrapper.querySelector('.name-tag');
    if (nameTag) nameTag.textContent = data.isTeacher ? `[先生] ${data.name}` : data.name;
    wrapper.classList.toggle('border-2', !!data.isTeacher);
    wrapper.classList.toggle('border-yellow-400', !!data.isTeacher);
    const video = wrapper.querySelector('video');
    if (video) video.style.display = data.isCameraOn ? 'block' : 'none';
}

function removeVideoStream(pid) {
    const el = document.getElementById(`video-wrapper-${pid}`); if (el) el.remove();
    detachAudioMonitor(pid);
    qualityState.delete(pid);
    if (pinnedKey === pid) {
        // ピン留め中の参加者が退出した場合はステージ表示を解除する
        pinnedKey = null; pinnedAuto = false; pinnedSpotlight = false; pinnedOriginalIndex = -1;
        const stage = document.getElementById('stage-area');
        if (stage) stage.classList.add('hidden');
        const grid = document.getElementById('video-grid');
        if (grid) grid.classList.remove('strip-mode');
    }
    if (peers[pid]) { peers[pid].close(); delete peers[pid]; }
}

function toggleMic() {
    isMicOn = !isMicOn;
    if(myStream) myStream.getAudioTracks().forEach(t => t.enabled = isMicOn);
    document.getElementById('btn-mic').classList.toggle('bg-red-600', !isMicOn);
    document.getElementById('icon-mic').innerHTML = isMicOn ? '<i class="fa-solid fa-microphone"></i>' : '<i class="fa-solid fa-microphone-slash"></i>';
    updatePresence({ isMicOn });
    updateLocalBadges();
}

async function toggleCam() {
    // 映像トラックが入れ替わると録画が壊れるため、録画中なら先に終了する
    if (mediaRecorder && mediaRecorder.state !== 'inactive') { stopRecording(); showToast('映像の切り替えのため録画を終了しました'); }
    isCamOn = !isCamOn;
    if (isCamOn) {
        try {
            const videoStream = await navigator.mediaDevices.getUserMedia({ video: { width: 426, height: 240, frameRate: 15 } });
            const videoTrack = videoStream.getVideoTracks()[0];
            if (myStream) myStream.addTrack(videoTrack);
            else myStream = videoStream; // メディア取得に失敗した環境 (myStream === null) では新しいストリーム自体を採用する
        } catch(e) { isCamOn = false; updateLocalPreview(); return showDialog("カメラを起動できませんでした。ブラウザのアドレスバー付近の設定で、このサイトのカメラを許可し、他のアプリがカメラを使っていないか確認してください。"); }
    } else {
        if (myStream) myStream.getVideoTracks().forEach(t => { t.stop(); myStream.removeTrack(t); });
    }
    if (myStream) {
        replaceStream(myStream);
        const videoEl = document.getElementById('local-video');
        videoEl.srcObject = myStream;
        if (isCamOn) {
            // カメラ・マイクなしで参加していた場合は、案内を消して映像を出す
            videoEl.style.display = '';
            const note = document.getElementById('local-no-media');
            if (note) note.remove();
        }
    }
    document.getElementById('btn-cam').classList.toggle('bg-red-600', !isCamOn);
    document.getElementById('icon-cam').innerHTML = isCamOn ? '<i class="fa-solid fa-video"></i>' : '<i class="fa-solid fa-video-slash"></i>';
    updateLocalPreview();
    updatePresence({ isCameraOn: isCamOn });
    attachAudioMonitor('local', myStream);
    updateLocalBadges();
}

async function toggleShare() {
    // 映像トラックが入れ替わると録画が壊れるため、録画中なら先に終了する
    if (mediaRecorder && mediaRecorder.state !== 'inactive') { stopRecording(); showToast('映像の切り替えのため録画を終了しました'); }
    if (isSharing) {
        // Stop sharing
        if (myStream) myStream.getVideoTracks().forEach(t => { t.stop(); myStream.removeTrack(t); });
        isSharing = false;
        document.getElementById('btn-share').classList.remove('bg-indigo-600');
        updatePresence({ isSharing: false });
        if (pinnedKey === 'local' && pinnedAuto) unpinTile();
        updateLocalBadges();
        // If camera was on, restart it, else just go audio-only
        if (isCamOn) {
            isCamOn = false; toggleCam(); // Re-toggle will do it
        } else if (myStream) {
            replaceStream(myStream);
        }
    } else {
        try {
            const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
            const screenTrack = screenStream.getVideoTracks()[0];
            if (myStream) {
                // Remove existing video tracks if any
                myStream.getVideoTracks().forEach(t => { t.stop(); myStream.removeTrack(t); });
                myStream.addTrack(screenTrack);
            } else {
                // メディア取得に失敗した環境 (myStream === null) では画面共有ストリーム自体を採用する
                myStream = screenStream;
            }
            replaceStream(myStream);
            isSharing = true;
            document.getElementById('btn-share').classList.add('bg-indigo-600');
            updatePresence({ isSharing: true });
            if (!pinnedKey) pinTile('local', true);
            updateLocalBadges();
            screenTrack.onended = () => { if(isSharing) toggleShare(); };
        } catch (e) {
            console.error(e);
            if (e && e.name === 'NotAllowedError') showToast('画面共有をキャンセルしました');
            else if (typeof showDialog === 'function') showDialog('画面共有を開始できませんでした。ブラウザの共有許可を確認して、もう一度お試しください。');
        }
    }
    document.getElementById('local-video').srcObject = myStream;
    attachAudioMonitor('local', myStream);
    if (isSharing) {
        // カメラ・マイクなしで参加していた場合は、案内を消して共有画面を出す
        const videoEl = document.getElementById('local-video');
        if (videoEl) videoEl.style.display = '';
        const note = document.getElementById('local-no-media');
        if (note) note.remove();
    }
    updateLocalPreview();
}

function replaceStream(newStream) {
    Object.values(peers).forEach(call => {
        const videoTrack = newStream.getVideoTracks()[0];
        const sender = call.peerConnection.getSenders().find(s => s.track && s.track.kind === 'video');
        if(sender && videoTrack) sender.replaceTrack(videoTrack);
        else if (videoTrack) call.peerConnection.addTrack(videoTrack, newStream);
    });
}

// D14: プレゼンス更新の失敗は無言にしない (繰り返し失敗してもダイアログは初回のみ)。
let presenceErrorShown = false;
function updatePresence(data) {
    if(!myId) return;
    db.collection('meetings').doc(channelId).collection('participants').doc(myId).set(data, { merge: true }).catch(e => {
        console.error('Presence update failed:', e);
        if (!presenceErrorShown && typeof showDialog === 'function') {
            presenceErrorShown = true;
            showDialog('状態の更新に失敗しました。マイク/カメラの状態が他の参加者に反映されない場合があります。通信環境を確認してください。');
        }
    });
}

function hangup() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') stopRecording();
    if (captionOn) stopCaptions();
    if (qualityTimer) { clearInterval(qualityTimer); qualityTimer = null; }
    if (captionSweepTimer) { clearInterval(captionSweepTimer); captionSweepTimer = null; }
    if (speakerTimer) { clearInterval(speakerTimer); speakerTimer = null; }
    if (chatUnsub) { chatUnsub(); chatUnsub = null; }
    audioMonitors.forEach((_, key) => detachAudioMonitor(key));
    if (sharedAudioCtx) { sharedAudioCtx.close().catch(() => {}); sharedAudioCtx = null; }
    if (presenceHeartbeat) { clearInterval(presenceHeartbeat); presenceHeartbeat = null; }
    if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
    if (meetingDocUnsub) { meetingDocUnsub(); meetingDocUnsub = null; }
    if (participantsUnsub) { participantsUnsub(); participantsUnsub = null; }
    // 退出時に自分の presence を明示的に除去する (beforeunload だけでは残る場合があるため)
    if (myId && channelId) {
        db.collection('meetings').doc(channelId).collection('participants').doc(myId).delete().catch(() => {});
    }
    teardownPeerAndMedia();
    window.close();
    // スクリプトで開いていないタブ (同一タブ遷移で入室した場合) は close() が効かないため、ダッシュボードへ戻る
    setTimeout(() => {
        if (!window.closed) {
            window.location.href = isTeacher ? 'teacher-dashboard.html' : 'student-dashboard.html';
        }
    }, 300);
}

// ============================================================
// 会議強化: 挙手 / 参加者パネル / 状態バッジ / ピン留め /
//           全員終了 / 参加・退出トースト / 経過時間・リンクコピー
// 状態共有は参加者文書 (meetings/{channelId}/participants/{pid}) の
// handRaised / isMicOn / isCameraOn / isSharing を使う。自分の分の
// 書き込みはルール上本人に許可されている。
// ============================================================

// --- 挙手 ---
function toggleHand() {
    isHandRaised = !isHandRaised;
    const btn = document.getElementById('btn-hand');
    btn.classList.toggle('bg-yellow-500', isHandRaised);
    btn.classList.toggle('bg-gray-700', !isHandRaised);
    btn.classList.toggle('text-gray-900', isHandRaised);
    updatePresence({
        handRaised: isHandRaised,
        // 挙手キューの順番付けに使う。おろしたときは null で消す
        raisedAt: isHandRaised ? firebase.firestore.FieldValue.serverTimestamp() : null
    });
    updateLocalBadges();
}

// 自分のタイルのバッジ (挙手・マイクOFF・画面共有)
function updateLocalBadges() {
    const hand = document.getElementById('local-hand-badge');
    if (hand) hand.style.display = isHandRaised ? '' : 'none';
    const handNum = document.getElementById('local-hand-num');
    if (handNum) handNum.textContent = (isHandRaised && handQueueNumbers.has(myId)) ? String(handQueueNumbers.get(myId)) : '';
    const mic = document.getElementById('local-mic-badge');
    if (mic) mic.style.display = isMicOn ? 'none' : '';
    const share = document.getElementById('local-share-badge');
    if (share) share.style.display = isSharing ? '' : 'none';
    const local = document.getElementById('local-video-container');
    if (local) local.classList.toggle('hand-raised', isHandRaised);
}

// リモート参加者のタイルのバッジと挙手強調
function updateTileBadges(pid, data) {
    const wrapper = document.getElementById(`video-wrapper-${pid}`);
    if (!wrapper || !data) return;
    let badges = wrapper.querySelector('.tile-badges');
    if (!badges) {
        badges = document.createElement('div');
        badges.className = 'tile-badges';
        wrapper.appendChild(badges);
    }
    // バッジは固定文字列とキューの番号のみで組み立てる (ユーザー入力は含まない)
    let html = '';
    if (data.handRaised) {
        const n = handQueueNumbers.get(pid);
        html += '<span class="tile-badge hand" title="手を挙げています"><i class="fa-solid fa-hand"></i>' + (n ? `<span class="hand-queue-num">${n}</span>` : '') + '</span>';
    }
    if (data.isMicOn === false) html += '<span class="tile-badge micoff" title="マイクOFF"><i class="fa-solid fa-microphone-slash"></i></span>';
    if (data.isSharing) html += '<span class="tile-badge share" title="画面共有中"><i class="fa-solid fa-display"></i></span>';
    badges.innerHTML = html;
    wrapper.classList.toggle('hand-raised', !!data.handRaised);
}

// --- 参加者パネル ---
function togglePanel() {
    const panel = document.getElementById('participant-panel');
    if (!panel) return;
    const willShow = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !willShow);
    panel.classList.toggle('flex', willShow);
    if (willShow) {
        // チャットパネルとは同時に開かない
        const chatPanel = document.getElementById('chat-panel');
        if (chatPanel && !chatPanel.classList.contains('hidden')) toggleChatPanel();
        renderParticipantPanel();
    }
}

function renderParticipantPanel() {
    const list = document.getElementById('participant-list');
    if (!list) return;
    // ホスト操作のクリックはイベント委譲で受ける (一度だけ登録)
    if (!list.dataset.hostHandlerAttached) {
        list.dataset.hostHandlerAttached = '1';
        list.addEventListener('click', onPanelActionClick);
    }
    // ホスト用バー (全員ミュート依頼・指名解除) の表示制御
    const hostBar = document.getElementById('panel-host-bar');
    if (hostBar) {
        hostBar.classList.toggle('hidden', !(isTeacher && participantsState.size > 1));
        const spotBtn = document.getElementById('btn-clear-spotlight');
        if (spotBtn) spotBtn.classList.toggle('hidden', !(meetingDocData && meetingDocData.spotlightUid));
    }

    let html = '';

    // 待機室: 承認待ち一覧 (ホストのみ)
    if (isTeacher && waitingState.size > 0) {
        html += '<li class="px-2 pt-2 pb-1 text-xs font-bold text-yellow-300">入室許可待ち</li>';
        waitingState.forEach((data, pid) => {
            const uid = participantUid(data);
            html += `<li class="participant-row"><span class="text-sm truncate">${escapeHtml(formatParticipantName(data))}</span>`
                + `<span class="p-controls">${uid ? `<button data-action="admit" data-uid="${escapeHtml(uid)}">承認</button>` : ''}</span></li>`;
        });
        html += '<li class="border-b border-gray-700 my-1"></li>';
    }

    const entries = [];
    participantsState.forEach((data, pid) => entries.push({ pid, data: effectiveParticipantData(data || {}), isSelf: pid === myId }));
    // 挙手者はキューの順番どおり一番上。次いで先生、その中で名前順
    entries.sort((a, b) => {
        const qa = handQueueNumbers.get(a.pid) || 0;
        const qb = handQueueNumbers.get(b.pid) || 0;
        if (qa && qb) return qa - qb;
        if (qa) return -1;
        if (qb) return 1;
        return ((b.data.isTeacher ? 1 : 0) - (a.data.isTeacher ? 1 : 0))
            || String(a.data.name || '').localeCompare(String(b.data.name || ''), 'ja');
    });
    html += entries.map(e => {
        const name = formatParticipantName(e.data) + (e.isSelf ? ' (自分)' : '');
        const queueNum = handQueueNumbers.get(e.pid);
        let state = '';
        if (e.data.handRaised) state += `<span class="on-hand" title="手を挙げています"><i class="fa-solid fa-hand"></i>${queueNum ? ` ${queueNum}` : ''}</span>`;
        state += e.data.isMicOn === false
            ? '<span class="off" title="マイクOFF"><i class="fa-solid fa-microphone-slash"></i></span>'
            : '<span title="マイクON"><i class="fa-solid fa-microphone"></i></span>';
        state += e.data.isCameraOn
            ? '<span title="カメラON"><i class="fa-solid fa-video"></i></span>'
            : '<span class="off" title="カメラOFF"><i class="fa-solid fa-video-slash"></i></span>';
        if (e.data.isSharing) state += '<span title="画面共有中"><i class="fa-solid fa-display"></i></span>';
        // ホスト操作 (指名・ミュート依頼・退出させる)。自分の行には出さない
        let controls = '';
        if (isTeacher && !e.isSelf) {
            const uid = participantUid(e.data);
            if (uid) {
                const spotlit = meetingDocData && meetingDocData.spotlightUid === uid;
                controls = '<span class="p-controls">'
                    + (e.data.isMicOn === false ? '' : `<button data-action="mute" data-uid="${escapeHtml(uid)}" title="ミュートを依頼する">ミュート依頼</button>`)
                    + `<button data-action="nominate" data-uid="${escapeHtml(uid)}" title="指名して大きく表示する">${spotlit ? '指名解除' : '指名'}</button>`
                    + `<button data-action="remove" data-uid="${escapeHtml(uid)}" class="danger" title="この参加者を退出させる">退出</button>`
                    + '</span>';
            }
        }
        return `<li class="participant-row"><span class="text-sm truncate">${escapeHtml(name)}</span>${controls}<span class="p-state">${state}</span></li>`;
    }).join('');
    list.innerHTML = html || '<li class="px-2 py-3 text-sm text-gray-400">参加者を読み込んでいます…</li>';
}

// 参加者パネルのホスト操作ボタン (イベント委譲)
function onPanelActionClick(e) {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const uid = btn.dataset.uid;
    if (!uid) return;
    if (btn.dataset.action === 'mute') requestMute(uid);
    else if (btn.dataset.action === 'nominate') toggleSpotlight(uid);
    else if (btn.dataset.action === 'remove') removeParticipant(uid);
    else if (btn.dataset.action === 'admit') admitParticipant(uid);
}

// --- ピン留め (ステージ表示) ---
function getTileElement(key) {
    return key === 'local'
        ? document.getElementById('local-video-container')
        : document.getElementById(`video-wrapper-${key}`);
}

function togglePin(key) {
    // 手動のピンは指名ピンより優先する (指名フラグは解除する)
    pinnedSpotlight = false;
    if (pinnedKey === key) { unpinTile(); return; }
    pinTile(key, false);
}

function pinTile(key, auto) {
    const el = getTileElement(key);
    if (!el) return;
    if (pinnedKey) unpinTile();
    const grid = document.getElementById('video-grid');
    const stage = document.getElementById('stage-area');
    if (!grid || !stage) return;
    pinnedOriginalIndex = Array.prototype.indexOf.call(grid.children, el);
    stage.appendChild(el);
    stage.classList.remove('hidden');
    grid.classList.add('strip-mode');
    pinnedKey = key;
    pinnedAuto = !!auto;
}

function unpinTile() {
    if (!pinnedKey) return;
    const el = getTileElement(pinnedKey);
    const grid = document.getElementById('video-grid');
    const stage = document.getElementById('stage-area');
    if (el && grid) {
        const ref = grid.children[Math.min(Math.max(pinnedOriginalIndex, 0), grid.children.length)] || null;
        grid.insertBefore(el, ref);
    }
    if (stage) stage.classList.add('hidden');
    if (grid) grid.classList.remove('strip-mode');
    pinnedKey = null;
    pinnedAuto = false;
    pinnedSpotlight = false;
    pinnedOriginalIndex = -1;
}

// --- ホストによる会議終了 ---
// meetings 文書への ended 書き込みは、ルール上 先生・学校管理者
// (所属校が一致) とテナント管理者・スーパー管理者に許可されている。
async function endMeeting() {
    if (!isTeacher || !channelId) return;
    if (typeof showConfirm === 'function') {
        const ok = await showConfirm('会議を全員終了しますか？\n全参加者に「会議は終了しました」と表示されます。', { danger: true, okText: '全員終了する' });
        if (!ok) return;
    }
    try {
        const endData = {
            ended: true,
            endedAt: firebase.firestore.FieldValue.serverTimestamp(),
            endedBy: currentUser ? currentUser.uid : '',
            endedByName: userData ? (userData.name || '') : ''
        };
        if (meetingDocData && 'tenantId' in meetingDocData) {
            endData.tenantId = meetingDocData.tenantId;
        } else if (!meetingDocData) {
            const aff0 = (userData && Array.isArray(userData.affiliations) && userData.affiliations[0]) || {};
            endData.tenantId = (userData && userData.tenantId) || aff0.tenantId || null;
        }
        await db.collection('meetings').doc(channelId).set(endData, { merge: true });
        // 自分にも終了表示が出る (会議文書の購読が検知する)。購読が
        // 効いていない場合に備えて直接も出す。
        if (!meetingEnded) {
            meetingEnded = true;
            if (presenceHeartbeat) { clearInterval(presenceHeartbeat); presenceHeartbeat = null; }
            teardownPeerAndMedia();
            const overlay = document.getElementById('meeting-ended-overlay');
            if (overlay) overlay.classList.remove('hidden');
        }
    } catch (e) {
        console.error('End meeting failed:', e);
        if (typeof showDialog === 'function') {
            showDialog('会議の終了に失敗しました。\n(' + (e && e.message ? e.message : e) + ')');
        }
    }
}

// --- 参加・退出トースト ---
function showToast(message) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'bg-gray-800 border border-gray-600 text-white text-sm px-4 py-2 rounded shadow-lg opacity-0 transition-opacity duration-300';
    el.textContent = message;
    container.appendChild(el);
    requestAnimationFrame(() => { el.classList.remove('opacity-0'); });
    setTimeout(() => {
        el.classList.add('opacity-0');
        setTimeout(() => el.remove(), 350);
    }, 4000);
}

// --- 経過時間 ---
function updateElapsedTime() {
    const el = document.getElementById('elapsed-time');
    if (!el || !meetingStartTime) return;
    const sec = Math.max(0, Math.floor((Date.now() - meetingStartTime) / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    el.textContent = h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// --- 会議リンクのコピー ---
async function copyMeetingLink() {
    const url = window.location.href;
    try {
        await navigator.clipboard.writeText(url);
        showToast('会議リンクをコピーしました');
    } catch (e) {
        // clipboard API が使えない環境向けのフォールバック
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        let copied = false;
        try { copied = document.execCommand('copy'); } catch (_) { copied = false; }
        ta.remove();
        if (copied) showToast('会議リンクをコピーしました');
        else if (typeof showDialog === 'function') showDialog('リンクのコピーに失敗しました。アドレスバーのURLをコピーしてください。');
    }
}

// ============================================================
// 会議強化 第2弾: 会議内チャット / ミュート依頼 / 退出させる /
// 発言者ハイライト / 全画面表示 / 音声設定 / 再接続・接続品質 /
// 会議開始の通知 / ローカル録画 / ライブ字幕 (実験的) /
// その場リアクション / 挙手キューと指名 / 待機室 (ロビー)
// 追加の状態は「会議文書 (meetings/{channelId})」と「自分の
// 参加者文書」の範囲で持ち、他人の参加者文書には書かない。
// 会議文書への書き込みはルール上 先生・管理者のみ (ホスト機能)。
// ============================================================

let spotlightAppliedFor = null; // ステージ表示まで適用済みの指名先 uid

// --- 参加者スナップショットの処理 (会議文書の変化時にも再実行する) ---
function processParticipantsSnapshot(snap) {
    if (!snap) return;
    lastParticipantsSnap = snap;
    // 現在参加中 (鮮度内) の集合。待機中・退出済みの参加者は含めない。
    // 人数表示とタイル表示はこの集合で一致させる。
    const freshDocs = snap.docs.filter(d => isPresenceFresh(d.data()));
    ensureVerifiedProfiles(freshDocs);
    const activeDocs = freshDocs.filter(d => isParticipantActive(d.data()));
    const activeIds = activeDocs.map(d => d.id);
    waitingState.clear();
    freshDocs.forEach(d => { if (!isParticipantActive(d.data())) waitingState.set(d.id, d.data()); });

    document.getElementById('participant-count').textContent = `参加者: ${activeIds.length}名`;
    snap.forEach(doc => {
        const pid = doc.id;
        if (pid === myId || !activeIds.includes(pid)) return;
        // メディアストリームが届いていなくても名前タイルを出す (映像が来たら差し替わる)
        ensurePlaceholderTile(pid, doc.data());
        // 自分が待機中の間は接続しない (承認されたら会議文書の変化で再処理される)
        if (selfAdmitted && !peers[pid]) { setTimeout(() => connectToNewUser(pid), 500); }
    });
    // 集合から外れた参加者のタイル (映像・プレースホルダとも) と接続を掃除する
    document.querySelectorAll('[id^="video-wrapper-"]').forEach(el => {
        const pid = el.id.substring('video-wrapper-'.length);
        if (!activeIds.includes(pid)) removeVideoStream(pid);
    });
    Object.keys(peers).forEach(pid => { if (!activeIds.includes(pid)) removeVideoStream(pid); });

    // --- 状態の集約 (バッジ・パネル・挙手人数・トースト・自動ピン) ---
    const activeData = new Map();
    activeDocs.forEach(d => activeData.set(d.id, d.data()));

    // 参加/退出トースト (初回スナップショットでは出さない。自分は対象外)
    if (participantsInitialized) {
        activeIds.forEach(pid => {
            if (pid !== myId && !prevActiveIds.has(pid)) {
                showToast(`${formatParticipantName(activeData.get(pid))} さんが参加しました`);
            }
        });
        prevActiveIds.forEach(pid => {
            if (pid !== myId && !activeData.has(pid)) {
                showToast(`${formatParticipantName(participantsState.get(pid))} さんが退出しました`);
            }
        });
    }
    participantsState.clear();
    activeData.forEach((data, pid) => participantsState.set(pid, data));
    prevActiveIds = new Set(activeIds);
    participantsInitialized = true;

    // 挙手キューの順番 (raisedAt 昇順。時刻が無い旧データは後ろ)
    handQueueNumbers = computeHandQueueNumbers();

    // 挙手人数 (ヘッダー)
    let handCount = 0;
    participantsState.forEach(data => { if (data && data.handRaised) handCount++; });
    const handCountEl = document.getElementById('hand-count');
    if (handCountEl) handCountEl.textContent = String(handCount);

    // 各タイルの状態バッジ・字幕・リアクションと、画面共有の自動ピン
    participantsState.forEach((data, pid) => {
        if (pid === myId) { updateLocalBadges(); renderLocalCaption(); checkReaction('local', data); return; }
        updateTileStreamState(pid, data);
        updateTileBadges(pid, data);
        updateTileCaption(pid, data);
        checkReaction(pid, data);
        if (qualityState.has(pid)) updateQualityBadge(pid, qualityState.get(pid));
        const wasSharing = sharingPrev.get(pid) === true;
        const nowSharing = !!(data && data.isSharing);
        if (nowSharing && !wasSharing && !pinnedKey) pinTile(pid, true);
        if (!nowSharing && wasSharing && pinnedKey === pid && pinnedAuto) unpinTile();
        sharingPrev.set(pid, nowSharing);
    });
    // 退出した参加者の共有状態キャッシュを掃除する
    sharingPrev.forEach((_, pid) => { if (!participantsState.has(pid)) sharingPrev.delete(pid); });

    // 指名先が後から参加してきた場合はステージ表示を追随させる
    // (適用済みの指名では再適用しないので、手動でピンを外しても戻らない)
    if (prevSpotlightUid && spotlightAppliedFor !== prevSpotlightUid && !pinnedKey) applySpotlight(prevSpotlightUid);

    // ホスト: 役目を終えたミュート依頼を会議文書から片付ける
    cleanupMuteRequests();

    renderParticipantPanel();
    flushPendingIncomingCalls();
}

// --- 待機室 (ロビー) と入室判定 ---
function meetingLobbyEnabled() { return !!(meetingDocData && meetingDocData.lobbyEnabled); }

function admittedUidSet() { return new Set((meetingDocData && meetingDocData.admittedUids) || []); }

// 参加者の本人 uid は userId のみを参照する。uid フィールドはルールで本人一致が
// 強制されず、他人の uid を書いて先生判定・待機室承認・指名等を詐称できるため、
// 旧文書に残っていても一切参照しない。
function participantUid(data) { return data ? (data.userId || null) : null; }

function computeSelfAdmitted() {
    if (!meetingLobbyEnabled()) return true;
    if (isTeacher) return true;
    if (!currentUser) return true;
    if (meetingDocData && meetingDocData.hostUid === currentUser.uid) return true;
    return admittedUidSet().has(currentUser.uid);
}

// 参加者文書が「入室済み (タイル・人数に含める)」かどうか
// M-4: userId の無い文書は入室済みにしない。待機室の先生判定は自己申告の
// isTeacher ではなく users 文書で検証済みの先生判定のみを使う
// (検証前は待機扱いになり、検証完了後の再処理で入室済みになる)。
// 検証済みプロフィールが停止/ロック/保護者/不明ロールなら入室済みにしない。
function isParticipantActive(data) {
    const uid = participantUid(data);
    if (!uid || typeof uid !== 'string') return false;
    if (meetingDocData && Array.isArray(meetingDocData.removedUids) && meetingDocData.removedUids.includes(uid)) return false;
    const verified = verifiedProfileFor(data);
    if (verified && verified.blocked) return false;
    if (!meetingLobbyEnabled()) return true;
    if (verified && verified.isTeacher) return true;
    if (meetingDocData && meetingDocData.hostUid === uid) return true;
    return admittedUidSet().has(uid);
}

function admissionSignature(data) {
    const admitted = [...(data.admittedUids || [])].sort();
    const removed = [...(data.removedUids || [])].sort();
    return JSON.stringify([!!data.lobbyEnabled, admitted, removed]);
}

function updateWaitingOverlay() {
    const ov = document.getElementById('meeting-waiting-overlay');
    if (!ov) return;
    ov.classList.toggle('hidden', selfAdmitted || meetingEnded || removedHandled);
}

// --- 時刻ヘルパと挙手キュー ---
function tsMillis(ts) {
    if (!ts) return null;
    if (typeof ts.toMillis === 'function') return ts.toMillis();
    if (typeof ts.seconds === 'number') return ts.seconds * 1000;
    if (typeof ts === 'number') return ts;
    return null;
}

function isTimestampFresh(ts, windowMs) {
    if (!ts) return true; // サーバータイムスタンプ反映待ちは新しいものとして扱う
    const ms = tsMillis(ts);
    if (!ms) return true;
    return (Date.now() - ms) <= windowMs;
}

function computeHandQueueNumbers() {
    const raised = [];
    participantsState.forEach((data, pid) => {
        if (data && data.handRaised) raised.push({ pid, at: tsMillis(data.raisedAt) });
    });
    raised.sort((a, b) => {
        if (a.at === null && b.at === null) return 0;
        if (a.at === null) return 1;
        if (b.at === null) return -1;
        return a.at - b.at;
    });
    const map = new Map();
    raised.forEach((r, i) => map.set(r.pid, i + 1));
    return map;
}

// --- 会議文書への書き込み (ホスト機能共通) ---
// update を優先し、文書が無い等の場合は set (merge) にフォールバックする。
async function updateMeetingDoc(patch) {
    const ref = db.collection('meetings').doc(channelId);
    try {
        await ref.update(patch);
    } catch (e) {
        // update が使えない場合 (文書が無い等) は、ドットパスをネストした
        // オブジェクトに戻してから set (merge) する
        const nested = {};
        Object.keys(patch).forEach(k => {
            const parts = k.split('.');
            let cur = nested;
            for (let i = 0; i < parts.length - 1; i++) {
                if (!cur[parts[i]]) cur[parts[i]] = {};
                cur = cur[parts[i]];
            }
            cur[parts[parts.length - 1]] = patch[k];
        });
        if (!('tenantId' in nested)) {
            if (meetingDocData && 'tenantId' in meetingDocData) {
                nested.tenantId = meetingDocData.tenantId;
            } else if (!meetingDocData) {
                const aff0 = (userData && Array.isArray(userData.affiliations) && userData.affiliations[0]) || {};
                nested.tenantId = (userData && userData.tenantId) || aff0.tenantId || null;
            }
        }
        await ref.set(nested, { merge: true });
    }
}

// --- 会議文書の変化に対する第2弾機能の処理 ---
function handleMeetingDocFeatures(data) {
    if (!currentUser) return;
    const myUid = currentUser.uid;

    // 退出させられた場合: オーバーレイを出して presence を消す
    if (Array.isArray(data.removedUids) && data.removedUids.includes(myUid)) {
        if (!removedHandled) {
            removedHandled = true;
            if (presenceHeartbeat) { clearInterval(presenceHeartbeat); presenceHeartbeat = null; }
            if (myId && channelId) {
                db.collection('meetings').doc(channelId).collection('participants').doc(myId).delete().catch(() => {});
            }
            const wov = document.getElementById('meeting-waiting-overlay');
            if (wov) wov.classList.add('hidden');
            teardownPeerAndMedia();
            const ov = document.getElementById('meeting-removed-overlay');
            if (ov) ov.classList.remove('hidden');
        }
        return;
    }

    // ミュート依頼: 自分宛ての新しい依頼があり、まだミュートしていなければ知らせる
    const reqAt = (data.muteRequests && typeof data.muteRequests[myUid] === 'number') ? data.muteRequests[myUid] : null;
    if (reqAt !== null && reqAt > lastMuteRequestAt) {
        if (isMicOn) {
            pendingMuteRequestAt = reqAt;
            showMuteRequestBanner(true);
        } else {
            lastMuteRequestAt = reqAt; // 既にミュート済みなら依頼は満たされたものとして処理する
        }
    }

    // 指名 (スポットライト)
    const spot = data.spotlightUid || null;
    if (spot !== prevSpotlightUid) {
        prevSpotlightUid = spot;
        applySpotlight(spot);
    }
}

function showMuteRequestBanner(show) {
    const banner = document.getElementById('mute-request-banner');
    if (banner) banner.classList.toggle('hidden', !show);
}

function acceptMuteRequest() {
    if (isMicOn) toggleMic();
    lastMuteRequestAt = pendingMuteRequestAt;
    pendingMuteRequestAt = 0;
    showMuteRequestBanner(false);
}

function dismissMuteRequest() {
    lastMuteRequestAt = pendingMuteRequestAt;
    pendingMuteRequestAt = 0;
    showMuteRequestBanner(false);
}

// --- ホスト操作: ミュート依頼 / 退出させる / 指名 / 承認 / 待機室 ---
function requestMute(uid) {
    if (!isTeacher || !uid) return;
    updateMeetingDoc({ ['muteRequests.' + uid]: Date.now() })
        .then(() => showToast('ミュートを依頼しました'))
        .catch(e => { console.error('Mute request failed:', e); if (typeof showDialog === 'function') showDialog('ミュート依頼に失敗しました。通信環境を確認して、もう一度お試しください。'); });
}

function requestMuteAll() {
    if (!isTeacher) return;
    const patch = {};
    const now = Date.now();
    let count = 0;
    participantsState.forEach((data, pid) => {
        if (pid === myId || !data || data.isMicOn === false) return;
        const uid = participantUid(data);
        if (uid) { patch['muteRequests.' + uid] = now; count++; }
    });
    if (!count) { showToast('ミュートを依頼できる参加者がいません'); return; }
    updateMeetingDoc(patch)
        .then(() => showToast('全員にミュートを依頼しました'))
        .catch(e => { console.error('Mute request (all) failed:', e); if (typeof showDialog === 'function') showDialog('ミュート依頼に失敗しました。通信環境を確認して、もう一度お試しください。'); });
}

// ミュート済み・退出済みの宛先の依頼は会議文書から消す (ホストのクライアントが実施)
function cleanupMuteRequests() {
    if (!isTeacher || !meetingDocData || !meetingDocData.muteRequests) return;
    const reqs = meetingDocData.muteRequests;
    const targetUids = Object.keys(reqs);
    if (!targetUids.length) return;
    const byUid = new Map();
    participantsState.forEach(d => { const u = participantUid(d); if (u) byUid.set(u, d); });
    waitingState.forEach(d => { const u = participantUid(d); if (u) byUid.set(u, d); });
    const patch = {};
    targetUids.forEach(uid => {
        const d = byUid.get(uid);
        if (!d || d.isMicOn === false) patch['muteRequests.' + uid] = firebase.firestore.FieldValue.delete();
    });
    if (!Object.keys(patch).length) return;
    const sig = JSON.stringify(Object.keys(patch).sort());
    if (sig === lastMuteCleanupSig) return;
    lastMuteCleanupSig = sig;
    updateMeetingDoc(patch).catch(e => console.warn('Mute request cleanup failed:', e));
}

async function removeParticipant(uid) {
    if (!isTeacher || !uid) return;
    let name = '';
    participantsState.forEach(d => { if (participantUid(d) === uid) name = formatParticipantName(d); });
    if (typeof showConfirm === 'function') {
        const ok = await showConfirm(`「${name || 'この参加者'}」さんを退出させますか？退出させた人は、この会議に入り直せません。`, { danger: true, okText: '退出させる' });
        if (!ok) return;
    }
    const patch = {};
    const cur = (meetingDocData && meetingDocData.removedUids) || [];
    if (!cur.includes(uid)) patch.removedUids = [...cur, uid];
    if (meetingDocData && meetingDocData.spotlightUid === uid) patch.spotlightUid = null;
    if (!Object.keys(patch).length) return;
    try {
        await updateMeetingDoc(patch);
        showToast('退出させました');
    } catch (e) {
        console.error('Remove participant failed:', e);
        if (typeof showDialog === 'function') showDialog('退出処理に失敗しました。通信環境を確認して、もう一度お試しください。');
    }
}

async function toggleSpotlight(uid) {
    if (!isTeacher || !uid) return;
    const next = (meetingDocData && meetingDocData.spotlightUid === uid) ? null : uid;
    try {
        await updateMeetingDoc({ spotlightUid: next });
    } catch (e) {
        console.error('Spotlight update failed:', e);
        if (typeof showDialog === 'function') showDialog('指名に失敗しました。通信環境を確認して、もう一度お試しください。');
    }
}

function clearSpotlight() {
    if (meetingDocData && meetingDocData.spotlightUid) toggleSpotlight(meetingDocData.spotlightUid);
}

// 指名の適用: 対象者を全員の画面でステージ表示にする
function applySpotlight(uid) {
    // 指名された本人は挙手をおろす (他人の参加者文書には書かないため、本人のクライアントが行う)
    if (uid && currentUser && uid === currentUser.uid && isHandRaised) {
        isHandRaised = false;
        const btn = document.getElementById('btn-hand');
        if (btn) { btn.classList.remove('bg-yellow-500', 'text-gray-900'); btn.classList.add('bg-gray-700'); }
        updatePresence({ handRaised: false, raisedAt: null });
        updateLocalBadges();
    }
    if (pinnedSpotlight) unpinTile();
    if (!uid) { spotlightAppliedFor = null; return; }
    let key = null;
    if (currentUser && uid === currentUser.uid) key = 'local';
    else participantsState.forEach((data, pid) => { if (participantUid(data) === uid) key = pid; });
    if (key) {
        pinTile(key, false);
        pinnedSpotlight = true;
        spotlightAppliedFor = uid;
    }
}

async function admitParticipant(uid) {
    if (!isTeacher || !uid) return;
    const cur = (meetingDocData && meetingDocData.admittedUids) || [];
    if (cur.includes(uid)) return;
    try {
        await updateMeetingDoc({ admittedUids: [...cur, uid] });
        showToast('入室を承認しました');
    } catch (e) {
        console.error('Admit participant failed:', e);
        if (typeof showDialog === 'function') showDialog('入室の承認に失敗しました。通信環境を確認して、もう一度お試しください。');
    }
}

async function setLobbyEnabled(enabled) {
    const patch = { lobbyEnabled: !!enabled };
    if (enabled) {
        // 有効化の時点で参加中の人は入室済みのままにする
        const uids = new Set((meetingDocData && meetingDocData.admittedUids) || []);
        participantsState.forEach(d => { const u = participantUid(d); if (u) uids.add(u); });
        waitingState.forEach(d => { const u = participantUid(d); if (u) uids.add(u); });
        if (currentUser) uids.add(currentUser.uid);
        patch.admittedUids = Array.from(uids);
    }
    await updateMeetingDoc(patch);
}

// --- 会議内チャット (GAKU-Talk と同じチャンネルのメッセージを読み書きする) ---
function toggleChatPanel() {
    const panel = document.getElementById('chat-panel');
    if (!panel) return;
    const willShow = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !willShow);
    panel.classList.toggle('flex', willShow);
    chatOpen = willShow;
    if (willShow) {
        // 参加者パネルとは同時に開かない
        const pPanel = document.getElementById('participant-panel');
        if (pPanel && !pPanel.classList.contains('hidden')) togglePanel();
        chatUnread = 0;
        updateChatBadge();
        const box = document.getElementById('chat-messages');
        if (box) box.scrollTop = box.scrollHeight;
    }
}

function updateChatBadge() {
    const badge = document.getElementById('chat-unread');
    if (!badge) return;
    badge.textContent = String(chatUnread);
    badge.classList.toggle('hidden', chatUnread <= 0);
}

function initChat() {
    if (chatUnsub || !channelId) return;
    const input = document.getElementById('chat-input');
    if (input && !input.dataset.enterHandlerAttached) {
        input.dataset.enterHandlerAttached = '1';
        input.addEventListener('keydown', e => {
            // 日本語入力の変換確定 Enter では送信しない (gakutalk.js と同じ判定)
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                sendChatMessage();
            }
        });
    }
    // 負荷削減: 初期読み込みは直近 50 件に絞る (全履歴は GAKU-Talk 本体で
    // 見られる。会議チャットは直近のやり取りが主用途)。未読バッジの判定は
    // 購読開始後の新規分だけが対象なので、この絞り込みで壊れない。
    chatUnsub = db.collection('channels').doc(channelId).collection('messages')
        .orderBy('createdAt', 'asc').limitToLast(50)
        .onSnapshot(snap => { renderChatMessages(snap); }, err => {
            console.warn('Chat watch failed:', err);
            const box = document.getElementById('chat-messages');
            if (box && !chatInitialized) box.innerHTML = '<p class="text-red-300 text-sm">チャットを読み込めませんでした。通信環境を確認して、ページを再読み込みしてください。</p>';
        });
}

function renderChatMessages(snap) {
    const box = document.getElementById('chat-messages');
    if (!box) return;
    let newFromOthers = 0;
    const parts = [];
    snap.forEach(doc => {
        const d = doc.data() || {};
        if (!chatSeenIds.has(doc.id)) {
            chatSeenIds.add(doc.id);
            if (chatInitialized && currentUser && d.senderId !== currentUser.uid) newFromOthers++;
        }
        const isMe = currentUser && d.senderId === currentUser.uid;
        const time = d.createdAt && typeof d.createdAt.toDate === 'function'
            ? d.createdAt.toDate().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        const name = isMe ? 'あなた' : (d.senderName || '参加者');
        parts.push(
            `<div class="${isMe ? 'text-right' : ''}">`
            + `<div class="text-xs text-gray-400 mb-0.5">${escapeHtml(name)}${time ? ` ・ ${time}` : ''}</div>`
            + `<div class="inline-block px-3 py-2 rounded-lg ${isMe ? 'bg-indigo-600' : 'bg-gray-700'} whitespace-pre-wrap break-words text-left max-w-full">${escapeHtml(d.text || '')}</div>`
            + '</div>');
    });
    box.innerHTML = parts.length ? parts.join('')
        : '<p class="text-gray-400 text-sm">まだメッセージはありません。下の欄から送信できます（このチャンネルの GAKU-Talk に残ります）。</p>';
    chatInitialized = true;
    if (chatOpen) {
        box.scrollTop = box.scrollHeight;
        chatUnread = 0;
    } else if (newFromOthers > 0) {
        chatUnread += newFromOthers;
    }
    updateChatBadge();
}

async function sendChatMessage() {
    const input = document.getElementById('chat-input');
    if (!input) return;
    const text = input.value.trim();
    if (!text || !channelId || !currentUser) return;
    input.value = '';
    try {
        // GAKU-Talk の送信と同一形式 (senderId は自分、createdAt はサーバ時刻)
        await db.collection('channels').doc(channelId).collection('messages').add({
            senderId: currentUser.uid,
            senderName: userData ? (userData.name || '') : '',
            text: text,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        console.error('Chat send failed:', e);
        input.value = text;
        if (typeof showDialog === 'function') showDialog('チャットの送信に失敗しました。\n(' + (e && e.message ? e.message : e) + ')');
    }
}

// --- 会議開始の通知メッセージ (開始した本人が1回だけ投稿する) ---
async function postMeetingStartMessage() {
    if (!channelId || !currentUser) return;
    try {
        const url = new URL(`meeting.html?groupId=${encodeURIComponent(groupId || '')}&channelId=${encodeURIComponent(channelId)}`, window.location.href).href;
        await db.collection('channels').doc(channelId).collection('messages').add({
            senderId: currentUser.uid,
            senderName: userData ? (userData.name || '') : '',
            text: `会議が開始されました。参加はこちらから: ${url}`,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        console.warn('Meeting start message skipped:', e);
    }
}

// --- 音声設定 (エコー除去・ノイズ抑制・自動音量) ---
const AUDIO_SETTINGS_KEY = 'gakuboard.meetingAudioSettings';
let audioSettings = loadAudioSettings();

function loadAudioSettings() {
    try {
        const raw = localStorage.getItem(AUDIO_SETTINGS_KEY);
        if (raw) {
            const p = JSON.parse(raw);
            return { echo: p.echo !== false, noise: p.noise !== false, gain: p.gain !== false };
        }
    } catch (e) { /* 保存値が読めない場合は既定値 */ }
    return { echo: true, noise: true, gain: true };
}

function saveAudioSettings() {
    try { localStorage.setItem(AUDIO_SETTINGS_KEY, JSON.stringify(audioSettings)); } catch (e) {}
}

function audioConstraints() {
    return {
        echoCancellation: audioSettings.echo,
        noiseSuppression: audioSettings.noise,
        autoGainControl: audioSettings.gain
    };
}

// ローカルストリームの取得 (音声設定を反映。詳細制約で失敗したら素の audio で取り直す)
async function acquireLocalStream() {
    const video = isCamOn ? { width: 426, height: 240, frameRate: 15 } : false;
    try {
        return await navigator.mediaDevices.getUserMedia({ video, audio: audioConstraints() });
    } catch (e) {
        return await navigator.mediaDevices.getUserMedia({ video, audio: true });
    }
}

// 設定変更をマイクに反映する (音声トラックを取り直して全ピアに差し替える)
async function applyAudioSettings() {
    if (!myStream) return;
    try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints() });
        const newTrack = s.getAudioTracks()[0];
        if (!newTrack) return;
        const oldTracks = myStream.getAudioTracks();
        oldTracks.forEach(t => { myStream.removeTrack(t); });
        myStream.addTrack(newTrack);
        oldTracks.forEach(t => { try { t.stop(); } catch (e) {} });
        newTrack.enabled = isMicOn;
        Object.values(peers).forEach(call => {
            if (!call.peerConnection) return;
            const sender = call.peerConnection.getSenders().find(x => x.track && x.track.kind === 'audio');
            if (sender) sender.replaceTrack(newTrack).catch(() => {});
            else call.peerConnection.addTrack(newTrack, myStream);
        });
        const videoEl = document.getElementById('local-video');
        if (videoEl) videoEl.srcObject = myStream;
        attachAudioMonitor('local', myStream);
    } catch (e) {
        console.error('Apply audio settings failed:', e);
        if (typeof showDialog === 'function') showDialog('音声設定の適用に失敗しました。マイクの許可を確認して、もう一度お試しください。');
    }
}

function toggleSettings(show) {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    if (show) {
        const echoEl = document.getElementById('set-echo');
        if (echoEl) echoEl.checked = audioSettings.echo;
        const noiseEl = document.getElementById('set-noise');
        if (noiseEl) noiseEl.checked = audioSettings.noise;
        const gainEl = document.getElementById('set-gain');
        if (gainEl) gainEl.checked = audioSettings.gain;
        const hostSection = document.getElementById('settings-host-section');
        if (hostSection) hostSection.classList.toggle('hidden', !isTeacher);
        const lobbyEl = document.getElementById('set-lobby');
        if (lobbyEl) lobbyEl.checked = meetingLobbyEnabled();
    }
    modal.classList.toggle('hidden', !show);
}

function onAudioSettingChange() {
    audioSettings = {
        echo: document.getElementById('set-echo').checked,
        noise: document.getElementById('set-noise').checked,
        gain: document.getElementById('set-gain').checked
    };
    saveAudioSettings();
    applyAudioSettings();
}

async function onLobbySettingChange() {
    const checkbox = document.getElementById('set-lobby');
    if (!checkbox) return;
    try {
        await setLobbyEnabled(checkbox.checked);
        showToast(checkbox.checked ? '待機室を有効にしました' : '待機室を無効にしました');
    } catch (e) {
        console.error('Lobby setting failed:', e);
        checkbox.checked = !checkbox.checked;
        if (typeof showDialog === 'function') showDialog('待機室の設定に失敗しました。通信環境を確認して、もう一度お試しください。');
    }
}

// --- 接続状態の表示 (再接続バナー) ---
function showReconnectBanner(show, text) {
    const banner = document.getElementById('reconnect-banner');
    if (!banner) return;
    if (text) {
        const t = document.getElementById('reconnect-banner-text');
        if (t) t.textContent = text;
    }
    banner.classList.toggle('hidden', !show);
}

// --- 発言者ハイライト (Web Audio の音量解析) ---
function ensureSharedAudioCtx() {
    if (!sharedAudioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        try { sharedAudioCtx = new AC(); } catch (e) { return null; }
    }
    return sharedAudioCtx;
}

function attachAudioMonitor(key, stream) {
    if (!stream || !stream.getAudioTracks || stream.getAudioTracks().length === 0) { detachAudioMonitor(key); return; }
    const existing = audioMonitors.get(key);
    if (existing && existing.stream === stream) return;
    detachAudioMonitor(key);
    const ctx = ensureSharedAudioCtx();
    if (!ctx) return;
    try {
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        audioMonitors.set(key, { source, analyser, stream, data: new Uint8Array(analyser.fftSize) });
        if (!speakerTimer) speakerTimer = setInterval(updateSpeakingHighlights, 200);
    } catch (e) { /* 音声解析が使えない環境ではハイライトなしで続行する */ }
}

function detachAudioMonitor(key) {
    const m = audioMonitors.get(key);
    if (!m) return;
    try { m.source.disconnect(); } catch (e) {}
    audioMonitors.delete(key);
    const wrapper = getTileElement(key);
    if (wrapper) wrapper.classList.remove('speaking');
}

function updateSpeakingHighlights() {
    if (sharedAudioCtx && sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume().catch(() => {});
    audioMonitors.forEach((m, key) => {
        const wrapper = getTileElement(key);
        if (!wrapper) return;
        m.analyser.getByteTimeDomainData(m.data);
        let sum = 0;
        for (let i = 0; i < m.data.length; i++) { const v = (m.data[i] - 128) / 128; sum += v * v; }
        const rms = Math.sqrt(sum / m.data.length);
        wrapper.classList.toggle('speaking', rms > 0.03);
    });
}

// --- 接続品質 (getStats の往復遅延から3段階) ---
async function updateConnectionQuality() {
    for (const pid of Object.keys(peers)) {
        const call = peers[pid];
        if (!call || !call.peerConnection) continue;
        try {
            const stats = await call.peerConnection.getStats();
            let rtt = null;
            stats.forEach(report => {
                if (report.type === 'candidate-pair' && typeof report.currentRoundTripTime === 'number'
                    && (report.state === 'succeeded' || report.nominated)) {
                    rtt = report.currentRoundTripTime;
                }
            });
            if (rtt === null) continue;
            const q = rtt < 0.15 ? 'good' : (rtt < 0.4 ? 'mid' : 'bad');
            if (qualityState.get(pid) !== q) {
                qualityState.set(pid, q);
                updateQualityBadge(pid, q);
            }
        } catch (e) { /* 取得できない環境では表示なし */ }
    }
}

function updateQualityBadge(pid, q) {
    const wrapper = document.getElementById(`video-wrapper-${pid}`);
    if (!wrapper || !q) return;
    let el = wrapper.querySelector('.tile-quality');
    if (!el) { el = document.createElement('div'); wrapper.appendChild(el); }
    el.className = 'tile-quality ' + q;
    el.textContent = '接続: ' + (q === 'good' ? '良好' : (q === 'mid' ? '普通' : '不安定'));
}

// --- 全画面表示 (ステージ表示中のタイル) ---
function toggleStageFullscreen() {
    const stage = document.getElementById('stage-area');
    if (!stage) return;
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); }
    else if (stage.requestFullscreen) { stage.requestFullscreen().catch(() => {}); }
}

// --- ローカル録画 (MediaRecorder。この端末にだけ保存される) ---
function toggleRecording() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') stopRecording();
    else startRecording();
}

function startRecording() {
    if (typeof MediaRecorder === 'undefined') {
        if (typeof showDialog === 'function') showDialog('このブラウザは録画に対応していません。');
        return;
    }
    if (!myStream || myStream.getVideoTracks().length === 0) {
        if (typeof showDialog === 'function') showDialog('録画できる映像がありません。カメラまたは画面共有を開始してから録画してください。');
        return;
    }
    const candidates = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    const mime = candidates.find(m => { try { return MediaRecorder.isTypeSupported(m); } catch (e) { return false; } }) || '';
    try {
        mediaRecorder = new MediaRecorder(myStream, mime ? { mimeType: mime } : undefined);
    } catch (e) {
        console.error('Recording start failed:', e);
        mediaRecorder = null;
        if (typeof showDialog === 'function') showDialog('録画を開始できませんでした。カメラまたは画面共有の状態を確認して、もう一度お試しください。');
        return;
    }
    recordedChunks = [];
    mediaRecorder.ondataavailable = e => { if (e.data && e.data.size > 0) recordedChunks.push(e.data); };
    mediaRecorder.onstop = saveRecording;
    mediaRecorder.start(1000);
    recordingStartAt = Date.now();
    updateRecordingUI();
    if (recordingTimer) clearInterval(recordingTimer);
    recordingTimer = setInterval(updateRecordingUI, 1000);
    showToast('録画を開始しました（この端末にのみ保存されます）');
}

function stopRecording() {
    if (recordingTimer) { clearInterval(recordingTimer); recordingTimer = null; }
    if (mediaRecorder && mediaRecorder.state !== 'inactive') { try { mediaRecorder.stop(); } catch (e) {} }
    mediaRecorder = null;
    updateRecordingUI();
}

function updateRecordingUI() {
    const active = !!mediaRecorder;
    const indicator = document.getElementById('recording-indicator');
    if (indicator) indicator.classList.toggle('hidden', !active);
    const btn = document.getElementById('btn-record');
    if (btn) { btn.classList.toggle('bg-red-600', active); btn.classList.toggle('bg-gray-700', !active); }
    const timeEl = document.getElementById('recording-time');
    if (timeEl && recordingStartAt) {
        const sec = Math.max(0, Math.floor((Date.now() - recordingStartAt) / 1000));
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = sec % 60;
        timeEl.textContent = h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
}

function saveRecording() {
    if (!recordedChunks.length) return;
    const blob = new Blob(recordedChunks, { type: 'video/webm' });
    recordedChunks = [];
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const filename = `gakuboard-meeting-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.webm`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast('録画を保存しました（この端末にのみ保存されます）');
}

// --- ライブ字幕 (実験的: Web Speech API で自分の発言を文字起こし) ---
function toggleCaptions() {
    if (captionOn) stopCaptions();
    else startCaptions();
}

function startCaptions() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;
    try {
        captionRecognition = new SR();
    } catch (e) { return; }
    captionRecognition.lang = 'ja-JP';
    captionRecognition.continuous = true;
    captionRecognition.interimResults = true;
    captionRecognition.onresult = e => {
        const last = e.results[e.results.length - 1];
        if (!last) return;
        const text = (last[0].transcript || '').trim();
        if (!text) return;
        ownCaptionText = text;
        ownCaptionAt = Date.now();
        renderLocalCaption();
    };
    captionRecognition.onerror = e => {
        console.warn('Caption recognition error:', e && e.error);
        if (e && e.error === 'not-allowed') {
            stopCaptions();
            if (typeof showDialog === 'function') showDialog('マイクの使用が許可されていないため、ライブ字幕を開始できません。');
        } else if (e && e.error === 'network') {
            stopCaptions();
            showToast('ライブ字幕を継続できませんでした');
        }
    };
    captionRecognition.onend = () => {
        // Chrome は定期的に認識を終了するため、ON の間は自動で再開する
        if (captionOn) { try { captionRecognition.start(); } catch (e) {} }
    };
    captionOn = true;
    try {
        captionRecognition.start();
    } catch (e) {
        captionOn = false;
        captionRecognition = null;
        return;
    }
    if (captionFlushTimer) clearInterval(captionFlushTimer);
    captionFlushTimer = setInterval(flushCaption, 5000); // 字幕書き込み半減
    updateCaptionButton();
    showToast('ライブ字幕を開始しました（実験的）');
}

// 自分の字幕テキストを参加者文書へ送る (送りすぎないよう間引く)。
// 負荷削減: 送信間隔は 900ms→2.5秒に広げた。テキストが変わった場合のみ
// 書き込む既存の判定と合わせ、連続発話中でも書き込みは最大 1回/2.5秒。
// 字幕の鮮度窓 (CAPTION_FRESH_MS = 9秒) は間隔の約3.6回分あり、表示が
// 途切れることはない。
function flushCaption() {
    if (!captionOn) return;
    if (ownCaptionText && ownCaptionText !== captionSentText) {
        captionSentText = ownCaptionText;
        updatePresence({ caption: ownCaptionText, captionAt: firebase.firestore.FieldValue.serverTimestamp() });
    }
}

function stopCaptions() {
    captionOn = false;
    if (captionFlushTimer) { clearInterval(captionFlushTimer); captionFlushTimer = null; }
    if (captionRecognition) { try { captionRecognition.stop(); } catch (e) {} captionRecognition = null; }
    ownCaptionText = '';
    captionSentText = '';
    updatePresence({ caption: '', captionAt: null });
    renderLocalCaption();
    updateCaptionButton();
}

function updateCaptionButton() {
    const btn = document.getElementById('btn-caption');
    if (btn) { btn.classList.toggle('bg-indigo-600', captionOn); btn.classList.toggle('bg-gray-700', !captionOn); }
}

function renderLocalCaption() {
    const el = document.getElementById('local-caption');
    if (!el) return;
    if (ownCaptionText && (Date.now() - ownCaptionAt) <= CAPTION_FRESH_MS) {
        el.textContent = ownCaptionText;
        el.style.display = '';
    } else {
        el.style.display = 'none';
    }
}

function updateTileCaption(pid, data) {
    const wrapper = document.getElementById(`video-wrapper-${pid}`);
    if (!wrapper) return;
    let el = wrapper.querySelector('.tile-caption');
    const text = data && data.caption ? String(data.caption) : '';
    const fresh = !!text && isTimestampFresh(data.captionAt, CAPTION_FRESH_MS);
    if (!fresh) { if (el) el.style.display = 'none'; return; }
    if (!el) { el = document.createElement('div'); el.className = 'tile-caption'; wrapper.appendChild(el); }
    el.textContent = text;
    el.style.display = '';
}

// 字幕は時間経過でも消えるため、定期的に鮮度を見直す
function refreshRemoteCaptions() {
    participantsState.forEach((data, pid) => {
        if (pid === myId) { renderLocalCaption(); return; }
        updateTileCaption(pid, data);
    });
}

// --- その場リアクション ---
const REACTION_EMOJIS = ['👍', '❤️', '🎉', '👏', '😮'];

function toggleReactionPopover() {
    const pop = document.getElementById('reaction-popover');
    if (!pop) return;
    if (!pop.dataset.built) {
        pop.dataset.built = '1';
        REACTION_EMOJIS.forEach(emoji => {
            const b = document.createElement('button');
            b.className = 'text-2xl px-1.5 py-0.5 hover:scale-125 transition';
            b.textContent = emoji;
            b.addEventListener('click', () => { sendReaction(emoji); toggleReactionPopover(); });
            pop.appendChild(b);
        });
    }
    pop.classList.toggle('hidden');
}

function sendReaction(emoji) {
    const at = Date.now();
    // 自分のタイルには即時表示し、購読のエコーでは二重表示しない
    reactionPrevAt.set('local', at);
    showReactionFloat('local', emoji);
    updatePresence({ lastReaction: { emoji: emoji, at: at } });
}

function checkReaction(key, data) {
    if (!data || !data.lastReaction) return;
    const lr = data.lastReaction;
    if (!lr.emoji || typeof lr.at !== 'number') return;
    if (reactionPrevAt.get(key) === lr.at) return;
    reactionPrevAt.set(key, lr.at);
    if (Date.now() - lr.at > 6000) return; // 古いリアクションは表示しない
    showReactionFloat(key, lr.emoji);
}

function showReactionFloat(key, emoji) {
    const wrapper = getTileElement(key);
    if (!wrapper) return;
    const el = document.createElement('div');
    el.className = 'reaction-float';
    el.textContent = emoji;
    wrapper.appendChild(el);
    setTimeout(() => el.remove(), 2700);
}
