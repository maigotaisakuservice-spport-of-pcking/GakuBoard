const urlParams = new URLSearchParams(window.location.search);
const groupId = urlParams.get('groupId');
const channelId = urlParams.get('channelId');
let peer = null;
let myStream = null;
let myId = null;
let userData = null;
let currentUser = null;
let isTeacher = false;

const peers = {};
const MAX_PEER_CONNECTIONS = 30;
const pendingIncomingCalls = new Map();
let peerTornDown = false;
let profileRejected = false;
const verifiedProfiles = new Map();
const verifiedProfileCheckedAt = new Map();
const verifiedProfilePending = new Set();
let isMicOn = true;
let isCamOn = isTeacher;
let isSharing = false;

let isHandRaised = false;
const participantsState = new Map();
let participantsInitialized = false;
let prevActiveIds = new Set();
const sharingPrev = new Map();
let pinnedKey = null;
let pinnedAuto = false;
let pinnedOriginalIndex = -1;
let meetingStartTime = null;
let elapsedTimer = null;
let meetingDocUnsub = null;
let participantsUnsub = null;
let meetingEnded = false;

let meetingDocData = null;
let lastParticipantsSnap = null;
let lastAdmissionSignature = null;
const waitingState = new Map();
let selfAdmitted = true;
let handQueueNumbers = new Map();
let hasJoined = false;
let chatUnsub = null;
let chatInitialized = false;
let chatOpen = false;
let chatUnread = 0;
const chatSeenIds = new Set();
let pendingMuteRequestAt = 0;
let lastMuteRequestAt = 0;
let lastMuteCleanupSig = '';
let removedHandled = false;
let prevSpotlightUid = null;
let pinnedSpotlight = false;
const audioMonitors = new Map();
let sharedAudioCtx = null;
let speakerTimer = null;
const qualityState = new Map();
let qualityTimer = null;
let mediaRecorder = null;
let recordedChunks = [];
let recordingStartAt = null;
let recordingTimer = null;
let captionOn = false;
let captionRecognition = null;
let ownCaptionText = '';
let ownCaptionAt = 0;
let captionSentText = '';
let captionFlushTimer = null;
let captionSweepTimer = null;
const CAPTION_FRESH_MS = 9000;
const reactionPrevAt = new Map();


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
        if (!userData.name && userData.displayName) userData.name = userData.displayName;
        isTeacher = userData.role === 'teacher' || userData.role === 'school_admin' || userData.role === 'tenant_admin' || userData.role === 'super_admin';
        isCamOn = isTeacher;
        updateLocalPreview();
        if (isTeacher) {
            const endBtn = document.getElementById('btn-end-meeting');
            if (endBtn) endBtn.classList.remove('hidden');
        }
        init();
    } else { window.location.href = 'login.html'; }
});
});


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
        } catch (e) { }
    });
}

async function rejectMeetingProfile(message) {
    profileRejected = true;
    const roomEl = document.getElementById('room-name');
    if (roomEl) roomEl.textContent = '入室できません';
    if (typeof showDialog === 'function') {
        await showDialog(message);
    }
    try { await auth.signOut(); } catch (e) { }
    clearLocalUserKeys();
    window.location.href = 'login.html';
}

