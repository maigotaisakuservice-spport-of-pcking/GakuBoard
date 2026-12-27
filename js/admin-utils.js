// Ensure firebase is loaded before this script

/**
 * 一覧ローダの失敗表示 (管理画面共通の形):
 * コンテナの中身を「エラーメッセージ + 再試行ボタン」に差し替える。
 * コンテナが TBODY の場合は行 (tr/td) として描画するので colSpan を渡すこと。
 * UL/OL の場合は li として描画する。それ以外は p として描画する。
 * メッセージは textContent で入れるため、呼び出し側でエスケープ不要。
 *
 * @param {HTMLElement} container
 * @param {string} [msg]
 * @param {Function} [retryFn] - 「再試行」ボタンを押したときに呼ぶ関数
 * @param {number} [colSpan] - TBODY 用の列数
 */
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

/**
 * Generate a random password
 */
function generatePassword(length = 12) {
    const charset = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()_+";
    const n = charset.length;
    // 剰余の偏りを避けるため、limit 以上のバイトは棄却する (rejection sampling)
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

/**
 * Creates a user in Authentication and Firestore.
 * Uses a secondary Firebase App to create the auth user without signing out the current admin.
 *
 * @param {object} primaryDb - The Firestore instance of the logged-in admin.
 * @param {string} email
 * @param {string} password
 * @param {string} displayName
 * @param {string} role
 * @param {object} additionalData - { tenantId, schoolId, classId, etc. }
 */
async function createAccountDirectly(primaryDb, email, password, displayName, role, additionalData) {
    // プロフィールを平文で作らないため、Auth アカウント作成前に
    // 対象テナントの鍵を取得する。取れなければ何も作らずに失敗させる。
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
    // 1. Initialize Secondary App
    const secondaryAppName = "secondaryApp-" + new Date().getTime();
    const secondaryApp = firebase.initializeApp(firebaseConfig, secondaryAppName);
    const secondaryAuth = secondaryApp.auth();

    try {
        // 2. Create User in Auth (Secondary App)
        const userCredential = await secondaryAuth.createUserWithEmailAndPassword(email, password);
        const newUser = userCredential.user;

        // 3. Update Profile (DisplayName)
        await newUser.updateProfile({ displayName: displayName });

        // 3.5 確認メールを送る (2026-12-24): 管理者はメール未確認だと MFA
        // コードが送られずログインできないため、作成時点で確認メールを出す。
        // 送信失敗で作成自体は失敗させない (ログイン時の再送案内で救える)。
        try { await newUser.sendEmailVerification(); }
        catch (e) { console.warn('確認メールの送信に失敗しました:', e); }

        // 4. Create User Document in Firestore (Primary App - as Admin)
        const uid = newUser.uid;
        const userDoc = {
            email: email,
            name: displayName, // 一覧表示など大半の読み手は name を参照する (displayName だけだと "-" 表示になる)
            displayName: displayName,
            role: role,
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
            ...additionalData
        };

        // Clean undefined values
        Object.keys(userDoc).forEach(key => userDoc[key] === undefined && delete userDoc[key]);
        // authProviders は本人のログイン時にだけ記録される (ルールで本人以外の設定不可)。
        // additionalData に混ざっていても作成が拒否されないよう落とす。
        delete userDoc.authProviders;

        // ルール v3.22: 所属クラス ID 一覧 (classIds) をトップ classId と
        // affiliations から導出して同期する (先生の users 読み取り判定・
        // array-contains 名簿クエリ用)。additionalData に classIds が
        // 明示されていればそれを尊重する。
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
            // Auth アカウントだけ作られた状態。同じメールで作り直すと
            // email-already-in-use になるため、その旨を伝える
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
        // 5. Cleanup Secondary App (削除失敗で本来の結果を上書きしない)
        try { await secondaryApp.delete(); } catch (e) { /* 補助処理 */ }
    }
}

/**
 * Cascade Delete Helpers
 */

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
    return snapshot.docs.map(d => d.id); // Return IDs for further cascading if needed
}

