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
let isTeacher = false; // プロフィール読込後に確定する。読めなければ生徒扱い (最小権限)

const peers = {}; // pid -> call
const participantDocUnsubs = {}; // pid -> unsubscribe (参加者文書の購読解除用)
let isMicOn = true;
let isCamOn = isTeacher;
let isSharing = false;

// Optimization logic:
// 38 people mesh is impossible. We implement "Teacher/Speaker Broadcast" logic.
// All students start with camera OFF.
// Only the Teacher and those with camera explicitly ON send video.

// Phase C: Firebase 初期化 (モジュール) の完了後に登録する
window.__firebaseReady.then(() => {
auth.onAuthStateChanged(async user => {
    if (user) {
        currentUser = user;
        let doc;
        try {
            doc = await db.collection('users').doc(user.uid).get();
        } catch (e) {
            console.error(e);
            const roomEl = document.getElementById('room-name');
            if (roomEl) roomEl.textContent = 'プロフィールの読み込みに失敗しました';
            if (typeof showDialog === 'function') {
                await showDialog('プロフィールの読み込みに失敗しました。ログイン画面に戻ります。\n(' + (e && e.message ? e.message : e) + ')');
            }
            window.location.href = 'login.html';
            return;
        }
        if (doc.exists) {
            userData = doc.data();
            if (!userData.name && userData.displayName) userData.name = userData.displayName; // 管理者作成アカウントは displayName のみの場合がある
            isTeacher = userData.role === 'teacher' || userData.role === 'school_admin' || userData.role === 'tenant_admin' || userData.role === 'super_admin';
            isCamOn = isTeacher;
            init();
        } else {
            // プロフィールが読めない場合は生徒扱い (最小権限) で初期化する
            userData = { name: '', role: 'student' };
            isTeacher = false;
            isCamOn = false;
            init();
        }
    } else { window.close(); }
});
});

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
    document.getElementById('room-name').textContent = "接続準備中...";
    try {
        // Reduced resolution for scalability
        myStream = await navigator.mediaDevices.getUserMedia({
            video: isCamOn ? { width: 426, height: 240, frameRate: 15 } : false,
            audio: true
        });
        document.getElementById('local-video').srcObject = myStream;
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
    peer.on('open', id => { clearTimeout(peerOpenTimeout); myId = id; joinMeetingRoom(); });
    peer.on('error', err => {
        console.error('Peer error:', err);
        const roomEl = document.getElementById('room-name');
        if (roomEl) roomEl.textContent = '接続エラーが発生しました';
    });
    peer.on('call', call => {
        call.answer(myStream);
        handleIncomingStream(call);
    });
}

// 参加者の鮮度判定: 最終活動からこの秒数以内なら「現在参加中」とみなす。
// beforeunload が発火せずに残った過去セッションの presence を数えないため。
// バックグラウンドタブではタイマーが絞られハートビート (20秒間隔) が遅延するため、
// 旧値 120秒では参加中なのに鮮度切れになることがあった。180秒に広げて耐性を上げる。
const PRESENCE_FRESH_MS = 180 * 1000;
const PRESENCE_HEARTBEAT_MS = 20 * 1000;
let presenceHeartbeat = null;