function updateLocalPreview() {
    const videoEl = document.getElementById('local-video');
    const note = document.getElementById('local-cam-off-note');
    if (videoEl && myStream && videoEl.srcObject !== myStream) {
        videoEl.srcObject = myStream;
    }
    const hasVideo = !!(myStream && myStream.getVideoTracks().some(t => t.readyState === 'live'));
    if (note) {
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
    if (!isSharing) {
        const btn = document.getElementById('btn-cam');
        const icon = document.getElementById('icon-cam');
        if (btn) btn.classList.toggle('bg-red-600', !isCamOn);
        if (icon) icon.innerHTML = isCamOn ? '<i class="fa-solid fa-video"></i>' : '<i class="fa-solid fa-video-slash"></i>';
    }
}

async function init() {
    if (!channelId) {
        document.getElementById('room-name').textContent = '会議の指定が正しくありません';
        if (typeof showDialog === 'function') {
            await showDialog('会議の指定が正しくありません。ダッシュボードから入り直してください。');
        }
        window.location.href = isTeacher ? 'teacher-dashboard.html' : 'student-dashboard.html';
        return;
    }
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
        myStream = await acquireLocalStream();
        document.getElementById('local-video').srcObject = myStream;
        updateLocalPreview();
        attachAudioMonitor('local', myStream);
    } catch (e) {
        console.warn("Media failed", e);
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
            showReconnectBanner(false);
            Object.keys(peers).forEach(pid => removeVideoStream(pid));
            sendPresenceHeartbeat();
            if (lastParticipantsSnap) processParticipantsSnapshot(lastParticipantsSnap);
            showToast('再接続しました');
        }
    });
    peer.on('disconnected', () => {
        if (peerTornDown) return;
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

    const captionBtn = document.getElementById('btn-caption');
    if (captionBtn) {
        captionBtn.classList.remove('hidden');
        if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) {
            const sub = document.getElementById('caption-sub');
            if (sub) sub.textContent = 'このブラウザでは字幕が使えません。代替としてチャットで文字連絡できます';
            captionBtn.title = '字幕はこのブラウザでは使えません。押すと代替のテキストチャットを開きます';
        }
    }
    syncControlPressed();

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

const PRESENCE_FRESH_MS = 540 * 1000;
const PRESENCE_HEARTBEAT_MS = 180 * 1000;
let presenceHeartbeat = null;
let lastHeartbeatSentAt = 0;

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
    if (!ts) return true;
    const ms = typeof ts.toMillis === 'function' ? ts.toMillis() : (ts.seconds ? ts.seconds * 1000 : 0);
    if (!ms) return true;
    return (Date.now() - ms) <= PRESENCE_FRESH_MS;
}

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
    const parentData = {
        classId: channelData.classId || null,
        channelId: channelId,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    const aff0 = (userData && Array.isArray(userData.affiliations) && userData.affiliations[0]) || {};
    const mySchoolId = (userData && userData.schoolId) || aff0.schoolId;
    const myTenantId = (userData && userData.tenantId) || aff0.tenantId;
    if (channelData.schoolId) parentData.schoolId = channelData.schoolId;
    else if (mySchoolId) parentData.schoolId = mySchoolId;
    parentData.tenantId = channelData.tenantId || myTenantId || null;
    let startedMeeting = false;
    let existing = null;
    try {
        const existingSnap = await meetingRef.get();
        existing = existingSnap && existingSnap.exists ? existingSnap.data() : null;
        if (existing) meetingDocData = existing;
    } catch (e) {
        console.warn('Meeting parent doc read skipped:', e);
    }
    if (!existing || existing.ended) {
        parentData.ended = false;
        parentData.startedAt = firebase.firestore.FieldValue.serverTimestamp();
        parentData.hostUid = currentUser.uid;
        parentData.createdBy = currentUser.uid;
        parentData.hostName = userData.name || '';
        parentData.spotlightUid = null;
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
    if (startedMeeting && parentSetOk) postMeetingStartMessage();

    selfAdmitted = computeSelfAdmitted();
    if (!selfAdmitted) updateWaitingOverlay();

    syncOwnPublicProfile(mySchoolId || undefined);

    try {
        await meetingRef.collection('participants').doc(myId).set({
            userId: currentUser.uid, name: userData.name, isTeacher, isCameraOn: isCamOn, isMicOn,
            handRaised: false, isSharing: false, waiting: !selfAdmitted,
            lastActive: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        console.error('Participant registration failed:', e);
        if (typeof showDialog === 'function') {
            showDialog('参加者一覧への登録に失敗しました。入室はできていますが、他の参加者に表示されません。\n(' + (e && e.message ? e.message : e) + ')');
        }
    }

    const roomEl = document.getElementById('room-name');
    if (roomEl) roomEl.textContent = '会議中';

    meetingStartTime = Date.now();
    updateElapsedTime();
    if (elapsedTimer) clearInterval(elapsedTimer);
    elapsedTimer = setInterval(updateElapsedTime, 1000);

    if (meetingDocUnsub) meetingDocUnsub();
    meetingDocUnsub = meetingRef.onSnapshot(doc => {
        if (!doc || !doc.exists) return;
        const data = doc.data() || {};
        meetingDocData = data;
        if (data.ended && !meetingEnded) {
            meetingEnded = true;
            if (presenceHeartbeat) { clearInterval(presenceHeartbeat); presenceHeartbeat = null; }
            teardownPeerAndMedia();
            const overlay = document.getElementById('meeting-ended-overlay');
            if (overlay) overlay.classList.remove('hidden');
        } else if (!data.ended && meetingEnded) {
            if (peerTornDown) {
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

    if (presenceHeartbeat) clearInterval(presenceHeartbeat);
    presenceHeartbeat = setInterval(sendPresenceHeartbeat, PRESENCE_HEARTBEAT_MS);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') sendPresenceHeartbeat();
    });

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

    initChat();

    if (qualityTimer) clearInterval(qualityTimer);
    qualityTimer = setInterval(updateConnectionQuality, 5000);
    if (captionSweepTimer) clearInterval(captionSweepTimer);
    captionSweepTimer = setInterval(refreshRemoteCaptions, 2000);

    const removePresence = () => { meetingRef.collection('participants').doc(myId).delete().catch(() => {}); };
    window.addEventListener('beforeunload', removePresence);
    window.addEventListener('pagehide', removePresence);
}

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
    if (!participantsState.has(pid)) return;
    if (Object.keys(peers).length >= MAX_PEER_CONNECTIONS) return;
    const call = peer.call(pid, myStream);
    if (call) { call._gbOutgoing = true; handleIncomingStream(call); }
}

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
        const existing = peers[pid];
        if (!existing._gbOutgoing || (myId && myId < pid)) { reject(); return; }
        delete peers[pid];
        try { existing.close(); } catch (e) {}
    }
    if (Object.keys(peers).length + pendingIncomingCalls.size >= MAX_PEER_CONNECTIONS) { reject(); return; }
    if (isAdmittedPeer(pid)) { answerIncomingCall(call); return; }
    if (waitingState.has(pid)) { reject(); return; }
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
    call.on('close', () => { if (peers[pid] === call) removeVideoStream(pid); });
    call.on('error', () => { if (peers[pid] === call) removeVideoStream(pid); });
}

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
        db.collection('publicProfiles').doc(uid).get()
        .then(pubDoc => (pubDoc.exists ? pubDoc : db.collection('users').doc(uid).get()),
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

function formatParticipantName(data) {
    if (!data) return '参加者';
    const effective = effectiveParticipantData(data);
    return effective.isTeacher ? `[先生] ${effective.name}` : effective.name;
}

function ensurePlaceholderTile(pid, rawData) {
    const data = effectiveParticipantData(rawData);
    const existing = document.getElementById(`video-wrapper-${pid}`);
    if (existing) {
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

    wrapper.appendChild(video); wrapper.appendChild(nameTag);
    if (!existing) grid.appendChild(wrapper);
    attachAudioMonitor(pid, stream);
    if (participantsState.has(pid)) {
        updateTileStreamState(pid, participantsState.get(pid));
        updateTileBadges(pid, participantsState.get(pid));
        updateTileCaption(pid, participantsState.get(pid));
        if (qualityState.has(pid)) updateQualityBadge(pid, qualityState.get(pid));
    }
}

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
        pinnedKey = null; pinnedAuto = false; pinnedSpotlight = false; pinnedOriginalIndex = -1;
        const stage = document.getElementById('stage-area');
        if (stage) stage.classList.add('hidden');
        const grid = document.getElementById('video-grid');
        if (grid) grid.classList.remove('strip-mode');
    }
    if (peers[pid]) { peers[pid].close(); delete peers[pid]; }
}

function syncControlPressed() {
    const set = (id, on) => { const b = document.getElementById(id); if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false'); };
    set('btn-mic', isMicOn);
    set('btn-cam', isCamOn);
    set('btn-share', isSharing);
    set('btn-hand', isHandRaised);
    set('btn-caption', captionOn);
}

function toggleMic() {
    isMicOn = !isMicOn;
    if(myStream) myStream.getAudioTracks().forEach(t => t.enabled = isMicOn);
    document.getElementById('btn-mic').classList.toggle('bg-red-600', !isMicOn);
    document.getElementById('icon-mic').innerHTML = isMicOn ? '<i class="fa-solid fa-microphone" aria-hidden="true"></i>' : '<i class="fa-solid fa-microphone-slash" aria-hidden="true"></i>';
    syncControlPressed();
    updatePresence({ isMicOn });
    updateLocalBadges();
}

async function toggleCam() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') { stopRecording(); showToast('映像の切り替えのため録画を終了しました'); }
    isCamOn = !isCamOn;
    if (isCamOn) {
        try {
            const videoStream = await navigator.mediaDevices.getUserMedia({ video: { width: 426, height: 240, frameRate: 15 } });
            const videoTrack = videoStream.getVideoTracks()[0];
            if (myStream) myStream.addTrack(videoTrack);
            else myStream = videoStream;
        } catch(e) { isCamOn = false; syncControlPressed(); updateLocalPreview(); return showDialog("カメラを起動できませんでした。ブラウザのアドレスバー付近の設定で、このサイトのカメラを許可し、他のアプリがカメラを使っていないか確認してください。"); }
    } else {
        if (myStream) myStream.getVideoTracks().forEach(t => { t.stop(); myStream.removeTrack(t); });
    }
    if (myStream) {
        replaceStream(myStream);
        const videoEl = document.getElementById('local-video');
        videoEl.srcObject = myStream;
        if (isCamOn) {
            videoEl.style.display = '';
            const note = document.getElementById('local-no-media');
            if (note) note.remove();
        }
    }
    document.getElementById('btn-cam').classList.toggle('bg-red-600', !isCamOn);
    document.getElementById('icon-cam').innerHTML = isCamOn ? '<i class="fa-solid fa-video" aria-hidden="true"></i>' : '<i class="fa-solid fa-video-slash" aria-hidden="true"></i>';
    syncControlPressed();
    updateLocalPreview();
    updatePresence({ isCameraOn: isCamOn });
    attachAudioMonitor('local', myStream);
    updateLocalBadges();
}

async function toggleShare() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') { stopRecording(); showToast('映像の切り替えのため録画を終了しました'); }
    if (isSharing) {
        if (myStream) myStream.getVideoTracks().forEach(t => { t.stop(); myStream.removeTrack(t); });
        isSharing = false;
        document.getElementById('btn-share').classList.remove('bg-indigo-600');
        updatePresence({ isSharing: false });
        if (pinnedKey === 'local' && pinnedAuto) unpinTile();
        updateLocalBadges();
        if (isCamOn) {
            isCamOn = false; toggleCam();
        } else if (myStream) {
            replaceStream(myStream);
        }
    } else {
        try {
            const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
            const screenTrack = screenStream.getVideoTracks()[0];
            if (myStream) {
                myStream.getVideoTracks().forEach(t => { t.stop(); myStream.removeTrack(t); });
                myStream.addTrack(screenTrack);
            } else {
                myStream = screenStream;
            }
            replaceStream(myStream);
            isSharing = true;
            document.getElementById('btn-share').classList.add('bg-indigo-600');
            updatePresence({ isSharing: true });
            if (!pinnedKey) pinTile('local', true);
            updateLocalBadges();
            screenTrack.addEventListener('ended', () => { if(isSharing) toggleShare(); });
        } catch (e) {
            console.error(e);
            if (e && e.name === 'NotAllowedError') showToast('画面共有をキャンセルしました');
            else if (typeof showDialog === 'function') showDialog('画面共有を開始できませんでした。ブラウザの共有許可を確認して、もう一度お試しください。');
        }
    }
    syncControlPressed();
    document.getElementById('local-video').srcObject = myStream;
    attachAudioMonitor('local', myStream);
    if (isSharing) {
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
    if (myId && channelId) {
        db.collection('meetings').doc(channelId).collection('participants').doc(myId).delete().catch(() => {});
    }
    teardownPeerAndMedia();
    window.close();
    setTimeout(() => {
        if (!window.closed) {
            window.location.href = isTeacher ? 'teacher-dashboard.html' : 'student-dashboard.html';
        }
    }, 300);
}


function toggleHand() {
    isHandRaised = !isHandRaised;
    const btn = document.getElementById('btn-hand');
    btn.classList.toggle('bg-yellow-500', isHandRaised);
    btn.classList.toggle('bg-gray-700', !isHandRaised);
    btn.classList.toggle('text-gray-900', isHandRaised);
    syncControlPressed();
    updatePresence({
        handRaised: isHandRaised,
        raisedAt: isHandRaised ? firebase.firestore.FieldValue.serverTimestamp() : null
    });
    updateLocalBadges();
}

function updateLocalBadges() {
    const hand = document.getElementById('local-hand-badge');
    if (hand) hand.style.display = isHandRaised ? 'inline-flex' : 'none';
    const handNum = document.getElementById('local-hand-num');
    if (handNum) handNum.textContent = (isHandRaised && handQueueNumbers.has(myId)) ? String(handQueueNumbers.get(myId)) : '';
    const mic = document.getElementById('local-mic-badge');
    if (mic) mic.style.display = isMicOn ? 'none' : 'inline-flex';
    const share = document.getElementById('local-share-badge');
    if (share) share.style.display = isSharing ? 'inline-flex' : 'none';
    const local = document.getElementById('local-video-container');
    if (local) local.classList.toggle('hand-raised', isHandRaised);
}

function updateTileBadges(pid, data) {
    const wrapper = document.getElementById(`video-wrapper-${pid}`);
    if (!wrapper || !data) return;
    let badges = wrapper.querySelector('.tile-badges');
    if (!badges) {
        badges = document.createElement('div');
        badges.className = 'tile-badges';
        wrapper.appendChild(badges);
    }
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

function togglePanel() {
    const panel = document.getElementById('participant-panel');
    if (!panel) return;
    const willShow = panel.classList.contains('hidden');
    const panelBtn = document.getElementById('btn-panel');
    if (panelBtn) panelBtn.setAttribute('aria-expanded', willShow ? 'true' : 'false');
    panel.classList.toggle('hidden', !willShow);
    panel.classList.toggle('flex', willShow);
    if (willShow) {
        const chatPanel = document.getElementById('chat-panel');
        if (chatPanel && !chatPanel.classList.contains('hidden')) toggleChatPanel();
        renderParticipantPanel();
    }
}

function renderParticipantPanel() {
    const list = document.getElementById('participant-list');
    if (!list) return;
    if (!list.dataset.hostHandlerAttached) {
        list.dataset.hostHandlerAttached = '1';
        list.addEventListener('click', onPanelActionClick);
    }
    const hostBar = document.getElementById('panel-host-bar');
    if (hostBar) {
        hostBar.classList.toggle('hidden', !(isTeacher && participantsState.size > 1));
        const spotBtn = document.getElementById('btn-clear-spotlight');
        if (spotBtn) spotBtn.classList.toggle('hidden', !(meetingDocData && meetingDocData.spotlightUid));
    }

    let html = '';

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

function getTileElement(key) {
    return key === 'local'
        ? document.getElementById('local-video-container')
        : document.getElementById(`video-wrapper-${key}`);
}

function togglePin(key) {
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

async function copyMeetingLink() {
    const url = window.location.href;
    try {
        await navigator.clipboard.writeText(url);
        showToast('会議リンクをコピーしました');
    } catch (e) {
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


let spotlightAppliedFor = null;

function processParticipantsSnapshot(snap) {
    if (!snap) return;
    lastParticipantsSnap = snap;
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
        ensurePlaceholderTile(pid, doc.data());
        if (selfAdmitted && !peers[pid]) { setTimeout(() => connectToNewUser(pid), 500); }
    });
    document.querySelectorAll('[id^="video-wrapper-"]').forEach(el => {
        const pid = el.id.substring('video-wrapper-'.length);
        if (!activeIds.includes(pid)) removeVideoStream(pid);
    });
    Object.keys(peers).forEach(pid => { if (!activeIds.includes(pid)) removeVideoStream(pid); });

    const activeData = new Map();
    activeDocs.forEach(d => activeData.set(d.id, d.data()));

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

    handQueueNumbers = computeHandQueueNumbers();

    let handCount = 0;
    participantsState.forEach(data => { if (data && data.handRaised) handCount++; });
    const handCountEl = document.getElementById('hand-count');
    if (handCountEl) handCountEl.textContent = String(handCount);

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
    sharingPrev.forEach((_, pid) => { if (!participantsState.has(pid)) sharingPrev.delete(pid); });

    if (prevSpotlightUid && spotlightAppliedFor !== prevSpotlightUid && !pinnedKey) applySpotlight(prevSpotlightUid);

    cleanupMuteRequests();

    renderParticipantPanel();
    flushPendingIncomingCalls();
}

function meetingLobbyEnabled() { return !!(meetingDocData && meetingDocData.lobbyEnabled); }

function admittedUidSet() { return new Set((meetingDocData && meetingDocData.admittedUids) || []); }

function participantUid(data) { return data ? (data.userId || null) : null; }

function computeSelfAdmitted() {
    if (!meetingLobbyEnabled()) return true;
    if (isTeacher) return true;
    if (!currentUser) return true;
    if (meetingDocData && meetingDocData.hostUid === currentUser.uid) return true;
    return admittedUidSet().has(currentUser.uid);
}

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

function tsMillis(ts) {
    if (!ts) return null;
    if (typeof ts.toMillis === 'function') return ts.toMillis();
    if (typeof ts.seconds === 'number') return ts.seconds * 1000;
    if (typeof ts === 'number') return ts;
    return null;
}

function isTimestampFresh(ts, windowMs) {
    if (!ts) return true;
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

async function updateMeetingDoc(patch) {
    const ref = db.collection('meetings').doc(channelId);
    try {
        await ref.update(patch);
    } catch (e) {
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

function handleMeetingDocFeatures(data) {
    if (!currentUser) return;
    const myUid = currentUser.uid;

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

    const reqAt = (data.muteRequests && typeof data.muteRequests[myUid] === 'number') ? data.muteRequests[myUid] : null;
    if (reqAt !== null && reqAt > lastMuteRequestAt) {
        if (isMicOn) {
            pendingMuteRequestAt = reqAt;
            showMuteRequestBanner(true);
        } else {
            lastMuteRequestAt = reqAt;
        }
    }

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

function applySpotlight(uid) {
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
        const uids = new Set((meetingDocData && meetingDocData.admittedUids) || []);
        participantsState.forEach(d => { const u = participantUid(d); if (u) uids.add(u); });
        waitingState.forEach(d => { const u = participantUid(d); if (u) uids.add(u); });
        if (currentUser) uids.add(currentUser.uid);
        patch.admittedUids = Array.from(uids);
    }
    await updateMeetingDoc(patch);
}

function toggleChatPanel() {
    const panel = document.getElementById('chat-panel');
    if (!panel) return;
    const willShow = panel.classList.contains('hidden');
    const chatBtn = document.getElementById('btn-chat');
    if (chatBtn) chatBtn.setAttribute('aria-expanded', willShow ? 'true' : 'false');
    panel.classList.toggle('hidden', !willShow);
    panel.classList.toggle('flex', willShow);
    chatOpen = willShow;
    if (willShow) {
        const pPanel = document.getElementById('participant-panel');
        if (pPanel && !pPanel.classList.contains('hidden')) togglePanel();
        chatUnread = 0;
        updateChatBadge();
        const box = document.getElementById('chat-messages');
        if (box) box.scrollTop = box.scrollHeight;
        const input = document.getElementById('chat-input');
        if (input) input.focus();
    }
}

function updateChatBadge() {
    const badge = document.getElementById('chat-unread');
    if (!badge) return;
    badge.textContent = String(chatUnread);
    badge.classList.toggle('hidden', chatUnread <= 0);
    const chatBtn = document.getElementById('btn-chat');
    if (chatBtn) chatBtn.setAttribute('aria-label', chatUnread > 0 ? `チャット（未読${chatUnread}件）` : 'チャット');
}

function initChat() {
    if (chatUnsub || !channelId) return;
    const input = document.getElementById('chat-input');
    if (input && !input.dataset.enterHandlerAttached) {
        input.dataset.enterHandlerAttached = '1';
        input.addEventListener('keydown', e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                sendChatMessage();
            }
        });
    }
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
    let latestFromOther = '';
    const parts = [];
    snap.forEach(doc => {
        const d = doc.data() || {};
        if (!chatSeenIds.has(doc.id)) {
            chatSeenIds.add(doc.id);
            if (chatInitialized && currentUser && d.senderId !== currentUser.uid) { newFromOthers++; latestFromOther = (d.senderName || '参加者') + ': ' + String(d.text || '').slice(0, 100); }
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
    if (newFromOthers > 0 && latestFromOther) {
        const live = document.getElementById('chat-live');
        if (live) { live.textContent = ''; setTimeout(() => { live.textContent = 'チャット ' + latestFromOther; }, 30); }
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

const AUDIO_SETTINGS_KEY = 'gakuboard.meetingAudioSettings';
let audioSettings = loadAudioSettings();

function loadAudioSettings() {
    try {
        const raw = localStorage.getItem(AUDIO_SETTINGS_KEY);
        if (raw) {
            const p = JSON.parse(raw);
            return { echo: p.echo !== false, noise: p.noise !== false, gain: p.gain !== false };
        }
    } catch (e) { }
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

async function acquireLocalStream() {
    const video = isCamOn ? { width: 426, height: 240, frameRate: 15 } : false;
    try {
        return await navigator.mediaDevices.getUserMedia({ video, audio: audioConstraints() });
    } catch (e) {
        return await navigator.mediaDevices.getUserMedia({ video, audio: true });
    }
}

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

function showReconnectBanner(show, text) {
    const banner = document.getElementById('reconnect-banner');
    if (!banner) return;
    if (text) {
        const t = document.getElementById('reconnect-banner-text');
        if (t) t.textContent = text;
    }
    banner.classList.toggle('hidden', !show);
}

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
    } catch (e) { }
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
        } catch (e) { }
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

function toggleStageFullscreen() {
    const stage = document.getElementById('stage-area');
    if (!stage) return;
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); }
    else if (stage.requestFullscreen) { stage.requestFullscreen().catch(() => {}); }
}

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
    mediaRecorder.addEventListener('dataavailable', e => { if (e.data && e.data.size > 0) recordedChunks.push(e.data); });
    mediaRecorder.addEventListener('stop', saveRecording);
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
    if (btn) { btn.classList.toggle('bg-red-600', active); btn.classList.toggle('bg-gray-700', !active); btn.setAttribute('aria-pressed', active ? 'true' : 'false'); }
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

function openChatAsCaptionAlternative(message) {
    const panel = document.getElementById('chat-panel');
    if (panel && panel.classList.contains('hidden')) toggleChatPanel();
    if (typeof showDialog === 'function') showDialog(message);
}

function toggleCaptions() {
    if (captionOn) { stopCaptions(); return; }
    if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) {
        openChatAsCaptionAlternative('このブラウザではライブ字幕が使えません。代替としてテキストチャットを開きました。聞き取りにくい内容は、チャットで文字で連絡・確認してください。');
        return;
    }
    startCaptions();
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
    captionRecognition.addEventListener('result', e => {
        const last = e.results[e.results.length - 1];
        if (!last) return;
        const text = (last[0].transcript || '').trim();
        if (!text) return;
        ownCaptionText = text;
        ownCaptionAt = Date.now();
        renderLocalCaption();
    });
    captionRecognition.addEventListener('error', e => {
        console.warn('Caption recognition error:', e && e.error);
        if (e && e.error === 'not-allowed') {
            stopCaptions();
            openChatAsCaptionAlternative('マイクの使用が許可されていないため、ライブ字幕を開始できません。代替としてテキストチャットを開きました。文字で連絡・確認してください。');
        } else if (e && e.error === 'network') {
            stopCaptions();
            showToast('ライブ字幕を継続できませんでした。代替としてテキストチャットで文字連絡してください');
        }
    });
    captionRecognition.addEventListener('end', () => {
        if (captionOn) { try { captionRecognition.start(); } catch (e) {} }
    });
    captionOn = true;
    try {
        captionRecognition.start();
    } catch (e) {
        captionOn = false;
        captionRecognition = null;
        return;
    }
    if (captionFlushTimer) clearInterval(captionFlushTimer);
    captionFlushTimer = setInterval(flushCaption, 5000);
    updateCaptionButton();
    showToast('ライブ字幕を開始しました（実験的）');
}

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
    if (btn) { btn.classList.toggle('bg-indigo-600', captionOn); btn.classList.toggle('bg-gray-700', !captionOn); btn.setAttribute('aria-pressed', captionOn ? 'true' : 'false'); }
}

function renderLocalCaption() {
    const el = document.getElementById('local-caption');
    if (!el) return;
    if (ownCaptionText && (Date.now() - ownCaptionAt) <= CAPTION_FRESH_MS) {
        el.textContent = ownCaptionText;
        el.style.display = 'block';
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
    if (!el) { el = document.createElement('div'); el.className = 'tile-caption'; el.setAttribute('aria-label', '字幕'); wrapper.appendChild(el); }
    el.textContent = text;
    el.style.display = '';
}

function refreshRemoteCaptions() {
    participantsState.forEach((data, pid) => {
        if (pid === myId) { renderLocalCaption(); return; }
        updateTileCaption(pid, data);
    });
}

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
    if (Date.now() - lr.at > 6000) return;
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
