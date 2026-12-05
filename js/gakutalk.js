// escape.js 未読込ページでも安全側に倒すためのフォールバック (通常は js/escape.js が先に読まれる)
if (typeof window !== 'undefined' && typeof window.escapeHtml !== 'function') {
    window.escapeHtml = function (v) { if (v === null || v === undefined) return ''; return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\//g, '&#x2F;'); };
    window.sanitizeUrl = function (v) { if (v === null || v === undefined) return '#'; var u = String(v).trim(); return /^(https?:\/\/|\/|\.\/|\.\.\/|#)/i.test(u) ? window.escapeHtml(u) : '#'; };
}
// js/gakutalk.js

let currentUser = null;
let userData = null;
let currentGroupId = null;
let currentChannelId = null;
let msgUnsubscribe = null;
let chanUnsubscribe = null;

auth.onAuthStateChanged(async user => {
    if (user) {
        currentUser = user;
        let doc;
        try {
            doc = await db.collection('users').doc(user.uid).get();
        } catch (e) {
            console.error(e);
            await showDialog('プロフィールの読み込みに失敗しました。ログイン画面に戻ります。\n(' + (e && e.message ? e.message : e) + ')');
            window.location.href = 'login.html';
            return;
        }
        if (doc.exists) {
            userData = doc.data();
            if (!userData.name && userData.displayName) userData.name = userData.displayName; // 管理者作成アカウントは displayName のみの場合がある

            // Check Tenant Settings for GAKU-Talk
            let tenantDoc;
            try {
                tenantDoc = await db.collection('tenants').doc(userData.tenantId).get();
            } catch (e) {
                console.error(e);
                await showDialog('テナント情報の読み込みに失敗しました。ログイン画面に戻ります。\n(' + (e && e.message ? e.message : e) + ')');
                window.location.href = 'login.html';
                return;
            }
            if(!tenantDoc.exists || tenantDoc.data().gakutalkEnabled !== true) {
                await showDialog("GAKU-Talkは現在ご利用いただけません（テナント管理者により無効化されています）");
                window.close();
                return;
            }

            document.getElementById('user-info').textContent = `${userData.name} さん`;
            loadGroups();
        } else {
            await showDialog('プロフィールが見つかりませんでした。ログイン画面に戻ります。');
            window.location.href = 'login.html';
            return;
        }
    } else {
        window.location.href = 'login.html';
    }
});

async function loadGroups() {
    const grid = document.getElementById('groups-grid');
    grid.innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">読み込み中...</p>';

    let query;
    if (userData.role === 'school_admin' || userData.role === 'tenant_admin' || userData.role === 'super_admin') {
        query = db.collection('classes').where('schoolId', '==', userData.schoolId);
    } else {
        const ids = [];
        if (userData.classId) ids.push(userData.classId);
        if (userData.affiliations) userData.affiliations.forEach(a => ids.push(a.classId));

        if (ids.length === 0) {
            grid.innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">所属しているグループがありません</p>';
            return;
        }

        // Split into chunks of 10 for Firestore 'in' query
        const chunks = [];
        for (let i = 0; i < ids.length; i += 10) {
            chunks.push(ids.slice(i, i + 10));
        }

        const groups = [];
        for (const chunk of chunks) {
            const snap = await db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get();
            snap.forEach(d => groups.push({id: d.id, ...d.data()}));
        }

        renderGroups(groups);
        return;
    }

    const snap = await query.get();
    const groups = [];
    snap.forEach(d => groups.push({id: d.id, ...d.data()}));
    renderGroups(groups);
}

function renderGroups(groups) {
    const grid = document.getElementById('groups-grid');
    grid.innerHTML = '';

    if (groups.length === 0) {
        grid.innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">表示できるグループがありません</p>';
        return;
    }

    groups.forEach(data => {
        const typeLabel = data.type === 'club' ? '部活動' : 'クラス';
        const card = document.createElement('div');
        card.className = "group-card bg-white p-6 rounded-2xl shadow-sm border border-gray-100 cursor-pointer transition hover:shadow-md hover:border-indigo-300 flex flex-col justify-between";
        card.onclick = () => enterGroup(data.id, data.name);
        card.innerHTML = `
            <div>
                <span class="text-xs font-bold px-2 py-1 rounded bg-indigo-50 text-indigo-600 mb-2 inline-block">${typeLabel}</span>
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
}

function enterGroup(groupId, groupName) {
    currentGroupId = groupId;
    document.getElementById('group-list-screen').classList.add('hidden');
    document.getElementById('chat-screen').classList.remove('hidden');
    document.getElementById('selected-group-name').textContent = groupName;

    if (userData.role === 'teacher' || userData.role === 'school_admin') {
        document.getElementById('btn-add-channel').classList.remove('hidden');
    }

    loadChannels(groupId);
}

function exitGroup() {
    currentGroupId = null;
    currentChannelId = null;
    if (msgUnsubscribe) msgUnsubscribe();
    if (chanUnsubscribe) chanUnsubscribe();
    document.getElementById('chat-screen').classList.add('hidden');
    document.getElementById('group-list-screen').classList.remove('hidden');
}

function loadChannels(groupId) {
    const list = document.getElementById('channel-list');
    list.innerHTML = '';

    if (chanUnsubscribe) chanUnsubscribe();

    // ルール v3: チャネル文書に schoolId が無いと、配下メッセージの所属判定 (親チャネルの schoolId 照合) が通らない
    let chanQuery = db.collection('channels').where('classId', '==', groupId);
    if (userData.schoolId) chanQuery = chanQuery.where('schoolId', '==', userData.schoolId);
    chanUnsubscribe = chanQuery
        .onSnapshot(snap => {
            list.innerHTML = '';
            if (snap.empty) {
                // Auto create "一般" if teacher
                if (userData.role === 'teacher' || userData.role === 'school_admin') {
                    db.collection('channels').add({
                        classId: groupId,
                        schoolId: userData.schoolId,
                        tenantId: userData.tenantId,
                        name: "一般",
                        createdAt: firebase.firestore.FieldValue.serverTimestamp()
                    });
                    list.innerHTML = '<p class="text-xs text-gray-400">チャネルを作成中...</p>';
                } else {
                    // 生徒等はチャネルを作成できないため、自動作成を待つ表示にはしない
                    list.innerHTML = '<p class="text-xs text-gray-400">先生がチャネルを作成するまでお待ちください</p>';
                }
                return;
            }

            snap.forEach(doc => {
                const data = doc.data();
                const div = document.createElement('div');
                div.className = "flex items-center group";
                const btn = document.createElement('button');
                btn.className = `flex-grow text-left px-3 py-2 rounded text-sm font-medium transition ${currentChannelId === doc.id ? 'bg-indigo-50 text-indigo-700 font-bold' : 'text-gray-600 hover:bg-gray-100'}`;
                btn.textContent = `# ${data.name}`;
                btn.onclick = () => selectChannel(doc.id, data.name);

                div.appendChild(btn);

                if (userData.role === 'teacher' || userData.role === 'school_admin') {
                    const editBtn = document.createElement('button');
                    editBtn.className = "opacity-0 group-hover:opacity-100 text-gray-400 hover:text-indigo-600 px-1 text-xs transition";
                    editBtn.innerHTML = "✎";
                    editBtn.onclick = (e) => { e.stopPropagation(); editChannel(doc.id, data.name); };

                    const delBtn = document.createElement('button');
                    delBtn.className = "opacity-0 group-hover:opacity-100 text-gray-400 hover:text-red-600 px-1 text-xs transition";
                    delBtn.innerHTML = "×";
                    delBtn.onclick = (e) => { e.stopPropagation(); deleteChannel(doc.id); };

                    div.appendChild(editBtn);
                    div.appendChild(delBtn);
                }

                list.appendChild(div);
            });

            if (!currentChannelId && !snap.empty) {
                const first = snap.docs[0];
                selectChannel(first.id, first.data().name);
            }
        }, err => {
            console.error(err);
            list.innerHTML = '<p class="text-xs text-red-500">チャネルの読み込みに失敗しました: ' + escapeHtml(err.message) + '</p>';
        });
}

async function createNewChannel() {
    const name = prompt("チャネル名を入力してください (例: 連絡事項)");
    if (!name) return;
    try {
        await db.collection('channels').add({
            classId: currentGroupId,
            schoolId: userData.schoolId,
            tenantId: userData.tenantId,
            name: name,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        await showDialog("作成に失敗しました: " + e.message);
    }
}

async function editChannel(id, oldName) {
    const name = prompt("チャネル名を変更:", oldName);
    if (!name || name === oldName) return;
    await db.collection('channels').doc(id).update({ name: name });
}

async function deleteChannel(id) {
    if (!(await showConfirm("チャネルを削除しますか？メッセージも全て削除されます。"))) return;
    await db.collection('channels').doc(id).delete();
    // Note: In real app, should use functions to delete sub-collections
}

function selectChannel(chanId, chanName) {
    currentChannelId = chanId;
    document.getElementById('current-channel-name').textContent = `# ${chanName}`;

    // UI Update
    document.querySelectorAll('#channel-list button').forEach(btn => {
        if (btn.textContent === `# ${chanName}`) {
            btn.classList.add('bg-indigo-50', 'text-indigo-700', 'font-bold');
            btn.classList.remove('text-gray-600', 'hover:bg-gray-100');
        } else {
            btn.classList.remove('bg-indigo-50', 'text-indigo-700', 'font-bold');
            btn.classList.add('text-gray-600', 'hover:bg-gray-100');
        }
    });

    loadMessages(chanId);
}

function loadMessages(chanId) {
    if (msgUnsubscribe) msgUnsubscribe();

    const container = document.getElementById('chat-messages');
    container.innerHTML = '<p class="text-center py-10 text-gray-400">メッセージを読み込み中...</p>';

    msgUnsubscribe = db.collection('channels').doc(chanId).collection('messages')
        .orderBy('createdAt', 'asc')
        .limitToLast(100)
        .onSnapshot(snap => {
            container.innerHTML = '';
            if (snap.empty) {
                container.innerHTML = '<p class="text-center py-10 text-gray-400">メッセージがありません</p>';
                return;
            }

            snap.forEach(doc => {
                const data = doc.data();
                const isMe = data.senderId === currentUser.uid;

                const div = document.createElement('div');
                div.className = `flex ${isMe ? 'justify-end' : 'justify-start'}`;

                const time = data.createdAt ? data.createdAt.toDate().toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) : '';

                const wrapper = document.createElement('div');
                wrapper.className = `max-w-xs md:max-w-md ${isMe ? 'bg-indigo-600 text-white rounded-l-xl rounded-tr-xl' : 'bg-white border text-gray-800 rounded-r-xl rounded-tl-xl'} p-3 shadow-sm relative`;

                if (!isMe) {
                    const name = document.createElement('p');
                    name.className = "text-xs font-bold text-indigo-600 mb-1";
                    name.textContent = data.senderName;
                    wrapper.appendChild(name);
                }

                const msgBody = document.createElement('p');
                msgBody.className = "text-sm whitespace-pre-wrap";
                msgBody.textContent = data.text;
                wrapper.appendChild(msgBody);

                const timeEl = document.createElement('p');
                timeEl.className = `text-right text-xs mt-1 ${isMe ? 'text-indigo-200' : 'text-gray-400'}`;
                timeEl.textContent = time;
                wrapper.appendChild(timeEl);

                div.appendChild(wrapper);
                container.appendChild(div);
            });
            container.scrollTop = container.scrollHeight;
        }, err => {
            console.error(err);
            container.innerHTML = '<p class="text-center py-10 text-red-500">メッセージの読み込みに失敗しました: ' + escapeHtml(err.message) + '</p>';
        });
}

async function sendMessage() {
    const input = document.getElementById('msg-input');
    const text = input.value.trim();
    if (!text || !currentChannelId) return;

    input.value = '';
    const sendBtn = document.getElementById('btn-send-message');
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '送信中...'; }
    try {
        await db.collection('channels').doc(currentChannelId).collection('messages').add({
            senderId: currentUser.uid,
            senderName: userData.name,
            text: text,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        console.error(e);
        await showDialog("送信に失敗しました: " + e.message);
    } finally {
        if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = '送信'; }
    }
}

// Meeting
function startMeeting() {
    if (!currentChannelId) return;
    const url = `meeting.html?groupId=${encodeURIComponent(currentGroupId)}&channelId=${encodeURIComponent(currentChannelId)}`;
    window.open(url, '_blank', 'width=1200,height=800');
}