async function deleteUserAndData(db, userId) {
    // 1. Delete Daily Records
    await deleteCollectionByQuery(db, 'daily_records', ref => ref.where('studentId', '==', userId));
    // 2. Delete Attendance Records
    await deleteCollectionByQuery(db, 'attendance', ref => ref.where('studentId', '==', userId));
    // 3. Delete MEXCBT Results (Legacy)
    await deleteCollectionByQuery(db, 'mexcbt_results', ref => ref.where('studentId', '==', userId));
    // 4. Delete MEXCBT Assignments (Legacy)
    await deleteCollectionByQuery(db, 'mexcbt_assignments', ref => ref.where('targetId', '==', userId).where('targetType', '==', 'student'));

    // 5. Delete User Doc
    await db.collection('users').doc(userId).delete();
}

async function cleanOldLogs(db, schoolId) {
    // 自動削除は無効化 (no-op)。削除基準日を端末時計 (new Date()) で計算していたため、
    // 端末の時計が進んでいる/誤設定の管理者が開くだけで、保持期間内の健康観察
    // (daily_records)・出欠 (attendance) まで消えてしまう。サーバ側 (サーバ時刻基準の
    // 定期処理) へ移行するまではクライアントから一切削除しない。
    // 呼び出し側はそのまま残し、移行時にここを差し替える。
    return;
}

async function deleteClassAndData(db, classId) {
    // 1. Find Students in Class
    const usersSnapshot = await db.collection('users').where('classId', '==', classId).get();

    // 2. Delete Each Student and their Data
    const deletePromises = usersSnapshot.docs.map(doc => deleteUserAndData(db, doc.id));
    await Promise.all(deletePromises);

    // 3. Delete Subcollections (active_boards)
    // Firestore does not delete subcollections automatically.
    // We must manually fetch and delete documents within 'active_boards'.
    const activeBoardsRef = db.collection('classes').doc(classId).collection('active_boards');
    const boardsSnap = await activeBoardsRef.get();

    if (!boardsSnap.empty) {
        const batch = db.batch();
        boardsSnap.forEach(doc => batch.delete(doc.ref));
        await batch.commit();
    }

    // 4. Delete Class Doc
    await db.collection('classes').doc(classId).delete();
}

async function deleteSchoolAndData(db, schoolId) {
    // 1. Find Classes in School
    const classesSnapshot = await db.collection('classes').where('schoolId', '==', schoolId).get();

    // 2. Delete Each Class and its data
    const deleteClassPromises = classesSnapshot.docs.map(doc => deleteClassAndData(db, doc.id));
    await Promise.all(deleteClassPromises);

    // 3. Find Users (School Admins / Unassigned Users) in School
    const usersSnapshot = await db.collection('users').where('schoolId', '==', schoolId).get();
    const deleteUserPromises = usersSnapshot.docs.map(doc => deleteUserAndData(db, doc.id));
    await Promise.all(deleteUserPromises);

    // 4. Delete Whitelist entries
    await deleteCollectionByQuery(db, 'whitelist', ref => ref.where('schoolId', '==', schoolId));

    // 5. Delete School Doc
    await db.collection('schools').doc(schoolId).delete();
}

async function deleteTenantAndData(db, tenantId) {
    // 1. Find Schools in Tenant
    const schoolsSnapshot = await db.collection('schools').where('tenantId', '==', tenantId).get();

    // 2. Delete Each School
    const deleteSchoolPromises = schoolsSnapshot.docs.map(doc => deleteSchoolAndData(db, doc.id));
    await Promise.all(deleteSchoolPromises);

    // 3. Find Users (Tenant Admins / Unassigned)
    const usersSnapshot = await db.collection('users').where('tenantId', '==', tenantId).get();
    const deleteUserPromises = usersSnapshot.docs.map(doc => deleteUserAndData(db, doc.id));
    await Promise.all(deleteUserPromises);

    // 4. Delete Whitelist entries
    await deleteCollectionByQuery(db, 'whitelist', ref => ref.where('tenantId', '==', tenantId));

    // 5. Delete Tenant Doc
    await db.collection('tenants').doc(tenantId).delete();
}

