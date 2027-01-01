function showLoadError(container, msg, retryFn, colSpan) {
    if (!container) return;
    const text = msg || '読み込みに失敗しました。通信環境を確認してください。';
    container.innerHTML = '';
    let host;
    if (container.tagName === 'TBODY') {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = colSpan || 1;
        td.className = 'p-4 text-center text-red-500';
        tr.appendChild(td);
        container.appendChild(tr);
        host = td;
    } else if (container.tagName === 'UL' || container.tagName === 'OL') {
        const li = document.createElement('li');
        li.className = 'py-4 text-red-500';
        container.appendChild(li);
        host = li;
    } else {
        const p = document.createElement('p');
        p.className = 'text-red-500 text-sm';
        container.appendChild(p);
        host = p;
    }
    host.appendChild(document.createTextNode(text));
    if (typeof retryFn === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'gb-btn gb-btn-sm';
        btn.style.marginLeft = '0.5rem';
        btn.textContent = '再試行';
        btn.title = 'もう一度読み込みます';
        btn.addEventListener('click', async () => {
            if (btn.disabled) return;
            btn.disabled = true;
            btn.textContent = '読み込み中...';
            try { await retryFn(); }
            catch (e) { console.warn('再試行に失敗しました:', e); }
            finally { btn.disabled = false; btn.textContent = '再試行'; }
        });
        host.appendChild(btn);
    }
}
window.showLoadError = showLoadError;

function generatePassword(length = 12) {
    const charset = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()_+";
    const n = charset.length;
    const limit = 256 - (256 % n);
    const buf = new Uint8Array(1);
    let retVal = "";
    while (retVal.length < length) {
        crypto.getRandomValues(buf);
        if (buf[0] >= limit) continue;
        retVal += charset.charAt(buf[0] % n);
    }
    return retVal;
}

async function createAccountDirectly(primaryDb, email, password, displayName, role, additionalData) {
    const targetTenantId = additionalData && additionalData.tenantId;
    if (!targetTenantId) {
        throw new Error('所属テナントが指定されていないためアカウントを作成できません。');
    }
    if (!window.FieldCrypto) {
        throw new Error('暗号化モジュールを読み込めないためアカウントを作成できません。再読み込みしてください。');
    }
    window.FieldCrypto.setCurrentTenant(targetTenantId);
    const currentAdmin = (typeof auth !== 'undefined' && auth.currentUser) || null;
    const gotKey = currentAdmin
        ? await window.FieldCrypto.ensureKey(currentAdmin, targetTenantId)
        : window.FieldCrypto.hasKey(targetTenantId);
    if (!gotKey) {
        throw new Error('暗号化キーを取得できないためアカウントを作成できません。' +
            'テナント鍵が発行されているか確認してください。');
    }
    const secondaryAppName = "secondaryApp-" + new Date().getTime();
    const secondaryApp = firebase.initializeApp(firebaseConfig, secondaryAppName);
    const secondaryAuth = secondaryApp.auth();

    try {
        const userCredential = await secondaryAuth.createUserWithEmailAndPassword(email, password);
        const newUser = userCredential.user;

        await newUser.updateProfile({ displayName: displayName });

        try { await newUser.sendEmailVerification(); }
        catch (e) { console.warn('確認メールの送信に失敗しました:', e); }

        const uid = newUser.uid;
        const userDoc = {
            email: email,
            name: displayName,
            displayName: displayName,
            role: role,
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
            ...additionalData
        };

        Object.keys(userDoc).forEach(key => userDoc[key] === undefined && delete userDoc[key]);
        delete userDoc.authProviders;

        if (!Array.isArray(userDoc.classIds)) {
            const ids = [];
            if (typeof userDoc.classId === 'string' && userDoc.classId) ids.push(userDoc.classId);
            if (Array.isArray(userDoc.affiliations)) {
                userDoc.affiliations.forEach(a => {
                    if (a && typeof a.classId === 'string' && a.classId && !ids.includes(a.classId)) ids.push(a.classId);
                });
            }
            userDoc.classIds = ids;
        }

        try {
            await primaryDb.collection('users').doc(uid).set(userDoc);
        } catch (profileError) {
            const err = new Error('ログイン用アカウントは作成できましたが、プロフィールの保存に失敗しました。' +
                '同じメールアドレスでは作り直せない場合があります。一覧に表示されない場合は、' +
                '本人がログイン画面から登録するか、サポートへ連絡してください。');
            err.code = profileError && profileError.code;
            err.cause = profileError;
            throw err;
        }

        return { uid, email, password, displayName };

    } catch (error) {
        console.error("Error creating user directly:", error);
        throw error;
    } finally {
        try { await secondaryApp.delete(); } catch (e) { }
    }
}


