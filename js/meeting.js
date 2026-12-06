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
    } catch (e) { console.warn("Media failed", e); }

    peer = new Peer({ host: '0.peerjs.com', port: 443, secure: true });
    peer.on('open', id => { myId = id; joinMeetingRoom(); });
    peer.on('call', call => {
        call.answer(myStream);
        handleIncomingStream(call);
    });
}

function joinMeetingRoom() {
    const meetingRef = db.collection('meetings').doc(channelId);
    // ルールは参加者の読み取りを「親 meetings 文書の schoolId」で判定するため、親文書を必ず用意する。
    // 作成・更新できるのは先生・管理者のみ (ルール)。生徒の場合は失敗しても参加処理は続行する。
    const parentData = {
        classId: groupId,
        channelId: channelId,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (userData && userData.schoolId) parentData.schoolId = userData.schoolId;
    if (userData && userData.tenantId) parentData.tenantId = userData.tenantId;
    meetingRef.set(parentData, { merge: true }).catch(e => console.warn('Meeting parent doc setup skipped:', e));

    meetingRef.collection('participants').doc(myId).set({
        userId: currentUser.uid, uid: currentUser.uid, name: userData.name, isTeacher, isCameraOn: isCamOn, isMicOn,
        lastActive: firebase.firestore.FieldValue.serverTimestamp()
    }).catch(e => {
        // D14: 参加登録の失敗は無言にしない (親文書未作成などで拒否される場合がある)。
        // 入室自体はできているため、参加者一覧に出ない旨だけを伝える。
        console.error('Participant registration failed:', e);
        if (typeof showDialog === 'function') {
            showDialog('参加者一覧への登録に失敗しました。入室はできていますが、他の参加者に表示されません。\n(' + (e && e.message ? e.message : e) + ')');
        }
    });

    meetingRef.collection('participants').onSnapshot(snap => {
        document.getElementById('participant-count').textContent = `参加者: ${snap.size}名`;
        snap.forEach(doc => {
            const pid = doc.id;
            if (pid !== myId && !peers[pid]) { setTimeout(() => connectToNewUser(pid), 500); }
        });
        const activeIds = snap.docs.map(d => d.id);
        Object.keys(peers).forEach(pid => { if (!activeIds.includes(pid)) removeVideoStream(pid); });
    }, err => {
        console.error(err);
        document.getElementById('participant-count').textContent = '参加者: 取得エラー';
    });

    window.addEventListener('beforeunload', () => { meetingRef.collection('participants').doc(myId).delete(); });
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

function addVideoStream(pid, stream) {
    if (document.getElementById(`video-wrapper-${pid}`)) return;
    const grid = document.getElementById('video-grid');
    const wrapper = document.createElement('div');
    wrapper.id = `video-wrapper-${pid}`;
    wrapper.className = "video-wrapper border border-gray-700";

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
    wrapper.appendChild(video); wrapper.appendChild(nameTag); grid.appendChild(wrapper);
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
            myStream.addTrack(videoTrack);
        } catch(e) { isCamOn = false; return showDialog("カメラを起動できません"); }
    } else {
        myStream.getVideoTracks().forEach(t => { t.stop(); myStream.removeTrack(t); });
    }
    replaceStream(myStream);
    document.getElementById('local-video').srcObject = myStream;
    document.getElementById('btn-cam').classList.toggle('bg-red-600', !isCamOn);
    document.getElementById('icon-cam').innerHTML = isCamOn ? '<i class="fa-solid fa-video"></i>' : '<i class="fa-solid fa-video-slash"></i>';
    updatePresence({ isCameraOn: isCamOn });
}

async function toggleShare() {
    if (isSharing) {
        // Stop sharing
        myStream.getVideoTracks().forEach(t => { t.stop(); myStream.removeTrack(t); });
        isSharing = false;
        document.getElementById('btn-share').classList.remove('bg-indigo-600');
        // If camera was on, restart it, else just go audio-only
        if (isCamOn) {
            isCamOn = false; toggleCam(); // Re-toggle will do it
        } else {
            replaceStream(myStream);
        }
    } else {
        try {
            const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
            const screenTrack = screenStream.getVideoTracks()[0];
            // Remove existing video tracks if any
            myStream.getVideoTracks().forEach(t => { t.stop(); myStream.removeTrack(t); });
            myStream.addTrack(screenTrack);
            replaceStream(myStream);
            isSharing = true;
            document.getElementById('btn-share').classList.add('bg-indigo-600');
            screenTrack.onended = () => { if(isSharing) toggleShare(); };
        } catch (e) { console.error(e); }
    }
    document.getElementById('local-video').srcObject = myStream;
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
    if(myStream) myStream.getTracks().forEach(t => t.stop());
    window.close();
}