// --- 監査ログ (第3波-b) ---
// 管理操作のときだけ auditLogs に1件書く共通ヘルパー。読み取り・通常操作では呼ばない。
// 実行者のプロフィール (名前・役割・所属) は初回だけ取得してキャッシュする。
// 記録に失敗しても本体の操作は止めない (ベストエフォート)。
// v3.33: auditCounters 増分と同一トランザクションで書き、
// 大量投入レート制限 (ルール側) に対応する。失敗を伝える
// gbAuditStrict も公開する (CBT複製の fail-closed 用)。
// scope: { schoolId, tenantId } を渡すと、対象側の所属で記録する
// (例: super_admin が特定テナントを操作した場合はそのテナントの ID を渡す)。
let __gbAuditActorCache = null; // { uid, name, role, schoolId, tenantId }

// v3.33 監査ログ大量投入のレート制限: auditCounters/{uid} を
// 監査文書と同一トランザクションで増分し、文書IDを uid.seq.gen
// 形式にする。ルールが seq/gen の一致・6時間窓・ロール別上限
// (先生600・学校管理者3000・テナント/スーパー管理者6000件) を
// 強制するため、単独 add やバッチでも上限を迂回できない。
// super_admin も対象外にしない。呼び出し側 (全ページ約70箇所)
// は従来どおり gbAudit(...) を呼ぶだけでよい。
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
    // v3.35: 必須フィールド欠落の旧形文書は初期形へ移行する
    // (ルールも旧形→初期形の移行だけを許可する)。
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
            // 同時作成の競合なら既に存在する。トランザクション側で
            // 読めなければそちらで失敗として伝える。初期化できたとは
            // 記録しない (次回も初期化を試みる)。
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
        // 端末時計が進んでいる場合に窓リセットを早取りしないよう
        // 30秒の余裕を見る (窓切れ直後の最大30秒は旧窓扱い)。
        const expired = winMs === null || winMs <= Date.now() - GB_AUDIT_WINDOW_MS - 30000;
        const seq = expired ? 1 : (counter.count || 0) + 1;
        const gen = expired ? (counter.gen || 0) + 1 : (counter.gen || 0);
        if (seq > cap) {
            throw new Error('監査ログの記録上限（6時間で' + cap + '件）に達しています。時間をおいてから再試行してください。');
        }
        const ref = db.collection('auditLogs').doc(a.uid + '.' + seq + '.' + gen);
        // 存在確認の tx.get(ref) は、存在しない文書でもルール
        // v3.36 が自 uid 接頭辞の get だけを許可する。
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

// 記録失敗をエラーとして伝える版 (CBT複製など fail-closed が
// 必要な呼び出し用)。同一ページ内の監査書込みは直列化し、
// カウンタ文書へのトランザクション競合を避ける。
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
window.gbAudit = gbAudit;
window.gbAuditStrict = gbAuditStrict;

// --- CSV ダウンロード (第3波-b) ---
// rows: 2次元配列 (1行目が見出し)。UTF-8 BOM 付きで Excel でも文字化けしない。
// 数式インジェクション対策込みの共通実装は js/escape.js の gbCsvCell。
// このファイルの関数宣言が window.gbCsvCell を上書きするため、
// 共通実装への参照は宣言前に捕捉しておく (全ページで escape.js が先に読まれる)。
const __gbCsvCellShared = (typeof window !== 'undefined' && typeof window.gbCsvCell === 'function')
    ? window.gbCsvCell : null;