async function deleteCollectionByQuery(db, collectionName, queryFn) {
    const collectionRef = db.collection(collectionName);
    const query = queryFn(collectionRef);
    const snapshot = await query.get();

    if (snapshot.empty) return [];

    const batchSize = 500;
    const batches = [];
    let currentBatch = db.batch();
    let count = 0;

    snapshot.docs.forEach((doc) => {
        currentBatch.delete(doc.ref);
        count++;
        if (count >= batchSize) {
            batches.push(currentBatch);
            currentBatch = db.batch();
            count = 0;
        }
    });
    if (count > 0) {
        batches.push(currentBatch);
    }

    await Promise.all(batches.map(b => b.commit()));
    return snapshot.docs.map(d => d.id);
}

async function deleteUserAndData(db, userId) {
    await deleteCollectionByQuery(db, 'daily_records', ref => ref.where('studentId', '==', userId));
    await deleteCollectionByQuery(db, 'attendance', ref => ref.where('studentId', '==', userId));
    await deleteCollectionByQuery(db, 'mexcbt_results', ref => ref.where('studentId', '==', userId));
    await deleteCollectionByQuery(db, 'mexcbt_assignments', ref => ref.where('targetId', '==', userId).where('targetType', '==', 'student'));

    await db.collection('users').doc(userId).delete();
}

async function cleanOldLogs(db, schoolId) {
    return;
}

async function deleteClassAndData(db, classId) {
    const usersSnapshot = await db.collection('users').where('classId', '==', classId).get();

    const deletePromises = usersSnapshot.docs.map(doc => deleteUserAndData(db, doc.id));
    await Promise.all(deletePromises);

    const activeBoardsRef = db.collection('classes').doc(classId).collection('active_boards');
    const boardsSnap = await activeBoardsRef.get();

    if (!boardsSnap.empty) {
        const batch = db.batch();
        boardsSnap.forEach(doc => batch.delete(doc.ref));
        await batch.commit();
    }

    await db.collection('classes').doc(classId).delete();
}

async function deleteSchoolAndData(db, schoolId) {
    const classesSnapshot = await db.collection('classes').where('schoolId', '==', schoolId).get();

    const deleteClassPromises = classesSnapshot.docs.map(doc => deleteClassAndData(db, doc.id));
    await Promise.all(deleteClassPromises);

    const usersSnapshot = await db.collection('users').where('schoolId', '==', schoolId).get();
    const deleteUserPromises = usersSnapshot.docs.map(doc => deleteUserAndData(db, doc.id));
    await Promise.all(deleteUserPromises);

    await deleteCollectionByQuery(db, 'whitelist', ref => ref.where('schoolId', '==', schoolId));

    await db.collection('schools').doc(schoolId).delete();
}

async function deleteTenantAndData(db, tenantId) {
    const schoolsSnapshot = await db.collection('schools').where('tenantId', '==', tenantId).get();

    const deleteSchoolPromises = schoolsSnapshot.docs.map(doc => deleteSchoolAndData(db, doc.id));
    await Promise.all(deleteSchoolPromises);

    const usersSnapshot = await db.collection('users').where('tenantId', '==', tenantId).get();
    const deleteUserPromises = usersSnapshot.docs.map(doc => deleteUserAndData(db, doc.id));
    await Promise.all(deleteUserPromises);

    await deleteCollectionByQuery(db, 'whitelist', ref => ref.where('tenantId', '==', tenantId));

    await db.collection('tenants').doc(tenantId).delete();
}

let __gbAuditActorCache = null;

