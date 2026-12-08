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
        btn.addEventListener('click', () => retryFn());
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

        await primaryDb.collection('users').doc(uid).set(userDoc);

        return { uid, email, password, displayName };

    } catch (error) {
        console.error("Error creating user directly:", error);
        throw error;
    } finally {
        // 5. Cleanup Secondary App
        await secondaryApp.delete();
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
    if (!schoolId) return;
    const oneYearAgo = new Date();
    oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);


    // 1. Daily Records
    // Note: Use simple query to avoid composite index requirements if possible, but rules require schoolId.
    // If 'createdAt' index is missing combined with 'schoolId', this might fail.
    // We assume the user has created necessary indexes or we catch the error gracefully.
    try {
        await deleteCollectionByQuery(db, 'daily_records', ref =>
            ref.where('schoolId', '==', schoolId).where('createdAt', '<', oneYearAgo)
        );

        await deleteCollectionByQuery(db, 'attendance', ref =>
            ref.where('schoolId', '==', schoolId).where('createdAt', '<', oneYearAgo)
        );
    } catch(e) {
        console.warn("Log cleanup failed (likely missing index):", e);
    }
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