function gbCsvCell(v) {
    if (__gbCsvCellShared) return __gbCsvCellShared(v);
    // escape.js が読まれていない場合のフォールバック (共通実装と同じ判定)
    let s = (v === null || v === undefined) ? '' : String(v);
    const dangerous = /^\s*[=+\-@|%]/.test(s);
    const pureNumber = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s.trim());
    if (dangerous && !pureNumber) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function gbDownloadCsv(filename, rows) {
    // 復号できていない暗号文をそのまま CSV に出さない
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

// --- CSV 一括ユーザー処理 (学校管理者・テナント管理者 共通) ---
// 状態列: 1 = 追加・有効 / 2 = 利用停止 / 0 = 削除 (全データ)。
// テンプレート内の説明行 (1列目が '#' または '説明' で始まる行) は読み飛ばす。

// 説明行・空行かどうか。'#' 始まりは CSV として読んでも 1 列目に入るため確実に判定できる。
function gbCsvIsNoteRow(cols) {
    if (!cols || !cols.length) return true;
    if (cols.every(c => (c || '').trim() === '')) return true;
    const first = (cols[0] || '').trim();
    return first.startsWith('#') || first.startsWith('説明');
}
window.gbCsvIsNoteRow = gbCsvIsNoteRow;

// CSV テキストのパース (引用符・改行・BOM 対応)。説明行は除かずに返す (呼び出し側で gbCsvIsNoteRow で落とす)。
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
        else if (ch === '\r') { /* \n で処理する */ }
        else field += ch;
    }
    if (inQuotes) {
        // 引用符が閉じていないと以降の行が全部1セルに吸い込まれるため、明示的に失敗させる
        throw new Error('CSVの引用符（"）が閉じていません。Excelで「CSV UTF-8」で保存し直してください。');
    }
    if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(c => c.trim() !== ''));
}
window.gbCsvParseText = gbCsvParseText;

// UTF-8 で読めなければ Shift_JIS で読み直す (Excel 保存対策)。
function gbCsvDecodeBuffer(buffer) {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch (e) {
        return new TextDecoder('shift-jis').decode(buffer);
    }
}
window.gbCsvDecodeBuffer = gbCsvDecodeBuffer;

// 状態セルの正規化: 空欄は '1' (追加・有効)。全角数字も受け付ける。それ以外は null (行エラー)。
function gbCsvNormalizeState(value) {
    let s = (value === null || value === undefined) ? '' : String(value).trim();
    s = s.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
    if (s === '') return '1';
    if (s === '0' || s === '1' || s === '2') return s;
    return null;
}
window.gbCsvNormalizeState = gbCsvNormalizeState;

// 文書参照の配列を 500 件ずつバッチ削除する。削除できた件数を返す。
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

// クエリに一致する文書をすべて削除し、件数を返す。
async function gbCsvDeleteQuery(db, query) {
    const snap = await query.get();
    if (snap.empty) return 0;
    return gbCsvDeleteRefs(db, snap.docs.map(d => d.ref));
}
window.gbCsvDeleteQuery = gbCsvDeleteQuery;