const GB_AUDIT_WINDOW_MS = 6 * 3600e3;
const GB_AUDIT_CAPS = { student: 10, teacher: 600, school_admin: 3000, tenant_admin: 6000, super_admin: 6000 };
let __gbAuditCounterEnsuredUid = null;
let __gbAuditQueue = Promise.resolve();

function __gbAuditTsMs(v) {
    if (!v) return null;
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (typeof v.seconds === 'number') return v.seconds * 1000;
    return null;
}

async function __gbAuditEnsureCounter(uid) {
    if (__gbAuditCounterEnsuredUid === uid) return;
    const ref = db.collection('auditCounters').doc(uid);
    const snap = await ref.get();
    const d = snap.exists ? (snap.data() || {}) : null;
    if (!d || d.count === undefined || d.gen === undefined
        || d.windowStart === undefined) {
        try {
            await ref.set({
                count: 0, gen: 0,
                windowStart: firebase.firestore.FieldValue.serverTimestamp(),
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        } catch (e) {
            return;
        }
    }
    __gbAuditCounterEnsuredUid = uid;
}

async function __gbAuditWrite(a, data) {
    await __gbAuditEnsureCounter(a.uid);
    const counterRef = db.collection('auditCounters').doc(a.uid);
    const cap = GB_AUDIT_CAPS[a.role] || 600;
    await db.runTransaction(async tx => {
        const snap = await tx.get(counterRef);
        if (!snap.exists) throw new Error('監査ログ用カウンタを初期化できませんでした。再試行してください。');
        const counter = snap.data() || {};
        const winMs = __gbAuditTsMs(counter.windowStart);
        const expired = winMs === null || winMs <= Date.now() - GB_AUDIT_WINDOW_MS - 30000;
        const seq = expired ? 1 : (counter.count || 0) + 1;
        const gen = expired ? (counter.gen || 0) + 1 : (counter.gen || 0);
        if (seq > cap) {
            throw new Error('監査ログの記録上限（6時間で' + cap + '件）に達しています。時間をおいてから再試行してください。');
        }
        const ref = db.collection('auditLogs').doc(a.uid + '.' + seq + '.' + gen);
        const existing = await tx.get(ref);
        if (existing.exists) throw new Error('監査ログの記録が競合しました。再試行してください。');
        tx.update(counterRef, {
            count: seq,
            gen: gen,
            windowStart: expired
                ? firebase.firestore.FieldValue.serverTimestamp()
                : counter.windowStart,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        tx.set(ref, data);
    });
}

async function gbAuditStrict(action, targetType, targetId, targetName, detail, scope) {
    if (typeof auth === 'undefined' || typeof db === 'undefined') {
        throw new Error('監査ログを記録できませんでした。');
    }
    const user = auth.currentUser;
    if (!user) throw new Error('監査ログを記録できませんでした（未ログイン）。');
    if (!__gbAuditActorCache || __gbAuditActorCache.uid !== user.uid) {
        const doc = await db.collection('users').doc(user.uid).get();
        if (!doc.exists) throw new Error('監査ログを記録できませんでした（プロフィールなし）。');
        const d = doc.data();
        __gbAuditActorCache = {
            uid: user.uid,
            name: d.name || d.displayName || '',
            role: d.role || '',
            schoolId: d.schoolId || null,
            tenantId: d.tenantId || null
        };
    }
    const a = __gbAuditActorCache;
    const data = {
        actorUid: a.uid,
        actorName: a.name,
        actorRole: a.role,
        action: action || '',
        targetType: targetType || '',
        targetId: targetId || '',
        targetName: targetName || '',
        detail: String(detail || '').slice(0, 500),
        schoolId: (scope && scope.schoolId) || a.schoolId || null,
        tenantId: (scope && scope.tenantId) || a.tenantId || null,
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    const run = __gbAuditQueue.then(() => __gbAuditWrite(a, data), () => __gbAuditWrite(a, data));
    __gbAuditQueue = run.then(() => {}, () => {});
    return run;
}

async function gbAudit(action, targetType, targetId, targetName, detail, scope) {
    try {
        await gbAuditStrict(action, targetType, targetId, targetName, detail, scope);
    } catch (e) {
        console.warn('監査ログの記録に失敗しました (操作自体は継続します):', e);
    }
}
// 平文のまま残った名称（テナント/学校/クラス）を暗号化保存へ移行する。
// entries: [{ id, rawName, tenantId }]（rawName は復号前の生の値）。
// 鍵がある場合のみ、1回の呼び出しで最大20件まで。名前が途中で変更されていたら
// 上書きしない（トランザクション内で生の値が一致する場合のみ更新）。
async function gbMigratePlainNames(collectionName, entries) {
    if (!window.FieldCrypto || typeof db === 'undefined') return 0;
    let migrated = 0;
    for (const entry of (entries || []).slice(0, 20)) {
        if (!entry || typeof entry.rawName !== 'string' || !entry.rawName) continue;
        if (window.FieldCrypto.isEncryptedValue(entry.rawName)) continue;
        const keyTenantId = entry.tenantId || entry.id;
        if (!window.FieldCrypto.hasKey(keyTenantId)) continue;
        try {
            const ref = db.collection(collectionName).doc(entry.id);
            await db.runTransaction(async tx => {
                const snap = await tx.get(ref);
                if (!snap.exists) return;
                const raw = typeof snap._rawData === 'function' ? snap._rawData() : null;
                if (!raw || raw.name !== entry.rawName) return;
                const update = { name: entry.rawName };
                if (entry.tenantId) update.tenantId = entry.tenantId;
                tx.update(ref, update);
            });
            migrated++;
        } catch (e) { /* 移行失敗時は平文のまま残し、次回一覧表示で再試行する */ }
    }
    return migrated;
}
window.gbMigratePlainNames = gbMigratePlainNames;
window.gbAudit = gbAudit;
window.gbAuditStrict = gbAuditStrict;

const __gbCsvCellShared = (typeof window !== 'undefined' && typeof window.gbCsvCell === 'function')
    ? window.gbCsvCell : null;
function gbCsvCell(v) {
    if (__gbCsvCellShared) return __gbCsvCellShared(v);
    let s = (v === null || v === undefined) ? '' : String(v);
    const dangerous = /^\s*[=+\-@|%]/.test(s);
    const pureNumber = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s.trim());
    if (dangerous && !pureNumber) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function gbDownloadCsv(filename, rows) {
    const hasEnc = rows.some(r => r.some(c =>
        window.FieldCrypto && window.FieldCrypto.isEncryptedValue(c)));
    if (hasEnc) {
        const msg = '暗号化データを読み取れない項目があるため、CSV出力を中止しました。再ログインしてからお試しください。';
        if (typeof window.showDialog === 'function') window.showDialog(msg);
        else alert(msg);
        return false;
    }
    const csv = '\uFEFF' + rows.map(r => r.map(gbCsvCell).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
}
window.gbDownloadCsv = gbDownloadCsv;


function gbCsvIsNoteRow(cols) {
    if (!cols || !cols.length) return true;
    if (cols.every(c => (c || '').trim() === '')) return true;
    const first = (cols[0] || '').trim();
    return first.startsWith('#') || first.startsWith('説明');
}
window.gbCsvIsNoteRow = gbCsvIsNoteRow;

function gbCsvParseText(text) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
            if (ch === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; }
                else inQuotes = false;
            } else field += ch;
        } else if (ch === '"') inQuotes = true;
        else if (ch === ',') { row.push(field); field = ''; }
        else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
        else if (ch === '\r') { }
        else field += ch;
    }
    if (inQuotes) {
        throw new Error('CSVの引用符（"）が閉じていません。Excelで「CSV UTF-8」で保存し直してください。');
    }
    if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(c => c.trim() !== ''));
}
window.gbCsvParseText = gbCsvParseText;

function gbCsvDecodeBuffer(buffer) {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch (e) {
        return new TextDecoder('shift-jis').decode(buffer);
    }
}
window.gbCsvDecodeBuffer = gbCsvDecodeBuffer;

function gbCsvNormalizeState(value) {
    let s = (value === null || value === undefined) ? '' : String(value).trim();
    s = s.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
    if (s === '') return '1';
    if (s === '0' || s === '1' || s === '2') return s;
    return null;
}
window.gbCsvNormalizeState = gbCsvNormalizeState;

async function gbCsvDeleteRefs(db, refs) {
    let count = 0;
    for (let i = 0; i < refs.length; i += 500) {
        const chunk = refs.slice(i, i + 500);
        const batch = db.batch();
        chunk.forEach(r => batch.delete(r));
        await batch.commit();
        count += chunk.length;
    }
    return count;
}
window.gbCsvDeleteRefs = gbCsvDeleteRefs;

async function gbCsvDeleteQuery(db, query) {
    const snap = await query.get();
    if (snap.empty) return 0;
    return gbCsvDeleteRefs(db, snap.docs.map(d => d.ref));
}
window.gbCsvDeleteQuery = gbCsvDeleteQuery;

async function gbCsvDeleteAllUserData(db, uid, scope) {
    scope = scope || {};
    const schoolScope = scope.targetSchoolId || scope.schoolId || null;
    const tenantScope = scope.tenantId || null;
    const useTenantScope = scope.executorRole === 'tenant_admin' && !!tenantScope;
    const deleted = [];
    const failed = [];
    const step = async (label, fn) => {
        try {
            const n = await fn();
            if (n > 0) deleted.push({ label, count: n });
            return n;
        } catch (e) {
            console.warn(`CSV一括削除: ${label} の削除に失敗しました`, e);
            failed.push({ label, error: e });
            return 0;
        }
    };
    const scopedQuery = (collectionName) => {
        let q = db.collection(collectionName);
        if (useTenantScope) q = q.where('tenantId', '==', tenantScope);
        else if (schoolScope) q = q.where('schoolId', '==', schoolScope);
        else if (tenantScope) q = q.where('tenantId', '==', tenantScope);
        return q;
    };
    const scopedUserQuery = (collectionName, field) => {
        let q = db.collection(collectionName).where(field, '==', uid);
        if (useTenantScope) q = q.where('tenantId', '==', tenantScope);
        else if (schoolScope) q = q.where('schoolId', '==', schoolScope);
        return q;
    };

    await step('毎日の記録', () => gbCsvDeleteQuery(db, scopedUserQuery('daily_records', 'studentId')));
    await step('出欠記録', () => gbCsvDeleteQuery(db, scopedUserQuery('attendance', 'studentId')));
    await step('旧テスト結果', () => gbCsvDeleteQuery(db, scopedUserQuery('mexcbt_results', 'studentId')));
    await step('旧テスト割当', () => gbCsvDeleteQuery(db, scopedUserQuery('mexcbt_assignments', 'targetId').where('targetType', '==', 'student')));

    let quizIds = [];
    await step('小テストの回答', async () => {
        const snap = await scopedUserQuery('quizAnswers', 'studentId').get();
        quizIds = [...new Set(snap.docs.map(d => d.data().quizId).filter(Boolean))];
        if (snap.empty) return 0;
        return gbCsvDeleteRefs(db, snap.docs.map(d => d.ref));
    });
    await step('小テストの点数', async () => {
        let n = 0;
        for (const qid of quizIds) {
            const ref = db.collection('quizzes').doc(qid).collection('scores').doc(uid);
            const doc = await ref.get();
            if (doc.exists) { await ref.delete(); n++; }
        }
        return n;
    });

    await step('提出物', async () => {
        const asnap = await scopedQuery('assignments').get();
        let n = 0;
        for (const a of asnap.docs) {
            n += await gbCsvDeleteQuery(db, a.ref.collection('submissions').where('studentId', '==', uid));
        }
        return n;
    });

    await step('旧・保護者連絡（廃止前のデータ）', async () => {
        const refs = new Map();
        for (const f of ['fromUid', 'toUid', 'studentId']) {
            let q = db.collection('parentMessages').where(f, '==', uid);
            if (useTenantScope) q = q.where('tenantId', '==', tenantScope);
            else if (schoolScope) q = q.where('schoolId', '==', schoolScope);
            const snap = await q.get();
            snap.forEach(d => refs.set(d.ref.path, d.ref));
        }
        if (refs.size === 0) return 0;
        return gbCsvDeleteRefs(db, [...refs.values()]);
    });

    await step('緊急連絡の確認記録', async () => {
        const snap = await scopedQuery('announcements').get();
        let n = 0;
        for (const a of snap.docs) {
            const ref = a.ref.collection('confirmations').doc(uid);
            const doc = await ref.get();
            if (doc.exists) { await ref.delete(); n++; }
        }
        return n;
    });

    let channelRefs = null;
    let channelError = null;
    let dmIndexEntries = null;
    try {
        const byPath = new Map();
        const candidates = [];
        if (scope.executorRole === 'tenant_admin') {
            if (tenantScope) candidates.push(['tenantId', tenantScope]);
        } else if (scope.executorRole === 'school_admin') {
            if (schoolScope) candidates.push(['schoolId', schoolScope]);
        } else {
            if (schoolScope) candidates.push(['schoolId', schoolScope]);
            if (tenantScope) candidates.push(['tenantId', tenantScope]);
        }
        let enumError = null;
        let enumOk = candidates.length === 0;
        for (const [field, value] of candidates) {
            try {
                const snap = await db.collection('channels').where(field, '==', value).get();
                snap.forEach(d => byPath.set(d.ref.path, d.ref));
                enumOk = true;
            } catch (e) {
                enumError = e;
            }
        }
        if (!enumOk) throw enumError;
        const dmSnap = await db.collection('users').doc(uid).collection('dmIndex').get();
        dmIndexEntries = dmSnap.docs.map(d => ({ ref: d.ref, channelId: d.id, partnerUid: (d.data() || {}).partnerUid || '' }));
        for (const entry of dmIndexEntries) {
            const cref = db.collection('channels').doc(entry.channelId);
            byPath.set(cref.path, cref);
        }
        channelRefs = [...byPath.values()];
    } catch (e) {
        channelError = e;
    }
    await step('GAKU-Talkの発言', async () => {
        if (channelError) throw channelError;
        let n = 0;
        for (const cref of channelRefs) {
            n += await gbCsvDeleteQuery(db, cref.collection('messages').where('senderId', '==', uid));
        }
        return n;
    });
    await step('GAKU-Talkの既読', async () => {
        if (channelError) throw channelError;
        let n = 0;
        for (const cref of channelRefs) {
            const ref = cref.collection('reads').doc(uid);
            const doc = await ref.get();
            if (doc.exists) { await ref.delete(); n++; }
        }
        return n;
    });

    await step('アンケートの回答', async () => {
        const snap = await scopedQuery('surveys').get();
        let n = 0;
        for (const s of snap.docs) {
            n += await gbCsvDeleteQuery(db, s.ref.collection('responses').where('studentId', '==', uid));
        }
        return n;
    });

    await step('会議の参加記録', async () => {
        const snap = await scopedQuery('meetings').get();
        let n = 0;
        for (const m of snap.docs) {
            n += await gbCsvDeleteQuery(db, m.ref.collection('participants').where('userId', '==', uid));
        }
        return n;
    });

    await step('DM索引', async () => {
        let entries = dmIndexEntries;
        if (!entries) {
            const snap = await db.collection('users').doc(uid).collection('dmIndex').get();
            entries = snap.docs.map(d => ({ ref: d.ref, channelId: d.id, partnerUid: (d.data() || {}).partnerUid || '' }));
        }
        let n = 0;
        let ownFailed = false;
        try {
            n += await gbCsvDeleteRefs(db, entries.map(e => e.ref));
        } catch (e) {
            ownFailed = true;
            console.warn('CSV一括削除: DM索引 (本人分) の削除に失敗しました', e);
        }
        for (const entry of entries) {
            if (!entry.partnerUid) continue;
            try {
                const pref = db.collection('users').doc(entry.partnerUid).collection('dmIndex').doc(entry.channelId);
                const pdoc = await pref.get();
                if (pdoc.exists) { await pref.delete(); n++; }
            } catch (e) {
                console.warn('CSV一括削除: DM索引 (相手側) の削除に失敗しました', e);
            }
        }
        if (ownFailed && n === 0 && entries.length > 0) throw new Error('DM索引を削除できませんでした');
        return n;
    });

    return { deleted, failed };
}
window.gbCsvDeleteAllUserData = gbCsvDeleteAllUserData;