// ハートビート本体 (定期実行と visibilitychange からの即時実行で共用)
function sendPresenceHeartbeat() {
    if (!myId || !channelId) return;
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

async function joinMeetingRoom() {
    const meetingRef = db.collection('meetings').doc(channelId);
    // ルールは参加者の読み取りを「親 meetings 文書の schoolId」で判定するため、親文書を必ず用意する。
    // 作成・更新できるのは先生・管理者のみ (ルール)。生徒の場合は失敗しても参加処理は続行する。
    // 親文書の確定を待ってから参加登録と購読を始める (同時に走らせると親が無い
    // 状態で読み取りが拒否されることがあるため)。
    const parentData = {
        classId: groupId,
        channelId: channelId,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (userData && userData.schoolId) parentData.schoolId = userData.schoolId;
    if (userData && userData.tenantId) parentData.tenantId = userData.tenantId;
    try {
        await meetingRef.set(parentData, { merge: true });
    } catch (e) {
        console.warn('Meeting parent doc setup skipped:', e);
    }

    // 自分の参加登録 (ホスト自身も参加者に含める)
    try {
        await meetingRef.collection('participants').doc(myId).set({
            userId: currentUser.uid, uid: currentUser.uid, name: userData.name, isTeacher, isCameraOn: isCamOn, isMicOn,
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

    // ハートビート: 定期的に最終活動を更新し、自分の presence を生かす。
    if (presenceHeartbeat) clearInterval(presenceHeartbeat);
    presenceHeartbeat = setInterval(sendPresenceHeartbeat, PRESENCE_HEARTBEAT_MS);
    // バックグラウンドに回ったタブではタイマーが絞られハートビートが遅れるため、
    // 可視に戻ったタイミングで即時ハートビートを打って鮮度切れを防ぐ。
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') sendPresenceHeartbeat();
    });

    // 古い presence (過去セッションの残存) をベストエフォートで掃除する。
    // 他人の文書を消せるのは先生・管理者のみ (ルール)。生徒は自分の分だけ。
    // 失敗しても数え方は鮮度フィルタで正しくなるため無視する。
    meetingRef.collection('participants').get().then(snap => {
        snap.forEach(doc => {
            if (!isPresenceFresh(doc.data())) {
                doc.ref.delete().catch(() => {});
            }
        });
    }).catch(() => {});

    meetingRef.collection('participants').onSnapshot(snap => {
        // 現在参加中 (鮮度内) の集合。人数表示とタイル表示はこの集合で一致させる。
        const activeIds = snap.docs.filter(d => isPresenceFresh(d.data())).map(d => d.id);
        document.getElementById('participant-count').textContent = `参加者: ${activeIds.length}名`;
        snap.forEach(doc => {
            const pid = doc.id;
            if (pid === myId || !activeIds.includes(pid)) return;
            // メディアストリームが届いていなくても名前タイルを出す (映像が来たら差し替わる)
            ensurePlaceholderTile(pid, doc.data());
            if (!peers[pid]) { setTimeout(() => connectToNewUser(pid), 500); }
        });
        // 集合から外れた参加者のタイル (映像・プレースホルダとも) と接続を掃除する
        document.querySelectorAll('[id^="video-wrapper-"]').forEach(el => {
            const pid = el.id.substring('video-wrapper-'.length);
            if (!activeIds.includes(pid)) removeVideoStream(pid);
        });
        Object.keys(peers).forEach(pid => { if (!activeIds.includes(pid)) removeVideoStream(pid); });
    }, err => {
        console.error(err);
        document.getElementById('participant-count').textContent = '参加者: 取得エラー';
    });

    const removePresence = () => { meetingRef.collection('participants').doc(myId).delete().catch(() => {}); };
    window.addEventListener('beforeunload', removePresence);
    // beforeunload が発火しない環境でも除去を試みる
    window.addEventListener('pagehide', removePresence);
}

function connectToNewUser(pid) {
    if (peers[pid]) return;
    const call = peer.call(pid, myStream);
    handleIncomingStream(call);
}

function handleIncomingStream(call) {
    const pid = call.peer; peers[pid] = call;
    call.on('stream', userStream => { addVideoStream(pid, userStream); });
    call.on('close', () => removeVideoStream(pid));
    call.on('error', () => removeVideoStream(pid));
}

// 参加者名の表示形式 (映像タイルの名前タグと揃える)
function formatParticipantName(data) {
    if (!data || !data.name) return '参加者';
    return data.isTeacher ? `[先生] ${data.name}` : data.name;
}

// ストリーム未到達の参加者向けの、名前だけのプレースホルダタイル。
// PeerJS の stream イベントが来ない参加者 (カメラ・マイクなし等) は映像タイルが
// 生成されず、参加者数だけ増えて姿が見えない状態になっていたための対処。
// 映像が届いたら addVideoStream がこのタイルを映像タイルに差し替える。
function ensurePlaceholderTile(pid, data) {
    const existing = document.getElementById(`video-wrapper-${pid}`);
    if (existing) {
        // 既存がプレースホルダなら名前表示だけ最新化する (映像タイルには触らない)
        if (existing.dataset.placeholder === '1') {
            const nameEl = document.getElementById(`placeholder-name-${pid}`);
            if (nameEl) nameEl.textContent = formatParticipantName(data);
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

    if (participantDocUnsubs[pid]) participantDocUnsubs[pid]();
    participantDocUnsubs[pid] = db.collection('meetings').doc(channelId).collection('participants').doc(pid).onSnapshot(doc => {
        if (doc.exists) {
            const data = doc.data();
            nameTag.textContent = data.isTeacher ? `[先生] ${data.name}` : data.name;
            if(data.isTeacher) wrapper.classList.add('border-2', 'border-yellow-400');
            video.style.display = data.isCameraOn ? 'block' : 'none';
        }
    }, err => { console.error(err); });
    wrapper.appendChild(video); wrapper.appendChild(nameTag);
    if (!existing) grid.appendChild(wrapper);
}

function removeVideoStream(pid) {
    const el = document.getElementById(`video-wrapper-${pid}`); if (el) el.remove();
    if (participantDocUnsubs[pid]) { participantDocUnsubs[pid](); delete participantDocUnsubs[pid]; }
    if (peers[pid]) { peers[pid].close(); delete peers[pid]; }
}

function toggleMic() {
    isMicOn = !isMicOn;
    if(myStream) myStream.getAudioTracks().forEach(t => t.enabled = isMicOn);
    document.getElementById('btn-mic').classList.toggle('bg-red-600', !isMicOn);
    document.getElementById('icon-mic').innerHTML = isMicOn ? '<i class="fa-solid fa-microphone"></i>' : '<i class="fa-solid fa-microphone-slash"></i>';
    updatePresence({ isMicOn });
}

async function toggleCam() {
    isCamOn = !isCamOn;
    if (isCamOn) {
        try {
            const videoStream = await navigator.mediaDevices.getUserMedia({ video: { width: 426, height: 240, frameRate: 15 } });
            const videoTrack = videoStream.getVideoTracks()[0];
            if (myStream) myStream.addTrack(videoTrack);
            else myStream = videoStream; // メディア取得に失敗した環境 (myStream === null) では新しいストリーム自体を採用する
        } catch(e) { isCamOn = false; return showDialog("カメラを起動できません"); }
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
    updatePresence({ isCameraOn: isCamOn });
}

async function toggleShare() {
    if (isSharing) {
        // Stop sharing
        if (myStream) myStream.getVideoTracks().forEach(t => { t.stop(); myStream.removeTrack(t); });
        isSharing = false;
        document.getElementById('btn-share').classList.remove('bg-indigo-600');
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
            screenTrack.onended = () => { if(isSharing) toggleShare(); };
        } catch (e) { console.error(e); }
    }
    document.getElementById('local-video').srcObject = myStream;
    if (isSharing) {
        // カメラ・マイクなしで参加していた場合は、案内を消して共有画面を出す
        const videoEl = document.getElementById('local-video');
        if (videoEl) videoEl.style.display = '';
        const note = document.getElementById('local-no-media');
        if (note) note.remove();
    }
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
            showDialog('状態の更新に失敗しました。マイク/カメラの状態が他の参加者に反映されない場合があります。');
        }
    });
}

function hangup() {
    if (presenceHeartbeat) { clearInterval(presenceHeartbeat); presenceHeartbeat = null; }
    // 退出時に自分の presence を明示的に除去する (beforeunload だけでは残る場合があるため)
    if (myId && channelId) {
        db.collection('meetings').doc(channelId).collection('participants').doc(myId).delete().catch(() => {});
    }
    if(myStream) myStream.getTracks().forEach(t => t.stop());
    window.close();
    // スクリプトで開いていないタブ (同一タブ遷移で入室した場合) は close() が効かないため、ダッシュボードへ戻る
    setTimeout(() => {
        if (!window.closed) {
            window.location.href = isTeacher ? 'teacher-dashboard.html' : 'student-dashboard.html';
        }
    }, 300);
}