// 1 ユーザー分のデータを uid をキーにたどって削除する (CSV 状態 0 の本体)。
// users/{uid} 本体と whitelist は呼び出し側で削除する (結果表示を分けるため)。
// scope: { schoolId, tenantId, targetSchoolId, executorRole } — 削除クエリの所属スコープ。
// executorRole は実行中の管理者の role ('school_admin' / 'tenant_admin')。
// GAKU-Talk のチャンネル列挙で、実行者の所属で証明できるクエリを選ぶために使う。
// targetSchoolId は対象ユーザー本人の schoolId。テナント管理者は自校を持たないため、
// 対象側の所属でクエリを絞らないとルールの所属分岐を証明できず削除が失敗する。
// 戻り値: { deleted: [{label, count}], failed: [{label, error}] }
// コレクションごとに失敗しても続行する (権限が無い保存先は failed に記録される)。
async function gbCsvDeleteAllUserData(db, uid, scope) {
    scope = scope || {};
    // 削除クエリには必ず所属スコープを付ける。ルールの管理者読み取り分岐は
    // resource.data.schoolId / tenantId の一致で判定されるため、uid だけで絞ると
    // クエリから所属一致を証明できず、読み取り段階で permission-denied になり、
    // 対象データの有無にかかわらず手順が失敗扱いになってしまう。
    // スコープは実行者の所属で証明できるものを選ぶ (GAKU-Talk 列挙と同じ方針):
    // 学校管理者は対象ユーザーの学校 (targetSchoolId、自校と一致する)、
    // テナント管理者は自テナント。テナント管理者は自校を持たないため、対象の
    // schoolId で絞ってもルールの学校分岐を証明できず、v3.10 追補3 まで
    // 9 カテゴリが常時失敗していた。両方を同時に付けると、tenantId を欠く
    // 旧文書が学校管理者の列挙から漏れるため、実行者ごとに片方だけを付ける。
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
    // uid (または対象者を指すフィールド) で引くクエリに所属スコープを併用する。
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

    // 小テスト: 回答 (quizAnswers.studentId) から対象テストを特定し、点数 (scores/{uid}) も消す。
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

    // 提出物は assignments/{id}/submissions サブコレクション (studentId フィールド)。
    await step('提出物', async () => {
        const asnap = await scopedQuery('assignments').get();
        let n = 0;
        for (const a of asnap.docs) {
            n += await gbCsvDeleteQuery(db, a.ref.collection('submissions').where('studentId', '==', uid));
        }
        return n;
    });

    // 旧・保護者連絡 (保護者アカウントは廃止済み。廃止前の残データ): 送信者 (fromUid) /
    // 受信者 (toUid) / 対象生徒 (studentId) のいずれかで関係するもの。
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

    // 緊急連絡の確認記録: announcements/{id}/confirmations/{uid}。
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

    // GAKU-Talk: 所属学校 (またはテナント) のチャンネル + DM チャンネルをたどる。
    // チャンネル探索は schoolId / tenantId の単一クエリにする。クラス単位の classId
    // クエリは、ルール側の分岐が親クラス文書の get() に依存していてクエリから
    // 証明できず、permission-denied になるため使わない。
    // 通常チャンネルのクエリは「実行者の所属で証明できるもの」を使う:
    // 学校管理者は schoolId == 自校 (docSchoolIsMine で証明可能)、テナント管理者は
    // tenantId == 自テナント (docTenantIsMine で証明可能)。schoolScope は対象
    // ユーザーの学校であり、テナント管理者は自校を持たないため、schoolId クエリを
    // テナント管理者が実行しても証明できず permission-denied になる。実行者は
    // scope.executorRole で判別する (未指定時は schoolId → tenantId の順に試し、
    // 一方でも成功すれば列挙できたものとする。全て失敗した場合のみ本物の失敗)。
    // DM チャンネルは channels への memberUids クエリでは列挙できない:
    // memberUids の read 分岐は「自分 (request.auth.uid) がメンバー」の場合しか
    // 証明できず、対象ユーザーの uid で絞ると管理者でもクエリ全体が落ちる
    // (これが従来、対象データが無くても Talk 2カテゴリが常時失敗した原因)。
    // そのため DM は対象ユーザーの dmIndex (文書 ID = チャンネル ID) からたどる。
    // dmIndex の管理者 read 分岐はパス上の userId と対象ユーザーの所属で判定
    // されるため、どちらの管理者でも証明できる。
    let channelRefs = null;
    let channelError = null;
    let dmIndexEntries = null; // DM索引ステップと共有する (同じ list の二重発行を避ける)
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

    // アンケートの回答: surveys/{id}/responses (studentId フィールド)。
    await step('アンケートの回答', async () => {
        const snap = await scopedQuery('surveys').get();
        let n = 0;
        for (const s of snap.docs) {
            n += await gbCsvDeleteQuery(db, s.ref.collection('responses').where('studentId', '==', uid));
        }
        return n;
    });

    // 会議の参加記録: meetings/{id}/participants (userId フィールド)。
    await step('会議の参加記録', async () => {
        const snap = await scopedQuery('meetings').get();
        let n = 0;
        for (const m of snap.docs) {
            n += await gbCsvDeleteQuery(db, m.ref.collection('participants').where('userId', '==', uid));
        }
        return n;
    });

    // DM 索引: 本人分 (users/{uid}/dmIndex) と、相手側に残る自分宛ての索引。
    await step('DM索引', async () => {
        // GAKU-Talk の列挙で取得済みなら使い回す。列挙が dmIndex 取得前に
        // 失敗していた場合は従来どおりここで取得する。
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
