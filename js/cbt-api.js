// js/cbt-api.js — GakuCabinet APIモジュール (A案: 独立アプリ+論理API, 2026-12-26)
//
// GakuBoard本体は getAvailability / getTodaySummary と導線リンクだけを使い、
// CBTアプリ (cbt/) はこのモジュールの関数だけを通して Firestore に触る。
// クラス一覧・名簿取得もこのモジュール内に閉じ、本体へ漏らさない。
// 防御は Firestore ルール側 (別トラック)。暗号化は js/field-crypto.js の
// ファサードが自動で行う前提で、このモジュールは平文のまま読み書きする。
// そのため field-crypto の ENCRYPTED_FIELDS に次が登録されていることが必須:
//   cbtExams: title, description, authorName (questions /
//             publishedAnswers は v3.31 でサブ文書へ分離し空必須)
//   content: questions / published: answers, explanations
//   key: answers, explanations (既存 key に explanations 追加)
//   cbtAttempts: answers, studentName
//   scores: score, maxScore, perQuestion, comments, studentName
//             (既存 scores に perQuestion, comments 追加)
//   cbtQuestionBank: text, choices, answer, explanation, authorName
// 配信範囲の所属検証 (ルール v3.32): 管理者系 (学校/テナント管理者・
// super_admin) の試験は、ソート済み対象クラスを12件ずつ検証済み
// チャンク文書 (cbtScopeChunks、10〜12件は6件サブチャンク参照)
// に保存し、試験の scopeChunkIds が classIds の区間と完全一致
// することをルールで証明する (最大60クラス)。先生は担当集合
// との差分で全検証されるためチャンク不要。scopeChunkIds /
// チャンク文書はIDのみで個人情報を含まないため暗号化対象外。
// 作成回数は cbtCounters で制限する (v3.33 ロール別・24時間窓:
// 試験 先生40/管理者100、バンク 先生200/学校管理者500、
// チャンク 管理者300。文書IDは uid.seq.gen)。監査ログも
// auditCounters 増分と同一トランザクションで書く (v3.33、
// 6時間窓で先生600・学校管理者3000・テナント/スーパー6000)。
//
// profile の形: users/{uid} の data() に uid を付けたもの
//   { uid, role, name, tenantId, schoolId, classId, classIds, affiliations }
// uid が無い場合は auth.currentUser.uid で補う。
//
// 時刻フィールド (startsAt / endsAt / publishAt / deadlineAt) は Firestore
// Timestamp で保存する。入力は ms数値 / Date / Timestamp / ISO文字列を受ける。
// 読み取り側は CbtApi.tsMs(value) で ms に直せる。
//
// 結果公開の考え方:
//   - publishMode=immediate: 採点保存で点数が生徒から読めるようになる
//     (ルール側で publishMode=immediate の scores 読み取り許可が前提)。
//     正解 (publishedAnswers) の写しと status=published 化は、受付中だと
//     未受験者に正解が漏れるため締切後にだけ行う。締切操作時に採点済みが
//     あれば自動で公開処理まで進める。
//   - publishMode=scheduled: publishAt 経過で点数が読める (ルール前提)。
//     正解の写しは publishAt 経過後の採点保存か publishResults 操作で行う
//     (Firestore はフィールド単位で隠せないため、事前に写すと漏れる)。
//   - publishMode=manual: publishResults 操作でのみ公開する。
(function () {
    'use strict';

    var SCHEMA_VERSION = 1;
    var LIMITS = {
        examsTeacher: 100,
        examsStudentPerClass: 50,
        bank: 200,
        attemptsPerExam: 500,
        myAttempts: 100,
        // 名簿は1クラス60人まで (分析の取得上限を抑える)。
        rosterPerClass: 60,
        // v3.33 作成回数上限の代表値 (24時間窓・ロール別。実際の
        // 上限は RATE_FIELDS の caps がルール側カウンタと一致する)。
        createExamsPerDay: 40,
        createBankPerDay: 200,
        createChunksPerDay: 300,
        questions: 100,
        choicesMin: 2,
        choicesMax: 8,
        // 配信範囲 (学年/学校/テナント) は保存時に classIds へ展開するため
        // 上限は学年・学校全体を収められる 60。管理者配信も
        // 12クラス/チャンク x 5件で 60 まで対応 (ルール v3.32)。
        classIds: 60,
        classes: 300,
        leaveEvents: 50,
        title: 100,
        questionText: 2000,
        choiceText: 500
    };
    var MODES = ['quiz', 'check', 'exam'];
    var QUESTION_TYPES = ['single', 'multi', 'short', 'number', 'essay'];
    var PUBLISH_MODES = ['immediate', 'manual', 'scheduled'];
    // 配信範囲。保存時に classIds へ展開し、生徒側クエリ
    // (classIds array-contains) とルールの所属判定は変えない。
    // scopeType 無しの既存試験は 'classes' として扱う。
    var SCOPE_TYPES = ['classes', 'grade', 'school', 'tenant'];

    // ---------------------------------------------------------------
    // 小物 (純粋関数含む)
    // ---------------------------------------------------------------
    function tsMs(v) {
        if (v === null || v === undefined) return null;
        if (typeof v === 'number') return isFinite(v) ? v : null;
        if (v instanceof Date) return v.getTime();
        if (typeof v.toMillis === 'function') return v.toMillis();
        if (typeof v.toDate === 'function') return v.toDate().getTime();
        if (typeof v.seconds === 'number') return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1e6);
        if (typeof v === 'string') {
            var t = Date.parse(v);
            return isNaN(t) ? null : t;
        }
        return null;
    }

    function toTimestamp(ms) {
        if (ms === null || ms === undefined) return null;
        if (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.Timestamp) {
            return firebase.firestore.Timestamp.fromMillis(ms);
        }
        return ms;
    }

    function serverTs() {
        if (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue) {
            return firebase.firestore.FieldValue.serverTimestamp();
        }
        return Date.now();
    }

    function uidOf(profile) {
        if (profile && (profile.uid || profile.id)) return profile.uid || profile.id;
        if (typeof auth !== 'undefined' && auth.currentUser) return auth.currentUser.uid;
        return null;
    }

    function affiliationOf(profile) {
        var aff = (profile && Array.isArray(profile.affiliations) && profile.affiliations[0]) || {};
        return {
            tenantId: (profile && profile.tenantId) || aff.tenantId || null,
            schoolId: (profile && profile.schoolId) || aff.schoolId || null
        };
    }

    function classIdsOf(profile) {
        var ids = [];
        function add(id) { if (id && ids.indexOf(id) === -1) ids.push(id); }
        if (!profile) return ids;
        add(profile.classId);
        if (Array.isArray(profile.classIds)) profile.classIds.forEach(add);
        if (Array.isArray(profile.affiliations)) {
            profile.affiliations.forEach(function (a) { if (a) add(a.classId); });
        }
        return ids;
    }

    function isStaff(profile) {
        return !!profile && ['teacher', 'school_admin', 'tenant_admin', 'super_admin'].indexOf(profile.role) !== -1;
    }

    // クラス名から学年を判定する。クラス文書に学年フィールドは無く、
    // クラス名の正規形は「1年A組」(school-admin / rollover の例示)。
    // 全角数字は NFKC で半角化し、先頭の「N年」(任意で高/中/小の前置)
    // だけを学年とみなす。判定できない名前は null (学年候補に出さない)。
    function gradeOfClassName(name) {
        if (!name) return null;
        var t = String(name);
        if (typeof t.normalize === 'function') t = t.normalize('NFKC');
        var m = t.match(/^\s*(?:高|中|小)?\s*([0-9]{1,2})\s*年/);
        if (!m) return null;
        var g = parseInt(m[1], 10);
        return (g >= 1 && g <= 12) ? g : null;
    }

    function isClubClass(c) { return !!c && c.type === 'club'; }

    // 配信範囲を classIds へ展開する純粋関数。
    // classes: 展開候補のクラス一覧 ({id,name,type,schoolId,tenantId})
    // opts: { schoolId, tenantId, restrictToIds }
    //   restrictToIds がある場合 (先生の学年配信) はその集合内だけに絞る。
    // 戻り値: { classIds, label, totalInScope, partial }
    //   label は表示用 (例「1学年全体」「学校全体」「テナント全体」)。
    //   partial=true は範囲内の一部しか対象にできていない場合。
    function expandScope(classes, scopeType, grade, opts) {
        opts = opts || {};
        var list = (Array.isArray(classes) ? classes : []).filter(function (c) {
            return c && c.id && !isClubClass(c);
        });
        var inScope;
        var label;
        if (scopeType === 'grade') {
            inScope = list.filter(function (c) {
                return gradeOfClassName(c.name) === grade
                    && (!opts.schoolId || c.schoolId === opts.schoolId);
            });
            label = grade + '学年全体';
        } else if (scopeType === 'school') {
            inScope = list.filter(function (c) {
                return !opts.schoolId || c.schoolId === opts.schoolId;
            });
            label = '学校全体';
        } else if (scopeType === 'tenant') {
            inScope = list.filter(function (c) {
                return !opts.tenantId || c.tenantId === opts.tenantId;
            });
            label = 'テナント全体';
        } else {
            return { classIds: [], label: '', totalInScope: 0, partial: false };
        }
        var total = inScope.length;
        var picked = inScope;
        if (Array.isArray(opts.restrictToIds)) {
            picked = inScope.filter(function (c) { return opts.restrictToIds.indexOf(c.id) !== -1; });
        }
        var partial = picked.length < total;
        if (partial && scopeType === 'grade') label = grade + '学年（担当クラス）';
        else if (partial) label = label + '（一部）';
        return {
            classIds: picked.map(function (c) { return c.id; }),
            label: label,
            totalInScope: total,
            partial: partial
        };
    }

    // 試験の配信範囲表示ラベル。classes は保存ラベルが古くなりうるため
    // 呼び出し側でクラス名から組み立てる想定で、ここでは範囲系だけ返す。
    function scopeLabelOf(exam) {
        if (!exam) return '';
        var type = SCOPE_TYPES.indexOf(exam.scopeType) !== -1 ? exam.scopeType : 'classes';
        if (type === 'classes') return '';
        if (exam.scopeLabel) return String(exam.scopeLabel);
        if (type === 'grade') return (exam.scopeGrade || '') + '学年全体';
        if (type === 'school') return '学校全体';
        return 'テナント全体';
    }

    function snapToObj(doc) {
        var d = doc.data() || {};
        d.id = doc.id;
        return d;
    }

    function round2(n) { return Math.round(n * 100) / 100; }

    function shuffle(arr) {
        var a = arr.slice();
        for (var i = a.length - 1; i > 0; i--) {
            var j = Math.floor(Math.random() * (i + 1));
            var t = a[i]; a[i] = a[j]; a[j] = t;
        }
        return a;
    }

    function newQid() {
        return 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }

    // 短答の正規化: 全角→半角 (NFKC)、前後空白除去、連続空白圧縮、
    // 英字小文字化、末尾の句点除去。
    function normalizeShortAnswer(s) {
        if (s === null || s === undefined) return '';
        var t = String(s);
        if (typeof t.normalize === 'function') t = t.normalize('NFKC');
        t = t.replace(/[\s\u3000]+/g, ' ').trim().toLowerCase();
        t = t.replace(/[。．.]+$/g, '').trim();
        return t;
    }

    function parseNumberAnswer(v) {
        if (typeof v === 'number') return isFinite(v) ? v : null;
        if (v === null || v === undefined) return null;
        var t = String(v);
        if (typeof t.normalize === 'function') t = t.normalize('NFKC');
        t = t.replace(/[,\s]/g, '');
        if (!t) return null;
        var n = Number(t);
        return isFinite(n) ? n : null;
    }

    function isBlankAnswer(v) {
        if (v === null || v === undefined) return true;
        if (typeof v === 'string') return v.trim() === '';
        if (Array.isArray(v)) return v.length === 0;
        return false;
    }

    // 自動採点 (純粋関数)。
    // exam: { questions: [{qid,type,choices,points}], partialCreditMulti }
    // key:  { answers: {qid: 正解} } または answers マップそのもの
    // answers: {qid: 回答}
    // 戻り値: { score, maxScore, perQuestion: {qid: 得点},
    //           details: {qid: {score,max,correct,pending}},
    //           status: 'auto'|'manual_pending', pendingQids: [] }
    // 記述 (essay) は回答がある場合だけ pending (得点0で保留)。
    // 複数選択の部分点: (正解選択の割合 - 誤選択の割合) を 0..1 に丸める。
    // 誤選択の割合の分母は「正解でない選択肢の数」。
    function gradeAttempt(exam, key, answers) {
        var questions = (exam && Array.isArray(exam.questions)) ? exam.questions : [];
        var keyAnswers = (key && key.answers && typeof key.answers === 'object') ? key.answers
            : (key && typeof key === 'object' ? key : {});
        var my = (answers && typeof answers === 'object') ? answers : {};
        var perQuestion = {};
        var details = {};
        var pendingQids = [];
        var score = 0;
        var maxScore = 0;
        questions.forEach(function (q) {
            var points = (typeof q.points === 'number' && isFinite(q.points)) ? q.points : 0;
            maxScore += points;
            var correct = keyAnswers[q.qid];
            var mine = my[q.qid];
            var got = 0;
            var isCorrect = false;
            var pending = false;
            if (q.type === 'single') {
                isCorrect = typeof mine === 'number' && typeof correct === 'number' && mine === correct;
                got = isCorrect ? points : 0;
            } else if (q.type === 'multi') {
                var corr = Array.isArray(correct) ? correct : [];
                var sel = Array.isArray(mine) ? mine.filter(function (v) { return typeof v === 'number'; }) : [];
                var hits = sel.filter(function (v) { return corr.indexOf(v) !== -1; }).length;
                var misses = sel.length - hits;
                isCorrect = corr.length > 0 && hits === corr.length && misses === 0;
                if (isCorrect) {
                    got = points;
                } else if (exam && exam.partialCreditMulti && corr.length > 0 && sel.length > 0) {
                    var wrongTotal = Math.max(1, (Array.isArray(q.choices) ? q.choices.length : corr.length) - corr.length);
                    var ratio = hits / corr.length - misses / wrongTotal;
                    if (ratio < 0) ratio = 0;
                    if (ratio > 1) ratio = 1;
                    got = round2(points * ratio);
                } else {
                    got = 0;
                }
            } else if (q.type === 'short') {
                var acceptable = Array.isArray(correct) ? correct
                    : (correct === null || correct === undefined ? [] : [correct]);
                var normMine = normalizeShortAnswer(mine);
                isCorrect = normMine !== '' && acceptable.some(function (a) {
                    return normalizeShortAnswer(a) === normMine;
                });
                got = isCorrect ? points : 0;
            } else if (q.type === 'number') {
                var spec = (correct && typeof correct === 'object') ? correct : { value: correct, tolerance: 0 };
                var expected = parseNumberAnswer(spec.value);
                var tolerance = parseNumberAnswer(spec.tolerance);
                if (tolerance === null || tolerance < 0) tolerance = 0;
                var value = parseNumberAnswer(mine);
                isCorrect = value !== null && expected !== null && Math.abs(value - expected) <= tolerance;
                got = isCorrect ? points : 0;
            } else if (q.type === 'essay') {
                if (isBlankAnswer(mine)) {
                    isCorrect = false;
                    got = 0;
                } else {
                    pending = true;
                    isCorrect = null;
                    got = 0;
                    pendingQids.push(q.qid);
                }
            }
            got = round2(got);
            perQuestion[q.qid] = got;
            details[q.qid] = { score: got, max: points, correct: isCorrect, pending: pending };
            score += got;
        });
        return {
            score: round2(score),
            maxScore: round2(maxScore),
            perQuestion: perQuestion,
            details: details,
            status: pendingQids.length ? 'manual_pending' : 'auto',
            pendingQids: pendingQids
        };
    }

    // 結果が今の時点で生徒に見える状態か (点数の可視判定)。
    function isResultsVisible(exam, nowMs) {
        if (!exam) return false;
        var now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (exam.status === 'published') return true;
        if (exam.publishMode === 'immediate') return true;
        if (exam.publishMode === 'scheduled') {
            var at = tsMs(exam.publishAt);
            return (exam.status === 'closed' || exam.status === 'published')
                && at !== null && now >= at;
        }
        return false;
    }

    // ---------------------------------------------------------------
    // 監査ログ (H3): 先生の CBT 重要操作もルールで許可される。
    // 記録失敗を握り潰さずエラーとして伝える (fail-closed)。
    // v3.33: 本体 gbAudit と同じ仕組みに統一する。auditCounters
    // を監査文書と同一トランザクションで増分し、文書IDを
    // uid.seq.gen 形式にする。ルールが6時間窓・ロール別上限
    // (先生600・学校管理者3000・テナント/スーパー管理者6000)
    // を強制するため、単独 add やバッチでも迂回できない。
    // super_admin も対象外にしない。
    // ---------------------------------------------------------------
    var AUDIT_WINDOW_MS = 6 * 3600e3;
    var AUDIT_CAPS = { teacher: 600, school_admin: 3000, tenant_admin: 6000, super_admin: 6000 };
    var auditCounterEnsuredUid = null;
    var auditQueue = Promise.resolve();

    function ensureAuditCounter(uid) {
        if (auditCounterEnsuredUid === uid) return Promise.resolve();
        var ref = db.collection('auditCounters').doc(uid);
        return ref.get().then(function (snap) {
            // v3.35: 必須フィールド欠落の旧形文書は初期形へ移行する。
            var d = snap.exists ? (snap.data() || {}) : null;
            if (d && d.count !== undefined && d.gen !== undefined
                && d.windowStart !== undefined) {
                auditCounterEnsuredUid = uid; return undefined;
            }
            return ref.set({
                count: 0, gen: 0, windowStart: serverTs(), updatedAt: serverTs()
            }).then(function () { auditCounterEnsuredUid = uid; }, function () {
                // 同時作成の競合なら既に存在する。トランザクション
                // 側で読めなければそちらで失敗として伝える。
                auditCounterEnsuredUid = uid;
            });
        });
    }

    function auditWrite(profile, data) {
        var uid = uidOf(profile);
        return ensureAuditCounter(uid).then(function () {
            var counterRef = db.collection('auditCounters').doc(uid);
            var cap = AUDIT_CAPS[profile && profile.role] || 600;
            return db.runTransaction(function (tx) {
                return tx.get(counterRef).then(function (snap) {
                    if (!snap.exists) {
                        throw new Error('監査ログ用カウンタを初期化できませんでした。再試行してください。');
                    }
                    var counter = snap.data() || {};
                    var winMs = tsMs(counter.windowStart);
                    // 端末時計が進んでいる場合に窓リセットを早取り
                    // しないよう30秒の余裕を見る。
                    var expired = winMs === null
                        || winMs <= Date.now() - AUDIT_WINDOW_MS - 30000;
                    var seq = expired ? 1 : (counter.count || 0) + 1;
                    var gen = expired ? (counter.gen || 0) + 1 : (counter.gen || 0);
                    if (seq > cap) {
                        throw new Error('監査ログの記録上限（6時間で' + cap
                            + '件）に達しています。時間をおいてから再試行してください。');
                    }
                    var ref = db.collection('auditLogs').doc(uid + '.' + seq + '.' + gen);
                    // 存在確認の tx.get(ref) は、存在しない文書でも
                    // ルール v3.36 が自 uid 接頭辞の get だけを許可する
                    // (旧ルールでは read が resource.data の null 参照で
                    // permission-denied になり作成全体が失敗していた)。
                    return tx.get(ref).then(function (existing) {
                        if (existing.exists) {
                            throw new Error('監査ログの記録が競合しました。再試行してください。');
                        }
                        tx.update(counterRef, {
                            count: seq,
                            gen: gen,
                            windowStart: expired ? serverTs() : counter.windowStart,
                            updatedAt: serverTs()
                        });
                        tx.set(ref, data);
                    });
                });
            });
        });
    }

    function audit(profile, action, targetType, targetId, targetName, detail, scope) {
        if (typeof db === 'undefined' || !uidOf(profile)) {
            return Promise.reject(new Error('監査ログを記録できませんでした。'));
        }
        var data = {
            actorUid: uidOf(profile) || '',
            actorName: (profile && (profile.name || profile.displayName)) || '',
            actorRole: (profile && profile.role) || '',
            action: action || '',
            targetType: targetType || '',
            targetId: targetId || '',
            targetName: targetName || '',
            detail: String(detail || '').slice(0, 500),
            schoolId: (scope && scope.schoolId) || (profile && profile.schoolId) || null,
            tenantId: (scope && scope.tenantId) || (profile && profile.tenantId) || null,
            createdAt: serverTs()
        };
        // 同一ページ内の監査書込みは直列化し、カウンタ文書への
        // トランザクション競合を避ける。
        var run = auditQueue.then(function () { return auditWrite(profile, data); },
            function () { return auditWrite(profile, data); });
        auditQueue = run.then(function () {}, function () {});
        return run.then(function () { return undefined; }, function (e) {
            throw new Error('監査ログの記録に失敗しました。操作が完了している'
                + '可能性があります。画面を再読み込みして状態を確認してください。'
                + '（' + ((e && e.message) || e) + '）');
        });
    }

    function auditExam(profile, action, exam, detail) {
        return audit(profile, action, 'cbt_exam', exam && exam.id, (exam && exam.title) || '', detail,
            { schoolId: exam && exam.schoolId, tenantId: exam && exam.tenantId });
    }

    // ---------------------------------------------------------------
    // 試験データの正規化・検証
    // ---------------------------------------------------------------
    function modeDefaults(mode) {
        if (mode === 'quiz') {
            return { durationMin: 0, maxAttempts: 0, publishMode: 'immediate', showAnswers: true, shuffleQuestions: false, shuffleChoices: false };
        }
        if (mode === 'exam') {
            return { durationMin: 50, maxAttempts: 1, publishMode: 'manual', showAnswers: false, shuffleQuestions: true, shuffleChoices: true };
        }
        return { durationMin: 50, maxAttempts: 1, publishMode: 'manual', showAnswers: true, shuffleQuestions: false, shuffleChoices: false };
    }

    function normalizeQuestions(questions) {
        if (!Array.isArray(questions)) return [];
        return questions.slice(0, LIMITS.questions).map(function (q) {
            q = q || {};
            var type = QUESTION_TYPES.indexOf(q.type) !== -1 ? q.type : 'single';
            var out = {
                qid: (typeof q.qid === 'string' && q.qid) ? q.qid : newQid(),
                type: type,
                text: String(q.text || '').slice(0, LIMITS.questionText),
                points: (typeof q.points === 'number' && isFinite(q.points)) ? q.points : 1,
                tags: Array.isArray(q.tags)
                    ? q.tags.map(function (t) { return String(t).slice(0, 50); }).filter(Boolean).slice(0, 10)
                    : []
            };
            if (type === 'single' || type === 'multi') {
                out.choices = (Array.isArray(q.choices) ? q.choices : [])
                    .slice(0, LIMITS.choicesMax)
                    .map(function (c) { return String(c === null || c === undefined ? '' : c).slice(0, LIMITS.choiceText); });
            } else {
                out.choices = [];
            }
            return out;
        });
    }

    // data (作成/編集入力) を保存形の試験フィールドへ正規化する。
    // tenantId / schoolId / createdBy / status 等は呼び出し側で付ける。
    function normalizeExamData(data) {
        data = data || {};
        var mode = MODES.indexOf(data.mode) !== -1 ? data.mode : 'check';
        var def = modeDefaults(mode);
        var questions = normalizeQuestions(data.questions);
        var publishMode = PUBLISH_MODES.indexOf(data.publishMode) !== -1 ? data.publishMode : def.publishMode;
        var durationMin = (typeof data.durationMin === 'number' && isFinite(data.durationMin))
            ? Math.round(data.durationMin) : def.durationMin;
        var maxAttempts = (typeof data.maxAttempts === 'number' && isFinite(data.maxAttempts))
            ? Math.round(data.maxAttempts) : def.maxAttempts;
        var scopeType = SCOPE_TYPES.indexOf(data.scopeType) !== -1 ? data.scopeType : 'classes';
        var scopeGrade = (scopeType === 'grade'
            && typeof data.scopeGrade === 'number' && data.scopeGrade >= 1 && data.scopeGrade <= 12)
            ? Math.round(data.scopeGrade) : null;
        return {
            // ルールのチャンク区間照合のため classIds はソート済みで保存する。
            classIds: Array.isArray(data.classIds)
                ? data.classIds.filter(function (v, i, a) { return v && a.indexOf(v) === i; })
                    .sort().slice(0, LIMITS.classIds)
                : [],
            scopeType: scopeType,
            scopeGrade: scopeGrade,
            // 表示用ラベルは平文でよい (範囲の種別・学年だけで個人情報を含まない)。
            scopeLabel: String(data.scopeLabel || '').slice(0, 100),
            mode: mode,
            startsAt: toTimestamp(tsMs(data.startsAt)),
            endsAt: toTimestamp(tsMs(data.endsAt)),
            durationMin: durationMin,
            shuffleQuestions: typeof data.shuffleQuestions === 'boolean' ? data.shuffleQuestions : def.shuffleQuestions,
            shuffleChoices: typeof data.shuffleChoices === 'boolean' ? data.shuffleChoices : def.shuffleChoices,
            partialCreditMulti: data.partialCreditMulti === true,
            maxAttempts: maxAttempts,
            publishMode: publishMode,
            publishAt: publishMode === 'scheduled' ? toTimestamp(tsMs(data.publishAt)) : null,
            showAnswers: typeof data.showAnswers === 'boolean' ? data.showAnswers : def.showAnswers,
            questionCount: questions.length,
            totalPoints: round2(questions.reduce(function (s, q) { return s + (q.points || 0); }, 0)),
            title: String(data.title || '').slice(0, LIMITS.title),
            description: String(data.description || '').slice(0, 2000),
            questions: questions
        };
    }

    // 構造上の不備 (下書き保存でも止めるもの) を返す。
    function structuralErrors(norm) {
        var errors = [];
        if (norm.classIds.length > LIMITS.classIds) {
            errors.push('対象クラスが上限（' + LIMITS.classIds + 'クラス）を超えています。配信範囲を狭めてください');
        }
        if (norm.durationMin < 0 || norm.durationMin > 600) errors.push('制限時間は0〜600分で設定してください');
        if (norm.mode !== 'quiz' && norm.durationMin < 1) errors.push('確認テスト・定期考査相当では制限時間（1分以上）が必要です');
        if (norm.maxAttempts < 0 || norm.maxAttempts > 5) errors.push('再受験回数は0〜5回で設定してください');
        if (norm.mode !== 'quiz' && norm.maxAttempts === 0) errors.push('無制限の再受験は小テストモードだけです');
        var starts = tsMs(norm.startsAt);
        var ends = tsMs(norm.endsAt);
        if (starts !== null && ends !== null && ends <= starts) errors.push('実施終了日時は開始日時より後にしてください');
        if (norm.publishMode === 'scheduled' && tsMs(norm.publishAt) === null) {
            errors.push('結果公開日時を指定してください');
        }
        norm.questions.forEach(function (q, i) {
            if (!(q.points >= 1 && q.points <= 100)) errors.push('問題' + (i + 1) + 'の配点は1〜100点で設定してください');
            if ((q.type === 'single' || q.type === 'multi')
                && (q.choices.length < LIMITS.choicesMin || q.choices.length > LIMITS.choicesMax)) {
                errors.push('問題' + (i + 1) + 'の選択肢は2〜8個にしてください');
            }
        });
        return errors;
    }

    // 公開できる状態かの不備を返す (keyAnswers が必要なもの含む)。
    function publishErrors(exam, keyAnswers) {
        var errors = structuralErrors(normalizeExamData(exam));
        if (!String(exam.title || '').trim()) errors.push('タイトルを入力してください');
        if (!Array.isArray(exam.classIds) || !exam.classIds.length) {
            errors.push(exam.scopeType && exam.scopeType !== 'classes'
                ? '配信範囲の対象クラスがありません。範囲の選び直しが必要です'
                : '対象クラスを1つ以上選んでください');
        }
        if (Array.isArray(exam.classIds) && exam.classIds.length > LIMITS.classIds) {
            errors.push('対象クラスが上限（' + LIMITS.classIds + 'クラス）を超えています。配信範囲を狭めてください');
        }
        var questions = Array.isArray(exam.questions) ? exam.questions : [];
        if (!questions.length) errors.push('問題を1つ以上追加してください');
        questions.forEach(function (q, i) {
            var label = '問題' + (i + 1);
            if (!String(q.text || '').trim()) errors.push(label + 'の問題文を入力してください');
            if (q.type === 'single' || q.type === 'multi') {
                (q.choices || []).forEach(function (c, ci) {
                    if (!String(c || '').trim()) errors.push(label + 'の選択肢' + (ci + 1) + 'が空です');
                });
            }
            var ans = keyAnswers ? keyAnswers[q.qid] : undefined;
            if (q.type === 'single') {
                if (typeof ans !== 'number' || ans < 0 || ans >= (q.choices || []).length) {
                    errors.push(label + 'の正解が未設定です');
                }
            } else if (q.type === 'multi') {
                if (!Array.isArray(ans) || !ans.length) errors.push(label + 'の正解が未設定です');
            } else if (q.type === 'short') {
                var list = Array.isArray(ans) ? ans : (ans ? [ans] : []);
                if (!list.some(function (a) { return normalizeShortAnswer(a) !== ''; })) {
                    errors.push(label + 'の許容表記が未設定です');
                }
            } else if (q.type === 'number') {
                var spec = (ans && typeof ans === 'object') ? ans : { value: ans };
                if (parseNumberAnswer(spec.value) === null) errors.push(label + 'の正解（数値）が未設定です');
            }
            // essay の模範解答は任意 (未設定は画面側の警告に留める)
        });
        return errors;
    }

    function normalizeKeyData(keyData, questions) {
        var answers = {};
        var explanations = {};
        var srcAnswers = (keyData && keyData.answers && typeof keyData.answers === 'object') ? keyData.answers : {};
        var srcExpl = (keyData && keyData.explanations && typeof keyData.explanations === 'object') ? keyData.explanations : {};
        (questions || []).forEach(function (q) {
            if (Object.prototype.hasOwnProperty.call(srcAnswers, q.qid)) {
                var v = srcAnswers[q.qid];
                if (v !== undefined) answers[q.qid] = v;
            }
            if (typeof srcExpl[q.qid] === 'string' && srcExpl[q.qid]) {
                explanations[q.qid] = srcExpl[q.qid].slice(0, 2000);
            }
        });
        return { answers: answers, explanations: explanations };
    }

    // ---------------------------------------------------------------
    // 有効判定・サマリ
    // ---------------------------------------------------------------
    // 戻り値: { enabled, reason, message, role, tenantId, schoolId,
    //           contractEnabled, featureEnabled }
    // reason: 'available' | 'role' | 'no-affiliation' | 'contract-off' | 'feature-off'
    function getAvailability(profile) {
        var aff = affiliationOf(profile);
        var base = {
            enabled: false, reason: 'role', message: '',
            role: (profile && profile.role) || null,
            tenantId: aff.tenantId, schoolId: aff.schoolId,
            contractEnabled: false, featureEnabled: false
        };
        if (!profile || ['student', 'teacher', 'school_admin', 'tenant_admin', 'super_admin'].indexOf(profile.role) === -1) {
            base.message = 'このアカウントではCBTを利用できません。';
            return Promise.resolve(base);
        }
        if (profile.role === 'super_admin') {
            base.enabled = true;
            base.reason = 'available';
            base.contractEnabled = true;
            base.featureEnabled = true;
            return Promise.resolve(base);
        }
        // テナント管理者はテナント全体配信専用。所属校が無いことがあるため
        // 学校単位の利用トグルは見ず、テナント契約だけで判定する。
        // (配信先の各学校の利用トグルは生徒側の有効判定で効く)
        if (profile.role === 'tenant_admin') {
            if (!aff.tenantId) {
                base.reason = 'no-affiliation';
                base.message = '所属（組織）が設定されていないためCBTを利用できません。';
                return Promise.resolve(base);
            }
            return db.collection('tenants').doc(aff.tenantId).get().then(function (doc) {
                var tenant = doc.exists ? doc.data() : null;
                base.contractEnabled = !!(tenant && tenant.cbtSettings && tenant.cbtSettings.contractEnabled === true);
                base.featureEnabled = base.contractEnabled;
                if (!base.contractEnabled) {
                    base.reason = 'contract-off';
                    base.message = 'GakuCabinetはこの組織では契約が有効になっていません。';
                } else {
                    base.enabled = true;
                    base.reason = 'available';
                }
                return base;
            });
        }
        if (!aff.tenantId || !aff.schoolId) {
            base.reason = 'no-affiliation';
            base.message = '所属（学校）が設定されていないためCBTを利用できません。学校管理者に確認してください。';
            return Promise.resolve(base);
        }
        return Promise.all([
            db.collection('tenants').doc(aff.tenantId).get(),
            db.collection('schools').doc(aff.schoolId).get()
        ]).then(function (docs) {
            var tenant = docs[0].exists ? docs[0].data() : null;
            var school = docs[1].exists ? docs[1].data() : null;
            base.contractEnabled = !!(tenant && tenant.cbtSettings && tenant.cbtSettings.contractEnabled === true);
            base.featureEnabled = !!(school && school.features && school.features.cbt === true);
            if (!base.contractEnabled) {
                base.reason = 'contract-off';
                base.message = 'GakuCabinetはこの組織では契約が有効になっていません。';
            } else if (!base.featureEnabled) {
                base.reason = 'feature-off';
                base.message = 'GakuCabinetはこの学校では有効になっていません。学校管理者に確認してください。';
            } else {
                base.enabled = true;
                base.reason = 'available';
            }
            return base;
        });
    }

    // count 集計 (文書本体を取得しない)。ファサードが count() を
    // 持たない旧キャッシュ環境では上限付き取得に落とす (件数は上限で頭打ち)。
    function countQuery(query) {
        if (query && typeof query.count === 'function') {
            return query.count().get().then(function (snap) {
                var d = (snap && typeof snap.data === 'function') ? snap.data() : null;
                return (d && typeof d.count === 'number') ? d.count : 0;
            });
        }
        return query.limit(1001).get().then(function (snap) {
            return snap.size !== undefined ? snap.size : snap.docs.length;
        });
    }

    // 複合インデックス構築中 (FAILED_PRECONDITION) かどうか。
    // 新しい count クエリ用インデックスが構築中の間、件数が
    // 静かに消えないよう下のフォールバックへ落とす判定に使う。
    function isIndexBuildingError(e) {
        if (!e) return false;
        var code = String(e.code || '');
        var msg = String(e.message || e);
        return code.indexOf('failed-precondition') !== -1
            || /requires an index|index.*(building|not ready)|FAILED_PRECONDITION/i.test(msg);
    }

    // v3.33 インデックス構築中の生徒件数フォールバック。
    // count 集計クエリ (startsAt/endsAt 付き複合インデックスが
    // 必要) が使えない間、既に構築済みの証明可能クエリ形
    // (listExams と同形: classIds + status in + tenantId +
    // publishedAnswers/Explanations/questions == null) で
    // 最大100件/クラスだけ取得し、開始・終了・提出済みを
    // クライアント側で除いて概数を返す。取得上限に達したら
    // truncated=true で「少なくとも N 件」と表示できる形にする。
    // 受験記録は studentUid 単独条件 (複合インデックス不要)。
    function studentCountFallback(profile, aff, classIds, maxItems, out) {
        var now = Date.now();
        var examPs = classIds.map(function (classId) {
            return db.collection('cbtExams')
                .where('classIds', 'array-contains', classId)
                .where('status', 'in', ['open', 'closed', 'published'])
                .where('tenantId', '==', aff.tenantId)
                .where('publishedAnswers', '==', null)
                .where('publishedExplanations', '==', null)
                .where('questions', '==', null)
                .limit(100).get();
        });
        var attemptsP = db.collection('cbtAttempts')
            .where('studentUid', '==', uidOf(profile))
            .limit(LIMITS.myAttempts).get();
        return Promise.all([Promise.all(examPs), attemptsP]).then(function (res) {
            var doneIds = {};
            var inProgress = 0;
            res[1].forEach(function (d) {
                var a = d.data() || {};
                if (a.status === 'submitted' || a.status === 'expired') {
                    if (a.examId) doneIds[a.examId] = true;
                } else if (a.status === 'in_progress') {
                    inProgress++;
                }
            });
            var byId = {};
            var truncated = res[1].size >= LIMITS.myAttempts;
            res[0].forEach(function (snap) {
                if (snap.size >= 100) truncated = true;
                snap.forEach(function (d) { byId[d.id] = snapToObj(d); });
            });
            var available = Object.keys(byId).map(function (id) { return byId[id]; })
                .filter(function (e) {
                    if (e.status !== 'open' || doneIds[e.id]) return false;
                    var starts = tsMs(e.startsAt);
                    var ends = tsMs(e.endsAt);
                    if (starts !== null && now < starts) return false;
                    if (ends !== null && now > ends) return false;
                    return true;
                });
            available.sort(function (a, b) {
                return (tsMs(b.startsAt) || 0) - (tsMs(a.startsAt) || 0);
            });
            out.openCount = available.length;
            out.inProgressCount = inProgress;
            out.availableCount = available.length;
            out.count = available.length;
            out.items = available.slice(0, maxItems).map(function (e) {
                return { id: e.id, title: e.title || '' };
            });
            out.approximate = true;
            out.indexBuilding = true;
            out.truncated = truncated;
            return out;
        });
    }

    // 先生・管理者側も count 用インデックス構築中は一覧取得
    // (既存の証明可能クエリ形・最大100件) から概数を返す。
    function staffCountFallback(profile, maxItems, out) {
        return listExams(profile).then(function (exams) {
            var closed = exams.filter(function (e) { return e.status === 'closed'; });
            out.gradingPendingCount = closed.length;
            out.draftCount = exams.filter(function (e) { return e.status === 'draft'; }).length;
            out.openCount = exams.filter(function (e) { return e.status === 'open'; }).length;
            out.count = out.gradingPendingCount;
            out.kind = out.gradingPendingCount > 0 ? 'grading' : '';
            out.items = closed.slice(0, maxItems).map(function (e) {
                return { id: e.id, title: e.title || '' };
            });
            out.approximate = true;
            out.indexBuilding = true;
            out.truncated = exams.length >= LIMITS.examsTeacher;
            return out;
        });
    }

    // ダッシュボード件数用: 試験文書を最大100件取得せず、count 集計と
    // 先頭 maxItems 件のタイトルだけを返す。
    // 生徒: count = 今受験できる未受験の試験数 (開始済み・未終了・未提出)。
    //   旧形式 (問題インライン) 試験は対象外 (移行後に数える。従来も
    //   旧形式一覧クエリはルール証明不可で実質対象外だった)。
    //   profile.classId がある場合はそのクラス分だけ数える
    //   (ダッシュボードはクラス単位表示のため。複数クラス対象試験の
    //   二重計上も避ける)。
    // 先生・管理者: count = 締切済みで結果未公開 (採点・公開待ち) の試験数。
    // 戻り値: getTodaySummary と同形 + items: [{id, title}] + kind。
    function getTodayCount(profile, opts) {
        var maxItems = (opts && typeof opts.maxItems === 'number' && opts.maxItems >= 0)
            ? Math.floor(opts.maxItems) : 2;
        return getAvailability(profile).then(function (avail) {
            var out = {
                enabled: avail.enabled, reason: avail.reason, role: avail.role,
                count: 0, availableCount: 0, inProgressCount: 0,
                gradingPendingCount: 0, draftCount: 0, openCount: 0,
                items: [], kind: ''
            };
            if (!avail.enabled || !profile) return out;
            var aff = affiliationOf(profile);
            var now = Date.now();
            if (profile.role === 'student') {
                var classIds = profile.classId ? [profile.classId] : classIdsOf(profile);
                if (!classIds.length || !aff.tenantId) return out;
                var bases = classIds.map(function (classId) {
                    return db.collection('cbtExams')
                        .where('classIds', 'array-contains', classId)
                        .where('status', '==', 'open')
                        .where('tenantId', '==', aff.tenantId)
                        .where('publishedAnswers', '==', null)
                        .where('publishedExplanations', '==', null)
                        .where('questions', '==', null);
                });
                var startedPs = bases.map(function (q) {
                    return countQuery(q.where('startsAt', '<=', toTimestamp(now)));
                });
                var endedPs = bases.map(function (q) {
                    return countQuery(q.where('endsAt', '<', toTimestamp(now)));
                });
                var doneP = db.collection('cbtAttempts')
                    .where('studentUid', '==', uidOf(profile))
                    .where('status', 'in', ['submitted', 'expired'])
                    .limit(LIMITS.myAttempts).get()
                    .then(function (snap) {
                        var ids = {};
                        snap.forEach(function (d) {
                            var a = d.data() || {};
                            if (a.examId) ids[a.examId] = true;
                        });
                        return { ids: ids, truncated: snap.size >= LIMITS.myAttempts };
                    });
                var progressP = countQuery(db.collection('cbtAttempts')
                    .where('studentUid', '==', uidOf(profile))
                    .where('status', '==', 'in_progress'));
                return Promise.all([Promise.all(startedPs), Promise.all(endedPs), doneP, progressP])
                    .then(function (res) {
                        var started = res[0].reduce(function (s, n) { return s + n; }, 0);
                        var ended = res[1].reduce(function (s, n) { return s + n; }, 0);
                        // 終了済みは開始済みに含まれる (endsAt >= startsAt 前提)。
                        var gross = Math.max(0, started - ended);
                        out.openCount = started;
                        out.inProgressCount = res[3];
                        out.truncated = res[2].truncated;
                        var doneIds = Object.keys(res[2].ids);
                        // 提出済み試験のうち今も受験可能枠にある分だけ差し引く。
                        // 試験メタを個別に確認する (一覧クエリでは証明できないため)。
                        return Promise.all(doneIds.map(function (examId) {
                            return db.collection('cbtExams').doc(examId).get()
                                .then(function (doc) {
                                    if (!doc.exists) return 0;
                                    var e = doc.data() || {};
                                    if (e.status !== 'open' || e.tenantId !== aff.tenantId
                                        || e.questions !== null
                                        || !Array.isArray(e.classIds)
                                        || !classIds.some(function (c) {
                                            return e.classIds.indexOf(c) !== -1;
                                        })) return 0;
                                    var starts = tsMs(e.startsAt);
                                    var ends = tsMs(e.endsAt);
                                    if (starts !== null && now < starts) return 0;
                                    if (ends !== null && now > ends) return 0;
                                    return 1;
                                }, function () { return 0; });
                        })).then(function (flags) {
                            var doneInWindow = flags.reduce(function (s, n) { return s + n; }, 0);
                            out.availableCount = Math.max(0, gross - doneInWindow);
                            out.count = out.availableCount;
                            if (!maxItems || !out.count) return out;
                            // 先頭タイトル: 開始済みを少し多めに取り、終了・提出済みを除く。
                            return Promise.all(bases.map(function (q) {
                                return q.where('startsAt', '<=', toTimestamp(now))
                                    .limit(20).get();
                            })).then(function (snaps) {
                                var byId = {};
                                snaps.forEach(function (snap) {
                                    snap.forEach(function (d) { byId[d.id] = snapToObj(d); });
                                });
                                var items = Object.keys(byId).map(function (id) { return byId[id]; })
                                    .filter(function (e) {
                                        var ends = tsMs(e.endsAt);
                                        return !res[2].ids[e.id]
                                            && (ends === null || now <= ends);
                                    });
                                items.sort(function (a, b) {
                                    return (tsMs(b.startsAt) || 0) - (tsMs(a.startsAt) || 0);
                                });
                                out.items = items.slice(0, maxItems).map(function (e) {
                                    return { id: e.id, title: e.title || '' };
                                });
                                return out;
                            });
                        });
                    }).catch(function (e) {
                        // インデックス構築中は概数フォールバックへ。
                        // それ以外の失敗はそのまま伝え、ダッシュ
                        // ボード側で理由と再試行を明示させる。
                        if (isIndexBuildingError(e)) {
                            return studentCountFallback(profile, aff, classIds, maxItems, out);
                        }
                        throw e;
                    });
            }
            // 先生・管理者: listExams と同じ証明可能なクエリ形に status を足す。
            var base = null;
            if (profile.role === 'teacher') {
                if (!aff.tenantId || !aff.schoolId) return out;
                base = db.collection('cbtExams')
                    .where('createdBy', '==', uidOf(profile))
                    .where('schoolId', '==', aff.schoolId)
                    .where('tenantId', '==', aff.tenantId);
            } else if (profile.role === 'tenant_admin' && aff.tenantId) {
                base = db.collection('cbtExams')
                    .where('tenantId', '==', aff.tenantId)
                    .where('scopeType', '==', 'tenant');
            } else if (profile.role === 'school_admin'
                || (profile.role === 'super_admin' && aff.schoolId && aff.tenantId)) {
                if (!aff.schoolId || !aff.tenantId) return out;
                base = db.collection('cbtExams')
                    .where('schoolId', '==', aff.schoolId)
                    .where('tenantId', '==', aff.tenantId);
            } else if (profile.role === 'super_admin') {
                base = db.collection('cbtExams');
            } else {
                return out;
            }
            return Promise.all([
                countQuery(base.where('status', '==', 'closed')),
                countQuery(base.where('status', '==', 'draft')),
                countQuery(base.where('status', '==', 'open'))
            ]).then(function (counts) {
                out.gradingPendingCount = counts[0];
                out.draftCount = counts[1];
                out.openCount = counts[2];
                out.count = out.gradingPendingCount;
                out.kind = out.gradingPendingCount > 0 ? 'grading' : '';
                if (!maxItems || !out.count) return out;
                return base.where('status', '==', 'closed').limit(maxItems).get()
                    .then(function (snap) {
                        out.items = snap.docs.map(function (d) {
                            var e = snapToObj(d);
                            return { id: e.id, title: e.title || '' };
                        });
                        return out;
                    });
            }).catch(function (e) {
                if (isIndexBuildingError(e)) {
                    return staffCountFallback(profile, maxItems, out);
                }
                throw e;
            });
        });
    }

    // 本体ダッシュボード「今日やること」用。件数だけ返す (タイトル等は含めない)。
    // 生徒: count = 今受験できる未受験の試験数
    // 先生・学校管理者: count = 締切済みで結果未公開 (採点・公開待ち) の試験数
    // opts.countOnly=true の場合は getTodayCount (count集計+先頭タイトル) に委ねる。
    function getTodaySummary(profile, opts) {
        if (opts && opts.countOnly) return getTodayCount(profile, opts);
        return getAvailability(profile).then(function (avail) {
            var out = {
                enabled: avail.enabled, reason: avail.reason, role: avail.role,
                count: 0, availableCount: 0, inProgressCount: 0,
                gradingPendingCount: 0, draftCount: 0, openCount: 0
            };
            if (!avail.enabled) return out;
            return listExams(profile).then(function (exams) {
                var now = Date.now();
                exams.forEach(function (e) {
                    if (e.status === 'draft') out.draftCount++;
                    if (e.status === 'open') out.openCount++;
                    if (e.status === 'closed') out.gradingPendingCount++;
                });
                if (profile.role !== 'student') {
                    out.count = out.gradingPendingCount;
                    return out;
                }
                return getMyAttempts(profile, null).then(function (attempts) {
                    var doneExamIds = {};
                    var progressExamIds = {};
                    attempts.forEach(function (a) {
                        if (a.status === 'submitted' || a.status === 'expired') doneExamIds[a.examId] = true;
                        if (a.status === 'in_progress') progressExamIds[a.examId] = true;
                    });
                    exams.forEach(function (e) {
                        if (progressExamIds[e.id]) out.inProgressCount++;
                        if (e.status !== 'open' || doneExamIds[e.id]) return;
                        var starts = tsMs(e.startsAt);
                        var ends = tsMs(e.endsAt);
                        if (starts !== null && now < starts) return;
                        if (ends !== null && now > ends) return;
                        out.availableCount++;
                    });
                    out.count = out.availableCount;
                    return out;
                });
            });
        });
    }

    // ---------------------------------------------------------------
    // 試験一覧・詳細
    // クエリはルールで証明できる形に寄せ、並び替えはクライアントで行う
    // (orderBy を付けないことで複合インデックスを増やさない)。
    // 生徒: classIds array-contains 自クラス + status in [open,closed,published]
    //       → 複合インデックス (classIds ARRAY_CONTAINS, status ASC) が必要。
    // 先生: createdBy == 自分 / 学校管理者: schoolId == 自校 (単一フィールド)。
    // ---------------------------------------------------------------
    function listExams(profile) {
        if (!profile) return Promise.resolve([]);
        var aff = affiliationOf(profile);
        var queryPromise;
        if (profile.role === 'student') {
            var classIds = classIdsOf(profile);
            if (!classIds.length || !aff.tenantId) return Promise.resolve([]);
            var queries = [];
            classIds.forEach(function (classId) {
                var base = db.collection('cbtExams')
                    .where('classIds', 'array-contains', classId)
                    .where('status', 'in', ['open', 'closed', 'published'])
                    .where('tenantId', '==', aff.tenantId)
                    .where('publishedAnswers', '==', null)
                    .where('publishedExplanations', '==', null);
                queries.push(base.where('questions', '==', null)
                    .limit(LIMITS.examsStudentPerClass).get());
                // 旧形式 (問題インライン) 試験は開始時刻後の分だけ
                // 第2クエリで拾う。ルール証明が通らない環境では
                // このクエリだけ失敗するので握って新形式一覧を守る
                // (先生が migrateLegacyExams で移行すれば第1クエリに
                // 出るようになる)。
                queries.push(db.collection('cbtExams')
                    .where('classIds', 'array-contains', classId)
                    .where('status', 'in', ['open', 'closed', 'published'])
                    .where('tenantId', '==', aff.tenantId)
                    .where('publishedAnswers', '==', null)
                    .where('publishedExplanations', '==', null)
                    .where('startsAt', '<=', toTimestamp(Date.now()))
                    .limit(LIMITS.examsStudentPerClass).get()
                    .catch(function () {
                        return { forEach: function () {} };
                    }));
            });
            queryPromise = Promise.all(queries).then(function (snaps) {
                var byId = {};
                snaps.forEach(function (snap) {
                    snap.forEach(function (d) { byId[d.id] = snapToObj(d); });
                });
                return Object.keys(byId).map(function (id) { return byId[id]; });
            });
        } else if (profile.role === 'teacher') {
            if (!aff.tenantId || !aff.schoolId) return Promise.resolve([]);
            queryPromise = db.collection('cbtExams')
                .where('createdBy', '==', uidOf(profile))
                .where('schoolId', '==', aff.schoolId)
                .where('tenantId', '==', aff.tenantId)
                .limit(LIMITS.examsTeacher).get()
                .then(function (snap) { return snap.docs.map(snapToObj); });
        } else if (profile.role === 'tenant_admin' && aff.tenantId) {
            queryPromise = db.collection('cbtExams')
                .where('tenantId', '==', aff.tenantId)
                .where('scopeType', '==', 'tenant')
                .limit(LIMITS.examsTeacher).get()
                .then(function (snap) { return snap.docs.map(snapToObj); });
        } else if (profile.role === 'school_admin'
            || (profile.role === 'super_admin' && aff.schoolId && aff.tenantId)) {
            if (!aff.schoolId || !aff.tenantId) return Promise.resolve([]);
            queryPromise = db.collection('cbtExams')
                .where('schoolId', '==', aff.schoolId)
                .where('tenantId', '==', aff.tenantId)
                .limit(LIMITS.examsTeacher).get()
                .then(function (snap) { return snap.docs.map(snapToObj); });
        } else if (profile.role === 'super_admin') {
            queryPromise = db.collection('cbtExams')
                .limit(LIMITS.examsTeacher).get()
                .then(function (snap) { return snap.docs.map(snapToObj); });
        } else {
            return Promise.resolve([]);
        }
        return queryPromise.then(function (exams) {
            exams.sort(function (a, b) {
                var ka = tsMs(a.startsAt) || tsMs(a.createdAt) || 0;
                var kb = tsMs(b.startsAt) || tsMs(b.createdAt) || 0;
                return kb - ka;
            });
            return exams;
        });
    }

    function fetchContent(examId) {
        return db.collection('cbtExams').doc(examId)
            .collection('content').doc('questions').get()
            .then(function (doc) {
                if (!doc.exists) return null;
                var d = doc.data() || {};
                return Array.isArray(d.questions) ? d.questions : null;
            });
    }

    function fetchPublished(examId) {
        return db.collection('cbtExams').doc(examId)
            .collection('published').doc('answers').get()
            .then(function (doc) {
                if (!doc.exists) return null;
                var d = doc.data() || {};
                return {
                    answers: (d.answers && typeof d.answers === 'object') ? d.answers : null,
                    explanations: (d.explanations && typeof d.explanations === 'object')
                        ? d.explanations : null
                };
            });
    }

    // 試験メタ + 問題文 (content サブ文書)。問題文が読めない場合
    // (開始前の生徒・トグルOFF等) は questions を空にして返す。
    function getExam(examId) {
        return db.collection('cbtExams').doc(examId).get().then(function (doc) {
            if (!doc.exists) return null;
            var exam = snapToObj(doc);
            if (Array.isArray(exam.questions) && exam.questions.length) return exam;
            return fetchContent(examId).then(function (questions) {
                exam.questions = questions || [];
                return exam;
            }, function () {
                exam.questions = [];
                return exam;
            });
        });
    }

    function examIdOf(exam) {
        return typeof exam === 'string' ? exam : (exam && exam.id);
    }

    function fetchKey(examId) {
        return db.collection('cbtExams').doc(examId).collection('key').doc('answerKey').get()
            .then(function (doc) {
                if (!doc.exists) return { answers: {}, explanations: {} };
                var d = doc.data() || {};
                return {
                    answers: (d.answers && typeof d.answers === 'object') ? d.answers : {},
                    explanations: (d.explanations && typeof d.explanations === 'object') ? d.explanations : {}
                };
            });
    }

    // ---------------------------------------------------------------
    // 作成回数カウンタ (v3.32 M7 課金DoS対策、v3.33 ロール別)
    // cbtCounters/{uid} を作成文書と同一トランザクションで増分し、
    // 文書IDを uid.seq.gen 形式にする。ルールが seq/gen の一致と
    // 24時間窓のロール別上限を強制するため、APIを迂回した直接
    // 書込みでも上限を超えられない。正規の大量複製 (先生の試験
    // 複製・バンク一括登録) と管理者の学年/学校/テナント全体
    // 配信の連続作成が止まらないよう、旧一律上限 (試験20・
    // バンク100・チャンク60) から引き上げた。1アカウント当たり
    // の作成量は引き続き有界で、DoS 対策の実効性は維持する。
    // super_admin は対象外 (ランダムIDで作成)。
    // ---------------------------------------------------------------
    var RATE_FIELDS = {
        exam: { count: 'examCount', gen: 'examGen', win: 'examWindowStart', label: '試験',
            caps: { teacher: 40, school_admin: 100, tenant_admin: 100 } },
        bank: { count: 'bankCount', gen: 'bankGen', win: 'bankWindowStart', label: '問題バンク',
            caps: { teacher: 200, school_admin: 500, tenant_admin: 500 } },
        chunk: { count: 'chunkCount', gen: 'chunkGen', win: 'chunkWindowStart', label: '配信範囲チャンク',
            caps: { teacher: 300, school_admin: 300, tenant_admin: 300 } }
    };

    function rateCap(profile, kind) {
        var caps = RATE_FIELDS[kind].caps;
        return caps[profile && profile.role] || caps.teacher;
    }

    var COUNTER_FIELDS = ['examCount', 'examGen', 'examWindowStart',
        'bankCount', 'bankGen', 'bankWindowStart',
        'chunkCount', 'chunkGen', 'chunkWindowStart'];

    function counterShapeOk(data) {
        return !!data && COUNTER_FIELDS.every(function (k) {
            return data[k] !== undefined && data[k] !== null;
        });
    }

    function ensureCounter(profile) {
        if (!profile || profile.role === 'super_admin') return Promise.resolve(null);
        var ref = db.collection('cbtCounters').doc(uidOf(profile));
        return ref.get().then(function (snap) {
            // v3.35: 旧スキーマ文書 (examCount 等を持たない) が残って
            // いると増分がルールで拒否され作成全体が権限エラーに
            // なる。必須フィールド欠落なら初期形へ移行してから進む
            // (ルールも旧形→初期形の移行だけを許可する)。
            if (snap.exists && counterShapeOk(snap.data())) return snap.data();
            var initial = {
                examCount: 0, examGen: 0, examWindowStart: serverTs(),
                bankCount: 0, bankGen: 0, bankWindowStart: serverTs(),
                chunkCount: 0, chunkGen: 0, chunkWindowStart: serverTs(),
                updatedAt: serverTs()
            };
            return ref.set(initial).then(function () { return initial; }, function () {
                return ref.get().then(function (snap2) {
                    if (snap2.exists && counterShapeOk(snap2.data())) {
                        return snap2.data();
                    }
                    throw new Error('作成回数カウンタを初期化できませんでした。再試行してください。');
                });
            });
        });
    }

    function nextRate(counter, kind, profile) {
        var f = RATE_FIELDS[kind];
        var cap = rateCap(profile, kind);
        var winMs = tsMs(counter[f.win]);
        if (winMs === null || winMs <= Date.now() - 86400e3) {
            return { seq: 1, gen: (counter[f.gen] || 0) + 1, expired: true };
        }
        var seq = (counter[f.count] || 0) + 1;
        if (seq > cap) {
            throw new Error(f.label + 'の作成上限（24時間で' + cap
                + '件）に達しています。時間をおいてから再試行してください。');
        }
        return { seq: seq, gen: counter[f.gen] || 0, expired: false };
    }

    // カウンタ増分と文書作成を同一トランザクションで行う。
    // 戻り値: 作成した文書ID。
    function createWithRate(profile, kind, collectionName, doc) {
        if (!profile || profile.role === 'super_admin') {
            var ref0 = db.collection(collectionName).doc();
            return ref0.set(doc).then(function () { return ref0.id; });
        }
        var f = RATE_FIELDS[kind];
        var uid = uidOf(profile);
        var counterRef = db.collection('cbtCounters').doc(uid);
        return ensureCounter(profile).then(function () {
            return db.runTransaction(function (tx) {
                return tx.get(counterRef).then(function (snap) {
                    if (!snap.exists) throw new Error('作成回数カウンタを初期化できませんでした。再試行してください。');
                    var counter = snap.data() || {};
                    var next = nextRate(counter, kind, profile);
                    var id = uid + '.' + next.seq + '.' + next.gen;
                    var ref = db.collection(collectionName).doc(id);
                    // 存在確認の tx.get(ref) は、存在しない文書でも
                    // ルール v3.36 が自 uid 接頭辞の get だけを許可する
                    // (旧ルールでは read が resource.data の null 参照で
                    // permission-denied になり作成全体が失敗していた。
                    // 2026-12-27 本番真因)。
                    return tx.get(ref).then(function (existing) {
                        if (existing.exists) {
                            throw new Error('作成が競合しました。再試行してください。');
                        }
                        var update = { updatedAt: serverTs() };
                        update[f.count] = next.seq;
                        update[f.gen] = next.gen;
                        update[f.win] = next.expired ? serverTs() : counter[f.win];
                        tx.update(counterRef, update);
                        tx.set(ref, doc);
                        return id;
                    });
                });
            });
        });
    }

    // ---------------------------------------------------------------
    // 配信範囲の検証済みチャンク (ルール v3.30)
    // ---------------------------------------------------------------
    // 管理者系の試験作成・対象変更・公開では、対象クラス全件の所属
    // (自校/自テナント) をルールで検証するため、12クラスずつの
    // チャンク文書を先に作る。チャンク作成時にルールが全要素を
    // 検証し、チャンクは不変なので、試験側はソート済み classIds
    // の区間とチャンクの完全一致だけで全要素の所属が証明できる。
    var SCOPE_CHUNK_SIZE = 12;

    function splitScopeChunks(classIds) {
        var out = [];
        var ids = Array.isArray(classIds) ? classIds : [];
        for (var i = 0; i < ids.length; i += SCOPE_CHUNK_SIZE) {
            out.push(ids.slice(i, i + SCOPE_CHUNK_SIZE));
        }
        return out;
    }

    function needsScopeChunks(profile) {
        return !!profile && ['school_admin', 'tenant_admin', 'super_admin']
            .indexOf(profile.role) !== -1;
    }

    // 同じ範囲のチャンクを再利用できるよう決定的IDにする
    // (FNV-1a 32bit x2。衝突時は中身を照合して別IDで作り直す)。
    function scopeChunkId(tenantId, schoolId, classIds) {
        var key = String(tenantId) + '|' + String(schoolId || '') + '|'
            + classIds.slice().sort().join(',');
        function fnv(seed) {
            var h = seed >>> 0;
            for (var i = 0; i < key.length; i++) {
                h ^= key.charCodeAt(i);
                h = Math.imul(h, 0x01000193) >>> 0;
            }
            return ('0000000' + h.toString(16)).slice(-8);
        }
        return 'cbtchunk_' + fnv(0x811c9dc5) + fnv(0x9e3779b1);
    }

    // チャンク文書を用意してIDリストを返す。先生は不要なので null。
    // classIds はソートして12件ずつ切り、ルールの区間照合
    // (classIds[12i:12i+12] とチャンクの完全一致) に合わせる。
    // 10〜12件のチャンクは検証済み6件サブチャンク2件を参照する
    // (直接検証はルールの get/式数上限を超えるため)。既存の
    // 同一チャンクはクエリで再利用し、新規作成だけカウンタ
    // (60件/日、サブチャンク含む) を消費する。他校・他テナント
    // のクラスが混ざっているとルールが作成を拒否するため、
    // 分かりやすいエラーに変換する (fail-closed)。
    function ensureScopeChunks(profile, tenantId, schoolId, scopeType, classIds) {
        if (!needsScopeChunks(profile)) return Promise.resolve(null);
        var chunkSchoolId = scopeType === 'tenant' ? null : schoolId;
        var sorted = (Array.isArray(classIds) ? classIds.slice() : []).sort();
        var chunks = splitScopeChunks(sorted);

        function findChunk(chunk) {
            if (profile.role === 'super_admin') {
                var ref = db.collection('cbtScopeChunks')
                    .doc(scopeChunkId(tenantId, chunkSchoolId, chunk));
                return ref.get().then(function (snap) {
                    if (!snap.exists) return null;
                    var d = snap.data() || {};
                    return (d.tenantId === tenantId
                        && (d.schoolId || null) === chunkSchoolId
                        && JSON.stringify(d.classIds) === JSON.stringify(chunk))
                        ? ref.id : null;
                }, function () { return null; });
            }
            return db.collection('cbtScopeChunks')
                .where('tenantId', '==', tenantId)
                .where('schoolId', '==', chunkSchoolId)
                .where('classIds', '==', chunk)
                .limit(1).get()
                .then(function (snap) {
                    return snap.empty ? null : snap.docs[0].id;
                }, function () { return null; });
        }

        function createChunkDoc(chunk, subChunkIds) {
            var doc = {
                tenantId: tenantId,
                schoolId: chunkSchoolId,
                classIds: chunk,
                createdBy: uidOf(profile),
                createdAt: serverTs()
            };
            if (subChunkIds) doc.subChunkIds = subChunkIds;
            if (profile.role === 'super_admin') {
                var ref = db.collection('cbtScopeChunks')
                    .doc(scopeChunkId(tenantId, chunkSchoolId, chunk));
                return ref.set(doc).then(function () { return ref.id; }, function () {
                    var alt = db.collection('cbtScopeChunks').doc();
                    return alt.set(doc).then(function () { return alt.id; });
                });
            }
            return createWithRate(profile, 'chunk', 'cbtScopeChunks', doc);
        }

        function ensureOneChunk(chunk) {
            return findChunk(chunk).then(function (existingId) {
                if (existingId) return existingId;
                if (chunk.length <= 9) return createChunkDoc(chunk, null);
                return ensureOneChunk(chunk.slice(0, 6)).then(function (sub1) {
                    return ensureOneChunk(chunk.slice(6, 12)).then(function (sub2) {
                        return createChunkDoc(chunk, [sub1, sub2]);
                    });
                });
            });
        }

        var chain = Promise.resolve([]);
        chunks.forEach(function (chunk) {
            chain = chain.then(function (ids) {
                return ensureOneChunk(chunk).then(function (id) {
                    ids.push(id);
                    return ids;
                });
            });
        });
        return chain.catch(function (err) {
            if (err && /作成上限/.test(String(err.message || err))) throw err;
            throw new Error('配信範囲を検証できませんでした。対象クラスが'
                + (scopeType === 'tenant' ? '自テナント' : '自校')
                + 'のクラスだけになっているか確認してください。'
                + '（削除されたクラスが含まれている場合も保存できません）');
        });
    }

    // ---------------------------------------------------------------
    // 試験の作成・編集・状態遷移
    // ---------------------------------------------------------------
    // data: normalizeExamData の入力 + 任意で tenantId / schoolId
    //       (super_admin や複数校所属の先生が対象校を指定する場合)。
    // 作成直後は必ず draft。公開は publishExam で行う。
    function createExam(profile, data, keyData) {
        var norm = normalizeExamData(data);
        var errors = structuralErrors(norm);
        if (errors.length) return Promise.reject(new Error(errors.join('\n')));
        var aff = affiliationOf(profile);
        // 先生・学校管理者は自分の所属校でしか作れない (ルールが
        // cbtMyTenant/cbtMySchool との一致を要求する)。編集画面は
        // 対象クラス文書の schoolId/tenantId を渡すため、クラス
        // 文書側の所属がプロフィールと食い違う形状 (移行・再作成
        // 後の旧ID等) では画面に出るのに権限エラーになっていた。
        // 所属で固定し、クラス文書由来の値は使わない。
        // tenant_admin はテナント全体配信用に学校だけ指定可、
        // super_admin は対象校指定を尊重する。
        var tenantId = profile.role === 'super_admin'
            ? ((data && data.tenantId) || aff.tenantId) : aff.tenantId;
        var schoolId = (profile.role === 'teacher'
            || profile.role === 'school_admin')
            ? aff.schoolId
            : ((data && data.schoolId) || aff.schoolId);
        if (!tenantId || !schoolId) {
            return Promise.reject(new Error('所属（学校）が分からないため作成できません。'));
        }
        if (profile.role === 'tenant_admin' && norm.scopeType !== 'tenant') {
            return Promise.reject(new Error('テナント管理者はテナント全体配信の試験だけ作成できます。'));
        }
        if ((profile.role === 'teacher' || profile.role === 'school_admin')
            && norm.scopeType === 'tenant') {
            return Promise.reject(new Error('テナント全体配信はテナント管理者だけが作成できます。'));
        }
        if (norm.classIds.length > LIMITS.classIds) {
            return Promise.reject(new Error('対象クラスは60クラスまでです。配信範囲を狭めてください。'));
        }
        var ref = null;
        var doc = {
            tenantId: tenantId,
            schoolId: schoolId,
            classIds: norm.classIds,
            scopeType: norm.scopeType,
            scopeGrade: norm.scopeGrade,
            scopeLabel: norm.scopeLabel,
            mode: norm.mode,
            status: 'draft',
            startsAt: norm.startsAt,
            endsAt: norm.endsAt,
            durationMin: norm.durationMin,
            shuffleQuestions: norm.shuffleQuestions,
            shuffleChoices: norm.shuffleChoices,
            partialCreditMulti: norm.partialCreditMulti,
            maxAttempts: norm.maxAttempts,
            publishMode: norm.publishMode,
            publishAt: norm.publishAt,
            showAnswers: norm.showAnswers,
            questionCount: norm.questionCount,
            totalPoints: norm.totalPoints,
            createdBy: uidOf(profile),
            createdAt: serverTs(),
            updatedAt: serverTs(),
            schemaVersion: SCHEMA_VERSION,
            title: norm.title,
            description: norm.description,
            questions: null,
            publishedAnswers: null,
            publishedExplanations: null,
            authorName: (profile && (profile.name || profile.displayName)) || ''
        };
        // 管理者系は検証済みチャンクを先に作り、scopeChunkIds で
        // 対象クラス全件の所属をルールに証明する。
        return ensureScopeChunks(profile, tenantId, schoolId,
            norm.scopeType, norm.classIds).then(function (chunkIds) {
            if (chunkIds) doc.scopeChunkIds = chunkIds;
            // 試験文書はカウンタ増分と同一トランザクションで作る
            // (作成上限20件/日、IDは uid.seq.gen)。正解文書の
            // ルールは親試験の存在を要求するため、content/key は
            // その後に順番に書く。失敗したら試験文書も消して
            // 中途半端な状態を残さない (カウンタは戻さない)。
            return createWithRate(profile, 'exam', 'cbtExams', doc)
                .then(function (id) {
                    ref = db.collection('cbtExams').doc(id);
                });
        }).then(function () {
            return ref.collection('content').doc('questions').set({
                questions: norm.questions, updatedAt: serverTs()
            });
        }).then(function () {
            return ref.collection('key').doc('answerKey')
                .set(normalizeKeyData(keyData, norm.questions));
        }).then(function () {
            var out = Object.assign({}, doc);
            out.questions = norm.questions;
            out.id = ref.id;
            return out;
        }, function (err) {
            if (!ref) throw err;
            return Promise.all([
                ref.collection('content').doc('questions').delete().catch(function () {}),
                ref.collection('key').doc('answerKey').delete().catch(function () {})
            ]).then(function () { return ref.delete(); })
                .then(function () { throw err; }, function () { throw err; });
        });
    }

    // draft 中は全面編集可。公開後 (open 以降) は実施終了日時の延長だけ許可
    // (設計 §9.2)。keyData が null の場合は正解文書に触らない。
    function updateExam(profile, examId, data, keyData) {
        return getExam(examId).then(function (existing) {
            if (!existing) throw new Error('試験が見つかりませんでした。');
            if (existing.status !== 'draft') {
                var newEnds = tsMs(data && data.endsAt);
                var oldEnds = tsMs(existing.endsAt);
                if (newEnds === null || (oldEnds !== null && newEnds <= oldEnds)) {
                    throw new Error('公開後は問題・設定を変更できません。実施終了日時の延長だけできます。変更したい場合は複製して新しい試験を作ってください。');
                }
                return db.collection('cbtExams').doc(examId).update({
                    endsAt: toTimestamp(newEnds),
                    updatedAt: serverTs()
                }).then(function () {
                    existing.endsAt = toTimestamp(newEnds);
                    return existing;
                });
            }
            var norm = normalizeExamData(data);
            var errors = structuralErrors(norm);
            if (errors.length) throw new Error(errors.join('\n'));
            var update = {
                classIds: norm.classIds,
                scopeType: norm.scopeType,
                scopeGrade: norm.scopeGrade,
                scopeLabel: norm.scopeLabel,
                mode: norm.mode,
                startsAt: norm.startsAt,
                endsAt: norm.endsAt,
                durationMin: norm.durationMin,
                shuffleQuestions: norm.shuffleQuestions,
                shuffleChoices: norm.shuffleChoices,
                partialCreditMulti: norm.partialCreditMulti,
                maxAttempts: norm.maxAttempts,
                publishMode: norm.publishMode,
                publishAt: norm.publishAt,
                showAnswers: norm.showAnswers,
                questionCount: norm.questionCount,
                totalPoints: norm.totalPoints,
                updatedAt: serverTs(),
                title: norm.title,
                description: norm.description,
                questions: null,
                publishedAnswers: null,
                publishedExplanations: null
            };
            // 対象クラス (順序含む) が変わる場合だけチャンクを作り
            // 直す。旧形式の未ソート classIds もここでソート済みに
            // 揃い、チャンク区間照合が通るようになる。
            var chunksPromise = JSON.stringify(existing.classIds || [])
                    === JSON.stringify(norm.classIds)
                    && (!needsScopeChunks(profile)
                        || (existing.scopeChunkIds && existing.scopeChunkIds.length))
                ? Promise.resolve(null)
                : ensureScopeChunks(profile, existing.tenantId,
                    existing.schoolId, norm.scopeType, norm.classIds);
            return chunksPromise.then(function (chunkIds) {
                if (chunkIds) update.scopeChunkIds = chunkIds;
                var batch = db.batch();
                batch.update(db.collection('cbtExams').doc(examId), update);
                batch.set(
                    db.collection('cbtExams').doc(examId).collection('content').doc('questions'),
                    { questions: norm.questions, updatedAt: serverTs() });
                if (keyData !== null && keyData !== undefined) {
                    batch.set(
                        db.collection('cbtExams').doc(examId).collection('key').doc('answerKey'),
                        normalizeKeyData(keyData, norm.questions));
                }
                return batch.commit();
            }).then(function () {
                var out = Object.assign({}, existing, update);
                out.questions = norm.questions;
                return out;
            });
        });
    }

    function publishExam(profile, exam) {
        var examId = examIdOf(exam);
        // 旧形式 (問題インライン) の下書きは公開前に移行する。
        return migrateLegacyExam(profile, examId).then(function () {
            return Promise.all([getExam(examId), fetchKey(examId)]);
        }).then(function (res) {
            var fresh = res[0];
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            if (fresh.status !== 'draft') throw new Error('この試験はすでに公開されています。');
            var errors = publishErrors(fresh, res[1].answers);
            if (errors.length) throw new Error('公開できません:\n' + errors.join('\n'));
            // 公開時は対象クラス全件を再検証する (旧ルールで作られた
            // 下書きもここで全検証される)。管理者系はチャンクを用意し、
            // 先生はルール側の担当集合差分で検証される。
            return ensureScopeChunks(profile, fresh.tenantId, fresh.schoolId,
                fresh.scopeType || 'classes', fresh.classIds || [])
                .then(function (chunkIds) {
                    var update = {
                        status: 'open',
                        classIds: (fresh.classIds || []).slice().sort(),
                        updatedAt: serverTs()
                    };
                    if (chunkIds) update.scopeChunkIds = chunkIds;
                    return db.collection('cbtExams').doc(examId).update(update);
                }).then(function () {
                fresh.status = 'open';
                fresh.classIds = (fresh.classIds || []).slice().sort();
                return auditExam(profile, 'cbt_exam_publish', fresh, '試験を公開').then(function () { return fresh; });
            });
        });
    }

    function closeExam(profile, exam) {
        var examId = examIdOf(exam);
        return getExam(examId).then(function (fresh) {
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            if (fresh.status !== 'open') throw new Error('受付中の試験だけ締め切れます。');
            return db.collection('cbtExams').doc(examId).update({
                status: 'closed',
                updatedAt: serverTs()
            }).then(function () {
                fresh.status = 'closed';
                return auditExam(profile, 'cbt_exam_close', fresh, '受付を締切').then(function () {
                    // immediate 方式で採点済みがある場合は、締切と同時に
                    // 正解の写し・結果公開まで自動で進める。
                    if (fresh.publishMode !== 'immediate') return fresh;
                    return db.collection('cbtExams').doc(examId).collection('scores').limit(1).get()
                        .then(function (snap) {
                            if (snap.empty) return fresh;
                            return publishResults(profile, fresh);
                        }, function () { return fresh; });
                });
            });
        });
    }

    // 結果公開: 正解・解説を published/answers へ写し (showAnswers の場合のみ)、
    // status を published にする。受付中は未受験者への漏洩を防ぐため不可。
    // 公開済みへの再実行は再採点後の正解写し直しとして許可する。
    function publishResults(profile, exam) {
        var examId = examIdOf(exam);
        return Promise.all([getExam(examId), fetchKey(examId)]).then(function (res) {
            var fresh = res[0];
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            if (fresh.status === 'open') {
                throw new Error('受付中のため結果を公開できません。先に受付を締め切ってください。');
            }
            if (fresh.status === 'draft') throw new Error('公開前の試験の結果は公開できません。');
            var update = {
                status: 'published',
                questions: null,
                publishedAnswers: null,
                publishedExplanations: null,
                updatedAt: serverTs()
            };
            var writePublished = fresh.showAnswers
                ? db.collection('cbtExams').doc(examId)
                    .collection('published').doc('answers').set({
                        answers: res[1].answers,
                        explanations: res[1].explanations,
                        updatedAt: serverTs()
                    })
                : db.collection('cbtExams').doc(examId)
                    .collection('published').doc('answers').delete()
                    .catch(function () { return undefined; });
            return writePublished.then(function () {
                return db.collection('cbtExams').doc(examId).update(update);
            }).then(function () {
                Object.assign(fresh, update);
                return auditExam(profile, 'cbt_results_publish', fresh, '結果を公開').then(function () { return fresh; });
            });
        });
    }

    // ---------------------------------------------------------------
    // 旧形式 (問題・公開正解インライン) 試験の移行 (v3.32)
    // 旧形式は生徒一覧クエリ (questions == null) に出ないため、
    // 先生・管理者が一括移行できるようにする。移行は問題を
    // content/questions、正解を published/answers へ写してから
    // 試験文書のインラインフィールドを null 化する。公開後の
    // content 書込みはルールが「インライン問題が残る試験だけ」
    // 許可するため、移行後は通常の改変禁止に戻る。
    // ---------------------------------------------------------------
    function isLegacyExamData(d) {
        return !!d && ((Array.isArray(d.questions) && d.questions.length > 0)
            || d.publishedAnswers !== null && d.publishedAnswers !== undefined
            || d.publishedExplanations !== null && d.publishedExplanations !== undefined);
    }

    function migrateLegacyExam(profile, exam) {
        var examId = examIdOf(exam);
        return db.collection('cbtExams').doc(examId).get().then(function (doc) {
            if (!doc.exists) throw new Error('試験が見つかりませんでした。');
            var raw = snapToObj(doc);
            if (!isLegacyExamData(raw)) {
                return { migrated: false, id: examId };
            }
            var inlineQuestions = Array.isArray(raw.questions) && raw.questions.length
                ? raw.questions : null;
            var sortedClassIds = (raw.classIds || []).slice().sort();
            var chain = Promise.resolve(null);
            if (inlineQuestions) {
                chain = chain.then(function () {
                    return db.collection('cbtExams').doc(examId)
                        .collection('content').doc('questions')
                        .set({ questions: inlineQuestions, updatedAt: serverTs() });
                }).then(function () {
                    return ensureScopeChunks(profile, raw.tenantId, raw.schoolId,
                        raw.scopeType || 'classes', sortedClassIds);
                });
            }
            if ((raw.publishedAnswers !== null && raw.publishedAnswers !== undefined)
                && raw.showAnswers
                && (raw.status === 'closed' || raw.status === 'published')) {
                chain = chain.then(function (chunkIds) {
                    return db.collection('cbtExams').doc(examId)
                        .collection('published').doc('answers').set({
                            answers: raw.publishedAnswers,
                            explanations: raw.publishedExplanations || {},
                            updatedAt: serverTs()
                        }).then(function () { return chunkIds; });
                });
            }
            return chain.then(function (chunkIds) {
                var update = {
                    questions: null,
                    publishedAnswers: null,
                    publishedExplanations: null,
                    updatedAt: serverTs()
                };
                if (inlineQuestions) {
                    update.classIds = sortedClassIds;
                    if (chunkIds) update.scopeChunkIds = chunkIds;
                }
                return db.collection('cbtExams').doc(examId).update(update);
            }).then(function () {
                return auditExam(profile, 'cbt_exam_migrate', raw,
                    '旧形式試験を移行').then(function () {
                    return { migrated: true, id: examId };
                });
            });
        });
    }

    // 自分の一覧に出る旧形式試験を一括移行する (先生は自分の試験、
    // 学校管理者は自校、テナント管理者はテナント全体配信分)。
    // 個別の失敗で全体を止めず、結果に失敗一覧を返す。
    function migrateLegacyExams(profile) {
        return listExams(profile).then(function (exams) {
            var targets = exams.filter(isLegacyExamData);
            var result = { total: targets.length, migrated: 0, failed: [] };
            var chain = Promise.resolve();
            targets.forEach(function (exam) {
                chain = chain.then(function () {
                    return migrateLegacyExam(profile, exam.id).then(function (r) {
                        if (r.migrated) result.migrated++;
                    }, function (e) {
                        result.failed.push({
                            id: exam.id,
                            error: String((e && e.message) || e)
                        });
                    });
                });
            });
            return chain.then(function () { return result; });
        });
    }

    function duplicateExam(profile, exam) {
        var examId = examIdOf(exam);
        return Promise.all([getExam(examId), fetchKey(examId)]).then(function (res) {
            var src = res[0];
            if (!src) throw new Error('試験が見つかりませんでした。');
            var data = Object.assign({}, src, {
                title: String(src.title || '') + '（コピー）',
                tenantId: src.tenantId,
                schoolId: src.schoolId
            });
            return createExam(profile, data, res[1]);
        });
    }

    // 削除: 受験記録がある場合は学校管理者・super_admin のみ (設計 §9.2)。
    // attempts / scores は500件を超えても取りこぼさないよう、空になるまで
    // 分割して削除してから key / content / published / 本体を消す
    // (サブ文書・受験記録の削除判定が試験本体を参照するため本体は最後)。
    // 分割上限 (200件 x 50巡 = 各10000件) に達したら本体を残し、
    // { deleted:false, incomplete:true, truncated:true, remaining } を返す
    // (もう一度削除を実行すれば続きから消える)。
    function deleteExam(profile, exam) {
        var examId = examIdOf(exam);
        var PAGE = 200;
        var MAX_ROUNDS = 50;
        return getExam(examId).then(function (fresh) {
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            var attemptsDeleted = 0;
            var scoresDeleted = 0;
            function deleteRefs(refs) {
                if (!refs.length) return Promise.resolve();
                var batch = db.batch();
                refs.forEach(function (r) { batch.delete(r); });
                return batch.commit();
            }
            function round(n) {
                return Promise.all([
                    db.collection('cbtAttempts').where('examId', '==', examId)
                        .limit(PAGE).get(),
                    db.collection('cbtExams').doc(examId).collection('scores')
                        .limit(PAGE).get()
                ]).then(function (snaps) {
                    var attemptRefs = snaps[0].docs.map(function (d) { return d.ref; });
                    var scoreRefs = snaps[1].docs.map(function (d) { return d.ref; });
                    if (n === 0 && attemptRefs.length && profile.role === 'teacher') {
                        throw new Error('受験記録がある試験は先生アカウントでは削除できません。学校管理者に依頼してください。');
                    }
                    if (!attemptRefs.length && !scoreRefs.length) {
                        return { done: true };
                    }
                    if (n >= MAX_ROUNDS) {
                        return Promise.all([
                            countQuery(db.collection('cbtAttempts')
                                .where('examId', '==', examId)),
                            countQuery(db.collection('cbtExams').doc(examId)
                                .collection('scores'))
                        ]).then(function (counts) {
                            return { done: false, remaining: counts[0] + counts[1] };
                        }, function () {
                            return {
                                done: false,
                                remaining: attemptRefs.length + scoreRefs.length
                            };
                        });
                    }
                    return deleteRefs(attemptRefs).then(function () {
                        attemptsDeleted += attemptRefs.length;
                        return deleteRefs(scoreRefs);
                    }).then(function () {
                        scoresDeleted += scoreRefs.length;
                        return round(n + 1);
                    });
                });
            }
            return round(0).then(function (res) {
                if (!res.done) {
                    return auditExam(profile, 'cbt_exam_delete', fresh,
                        '試験削除が未完了 (受験記録' + attemptsDeleted
                        + '件・点数' + scoresDeleted + '件削除、残り約'
                        + res.remaining + '件)').then(function () {
                        return {
                            deleted: false, incomplete: true, truncated: true,
                            remaining: res.remaining,
                            attemptsDeleted: attemptsDeleted,
                            scoresDeleted: scoresDeleted
                        };
                    });
                }
                var examRef = db.collection('cbtExams').doc(examId);
                return deleteRefs([
                    examRef.collection('key').doc('answerKey'),
                    examRef.collection('content').doc('questions'),
                    examRef.collection('published').doc('answers'),
                    examRef
                ]).then(function () {
                    return auditExam(profile, 'cbt_exam_delete', fresh,
                        '試験を削除 (受験記録' + attemptsDeleted + '件)').then(function () {
                        return {
                            deleted: true, incomplete: false, truncated: false,
                            remaining: 0,
                            attemptsDeleted: attemptsDeleted,
                            scoresDeleted: scoresDeleted
                        };
                    });
                });
            });
        });
    }

    // ---------------------------------------------------------------
    // 問題バンク (自校のみ)
    // q: { id?, subject, unit, type, text, choices, answer, explanation }
    // q.incrementUse === true かつ id ありの場合は useCount だけ増やす。
    // ---------------------------------------------------------------
    function listBank(profile) {
        var query = db.collection('cbtQuestionBank');
        var aff = affiliationOf(profile);
        if (aff.schoolId && aff.tenantId) {
            query = query.where('schoolId', '==', aff.schoolId)
                .where('tenantId', '==', aff.tenantId);
        }
        else if (profile && profile.role !== 'super_admin') return Promise.resolve([]);
        return query.limit(LIMITS.bank).get().then(function (snap) {
            var items = snap.docs.map(snapToObj);
            items.sort(function (a, b) { return (tsMs(b.createdAt) || 0) - (tsMs(a.createdAt) || 0); });
            return items;
        });
    }

    function saveBankQuestion(profile, q) {
        q = q || {};
        if (q.id && q.incrementUse === true) {
            var inc = (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue)
                ? firebase.firestore.FieldValue.increment(1) : 1;
            return db.collection('cbtQuestionBank').doc(q.id)
                .update({ useCount: inc, updatedAt: serverTs() })
                .then(function () { return { id: q.id }; });
        }
        var type = QUESTION_TYPES.indexOf(q.type) !== -1 ? q.type : 'single';
        var fields = {
            subject: String(q.subject || '').slice(0, 50),
            unit: String(q.unit || '').slice(0, 100),
            type: type,
            text: String(q.text || '').slice(0, LIMITS.questionText),
            choices: (type === 'single' || type === 'multi')
                ? (Array.isArray(q.choices) ? q.choices : []).slice(0, LIMITS.choicesMax)
                    .map(function (c) { return String(c === null || c === undefined ? '' : c).slice(0, LIMITS.choiceText); })
                : [],
            answer: (q.answer === undefined ? null : q.answer),
            explanation: String(q.explanation || '').slice(0, 2000),
            authorName: (profile && (profile.name || profile.displayName)) || ''
        };
        if (q.id) {
            fields.updatedAt = serverTs();
            return db.collection('cbtQuestionBank').doc(q.id).update(fields).then(function () {
                return Object.assign({ id: q.id }, fields);
            });
        }
        var aff = affiliationOf(profile);
        var tenantId = q.tenantId || aff.tenantId;
        var schoolId = q.schoolId || aff.schoolId;
        if (!tenantId || !schoolId) return Promise.reject(new Error('所属（学校）が分からないため保存できません。'));
        var doc = Object.assign({}, fields, {
            tenantId: tenantId,
            schoolId: schoolId,
            createdBy: uidOf(profile),
            createdAt: serverTs(),
            updatedAt: serverTs(),
            useCount: 0
        });
        // 新規作成はカウンタ増分と同一トランザクション (100件/日)。
        return createWithRate(profile, 'bank', 'cbtQuestionBank', doc)
            .then(function (id) {
                return Object.assign({ id: id }, doc);
            });
    }

    function deleteBankQuestion(id) {
        return db.collection('cbtQuestionBank').doc(id).delete().then(function () {
            return { deleted: true };
        });
    }

    // ---------------------------------------------------------------
    // 受験 (生徒)
    // ---------------------------------------------------------------
    // 自分の受験記録。examId が null の場合は全試験分 (一覧・サマリ用)。
    function getMyAttempts(profile, examId) {
        var query = db.collection('cbtAttempts').where('studentUid', '==', uidOf(profile));
        if (examId) query = query.where('examId', '==', examId);
        return query.limit(LIMITS.myAttempts).get().then(function (snap) {
            var attempts = snap.docs.map(snapToObj);
            attempts.sort(function (a, b) { return (a.attemptNo || 0) - (b.attemptNo || 0); });
            return attempts;
        });
    }

    // 受験開始。受験中の記録があればそれを返す (再読み込み復帰)。
    // 戻り値には serverNowMs (開始直後のサーバー時刻推定) を付ける。
    // 残り時間は deadlineAt - (端末時刻 + serverOffset) で計算すること。
    function startAttempt(profile, exam) {
        var examId = examIdOf(exam);
        return getExam(examId).then(function (fresh) {
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            if (fresh.status !== 'open') throw new Error('この試験は受付中ではありません。');
            var now = Date.now();
            var starts = tsMs(fresh.startsAt);
            var ends = tsMs(fresh.endsAt);
            if (starts !== null && now < starts) throw new Error('この試験はまだ開始時刻になっていません。');
            if (ends !== null && now > ends) throw new Error('この試験の実施期間は終了しています。');
            var myClassIds = classIdsOf(profile);
            var classId = (fresh.classIds || []).filter(function (id) {
                return myClassIds.indexOf(id) !== -1;
            })[0];
            if (!classId) throw new Error('この試験はあなたのクラスが対象ではありません。');
            return getMyAttempts(profile, examId).then(function (mine) {
                var inProgress = mine.filter(function (a) { return a.status === 'in_progress'; })[0];
                if (inProgress) {
                    inProgress.serverNowMs = Date.now();
                    inProgress.exam = fresh;
                    return inProgress;
                }
                var finished = mine.filter(function (a) {
                    return a.status === 'submitted' || a.status === 'expired';
                }).length;
                if (fresh.maxAttempts > 0 && finished >= fresh.maxAttempts) {
                    throw new Error('この試験は受験回数の上限に達しています。');
                }
                var attemptNo = mine.reduce(function (m, a) {
                    return Math.max(m, a.attemptNo || 0);
                }, 0) + 1;
                var questions = Array.isArray(fresh.questions) ? fresh.questions : [];
                if (!questions.length) throw new Error('問題文を読み込めませんでした。開始時刻や利用設定を確認してください。');
                var questionOrder = questions.map(function (q) { return q.qid; });
                if (fresh.shuffleQuestions) questionOrder = shuffle(questionOrder);
                var choiceOrder = {};
                questions.forEach(function (q) {
                    var idx = (q.choices || []).map(function (_, i) { return i; });
                    choiceOrder[q.qid] = fresh.shuffleChoices ? shuffle(idx) : idx;
                });
                var provisionalDeadline = null;
                if (fresh.durationMin > 0) provisionalDeadline = now + fresh.durationMin * 60000;
                if (ends !== null) {
                    provisionalDeadline = provisionalDeadline === null ? ends : Math.min(provisionalDeadline, ends);
                }
                var attemptId = examId + '_' + uidOf(profile) + '_' + attemptNo;
                var doc = {
                    examId: examId,
                    tenantId: fresh.tenantId,
                    // テナント全体配信では生徒の所属校を記録する
                    // (通常配信では試験の学校と一致する)。
                    schoolId: affiliationOf(profile).schoolId || fresh.schoolId,
                    classId: classId,
                    studentUid: uidOf(profile),
                    attemptNo: attemptNo,
                    status: 'in_progress',
                    startedAt: serverTs(),
                    deadlineAt: toTimestamp(provisionalDeadline),
                    submittedAt: null,
                    questionOrder: questionOrder,
                    choiceOrder: choiceOrder,
                    leaveEvents: [],
                    schemaVersion: SCHEMA_VERSION,
                    answers: {},
                    updatedAt: serverTs(),
                    studentName: (profile && (profile.name || profile.displayName)) || ''
                };
                var ref = db.collection('cbtAttempts').doc(attemptId);
                // 決定的ID + トランザクションで二重開始を防ぐ。
                // 存在確認の tx.get(ref) は、存在しない文書でも
                // ルール v3.36 が自分の受験IDの get だけを許可する。
                return db.runTransaction(function (tx) {
                    return tx.get(ref).then(function (existing) {
                        if (existing.exists) {
                            var err = new Error('すでに受験が開始されています。画面を再読み込みしてください。');
                            err.code = 'cbt/attempt-exists';
                            throw err;
                        }
                        tx.set(ref, doc);
                    });
                }).then(function () {
                    // サーバー時刻の startedAt を読み戻し、deadlineAt を
                    // min(endsAt, startedAt + durationMin) に確定させる。
                    return ref.get().then(function (snap) {
                        var saved = snap.exists ? snapToObj(snap) : Object.assign({ id: attemptId }, doc);
                        var startedMs = tsMs(saved.startedAt);
                        var deadline = null;
                        if (fresh.durationMin > 0 && startedMs !== null) {
                            deadline = startedMs + fresh.durationMin * 60000;
                        }
                        if (ends !== null) deadline = deadline === null ? ends : Math.min(deadline, ends);
                        saved.serverNowMs = Date.now();
                        saved.exam = fresh;
                        if (deadline !== null && Math.abs(deadline - (provisionalDeadline || 0)) > 1000) {
                            return ref.update({ deadlineAt: toTimestamp(deadline), updatedAt: serverTs() }).then(function () {
                                saved.deadlineAt = toTimestamp(deadline);
                                return saved;
                            }, function () { return saved; });
                        }
                        return saved;
                    });
                });
            });
        });
    }

    function normalizeLeaveEvents(leaveEvents) {
        if (!Array.isArray(leaveEvents)) return [];
        // 追記のみルールのため先頭50件を保持する (古い記録を落とさない)。
        return leaveEvents.slice(0, LIMITS.leaveEvents).map(function (e) {
            return {
                type: String((e && e.type) || 'leave').slice(0, 20),
                at: (e && typeof e.at === 'number') ? e.at : Date.now()
            };
        });
    }

    // 下書き保存。ルール側で前回保存から10秒未満の autosave を
    // 拒否するため (M7)、API でも12秒間隔に集約する。間隔内の
    // 呼び出しは最新内容で遅延保存し、Promise は保存完了後に
    // 解決する。離脱記録が増えた場合は即時保存する。
    var draftSaveState = {};
    function writeAttemptDraft(attemptId, answers, leaveEvents) {
        return db.collection('cbtAttempts').doc(attemptId).update({
            answers: (answers && typeof answers === 'object') ? answers : {},
            leaveEvents: normalizeLeaveEvents(leaveEvents),
            updatedAt: serverTs()
        }).then(function () { return { saved: true }; });
    }

    function saveAttemptDraft(attemptId, answers, leaveEvents) {
        var state = draftSaveState[attemptId]
            || (draftSaveState[attemptId] = { lastAt: 0, lastLeaveCount: 0, pending: null, timer: null });
        var leaveCount = Array.isArray(leaveEvents) ? leaveEvents.length : 0;
        var now = Date.now();
        if (!state.lastAt || now - state.lastAt >= 12000
            || leaveCount > state.lastLeaveCount) {
            state.lastAt = now;
            state.lastLeaveCount = Math.max(state.lastLeaveCount, leaveCount);
            return writeAttemptDraft(attemptId, answers, leaveEvents);
        }
        return new Promise(function (resolve, reject) {
            if (!state.pending) state.pending = { resolvers: [] };
            state.pending.answers = answers;
            state.pending.leaveEvents = leaveEvents;
            state.pending.resolvers.push({ resolve: resolve, reject: reject });
            if (!state.timer) {
                state.timer = setTimeout(function () {
                    var pending = state.pending;
                    state.pending = null;
                    state.timer = null;
                    state.lastAt = Date.now();
                    state.lastLeaveCount = Math.max(state.lastLeaveCount,
                        Array.isArray(pending.leaveEvents) ? pending.leaveEvents.length : 0);
                    writeAttemptDraft(attemptId, pending.answers, pending.leaveEvents)
                        .then(function (r) {
                            pending.resolvers.forEach(function (x) { x.resolve(r); });
                        }, function (e) {
                            pending.resolvers.forEach(function (x) { x.reject(e); });
                        });
                }, 12000 - (now - state.lastAt));
            }
        });
    }

    // 提出確定 (一方向)。expired=true は時間切れ自動提出。
    function submitAttempt(attemptId, answers, leaveEvents, expired) {
        var state = draftSaveState[attemptId];
        if (state) {
            if (state.timer) clearTimeout(state.timer);
            if (state.pending) {
                state.pending.resolvers.forEach(function (x) {
                    x.resolve({ saved: false, superseded: true });
                });
            }
            delete draftSaveState[attemptId];
        }
        var status = expired ? 'expired' : 'submitted';
        return db.collection('cbtAttempts').doc(attemptId).update({
            answers: (answers && typeof answers === 'object') ? answers : {},
            leaveEvents: normalizeLeaveEvents(leaveEvents),
            status: status,
            submittedAt: serverTs(),
            updatedAt: serverTs()
        }).then(function () { return { id: attemptId, status: status }; });
    }

    // 結果・振り返り用。公開条件を満たさない場合は visible=false で
    // 点数・正解を含めない。
    function getResult(profile, exam) {
        var examId = examIdOf(exam);
        return getExam(examId).then(function (fresh) {
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            var visible = isResultsVisible(fresh);
            return getMyAttempts(profile, examId).then(function (mine) {
                var finished = mine.filter(function (a) {
                    return a.status === 'submitted' || a.status === 'expired';
                });
                var attempt = finished.length ? finished[finished.length - 1] : null;
                var base = {
                    visible: visible,
                    exam: fresh,
                    attempt: attempt,
                    score: null,
                    publishedAnswers: null,
                    publishedExplanations: null
                };
                if (!visible || !attempt) return base;
                var publishedPromise = fresh.showAnswers
                    ? fetchPublished(examId).then(function (pub) {
                        if (pub) {
                            base.publishedAnswers = pub.answers;
                            base.publishedExplanations = pub.explanations;
                        } else if (fresh.publishedAnswers) {
                            base.publishedAnswers = fresh.publishedAnswers;
                            base.publishedExplanations = fresh.publishedExplanations || null;
                        }
                    }, function () { return undefined; })
                    : Promise.resolve();
                return publishedPromise.then(function () {
                    return db.collection('cbtExams').doc(examId).collection('scores')
                        .doc(uidOf(profile)).get();
                }).then(function (doc) {
                        base.score = doc.exists ? snapToObj(doc) : null;
                        return base;
                    }, function () {
                        // ルール側でまだ読めない場合は未公開として扱う
                        base.visible = false;
                        base.publishedAnswers = null;
                        base.publishedExplanations = null;
                        return base;
                    });
            });
        });
    }

    // ---------------------------------------------------------------
    // 採点・分析 (先生)
    // ---------------------------------------------------------------
    function listAttempts(exam) {
        return db.collection('cbtAttempts')
            .where('examId', '==', examIdOf(exam))
            .limit(LIMITS.attemptsPerExam).get()
            .then(function (snap) {
                var attempts = snap.docs.map(snapToObj);
                attempts.sort(function (a, b) {
                    return String(a.studentName || '').localeCompare(String(b.studentName || ''), 'ja')
                        || (a.attemptNo || 0) - (b.attemptNo || 0);
                });
                return attempts;
            });
    }

    function fetchScores(examId) {
        return db.collection('cbtExams').doc(examId).collection('scores')
            .limit(LIMITS.attemptsPerExam).get()
            .then(function (snap) {
                var byUid = {};
                snap.forEach(function (d) { byUid[d.id] = snapToObj(d); });
                return byUid;
            });
    }

    // 採点画面用: 試験 + 正解 + 受験記録 + 既存点数。
    function getGradingData(exam) {
        var examId = examIdOf(exam);
        return Promise.all([getExam(examId), fetchKey(examId), listAttempts(examId), fetchScores(examId)])
            .then(function (res) {
                if (!res[0]) throw new Error('試験が見つかりませんでした。');
                return { exam: res[0], key: res[1], attempts: res[2], scores: res[3] };
            });
    }

    // 点数の検証 (v3.32 M2): 範囲・合計一致・提出済み受験の
    // 存在・件数上限を保存前に全件チェックする。ルール側でも
    // 提出済み受験の実在と上書き間隔を強制するが、暗号化された
    // 点数の中身 (範囲・合計) はルールで読めないため API が担う。
    function validateScores(exam, list, attempts) {
        var errors = [];
        var questions = Array.isArray(exam.questions) ? exam.questions : [];
        var pointsByQid = {};
        var total = 0;
        questions.forEach(function (q) {
            pointsByQid[q.qid] = (typeof q.points === 'number' && isFinite(q.points)) ? q.points : 0;
            total += pointsByQid[q.qid];
        });
        if (!questions.length && typeof exam.totalPoints === 'number') {
            total = exam.totalPoints;
        }
        total = round2(total);
        var submitted = {};
        (attempts || []).forEach(function (a) {
            if (a.status === 'submitted' || a.status === 'expired') {
                submitted[a.studentUid + '_' + a.attemptNo] = true;
            }
        });
        if (list.length > LIMITS.attemptsPerExam) {
            errors.push('点数の件数が上限（' + LIMITS.attemptsPerExam + '件）を超えています');
        }
        if (list.length > Object.keys(submitted).length) {
            errors.push('点数の件数が提出済み受験の件数を超えています');
        }
        var seen = {};
        list.forEach(function (s, i) {
            var label = '点数' + (i + 1) + '件目';
            var uid = s && (s.studentUid || s.studentId);
            if (!uid || typeof uid !== 'string') {
                errors.push(label + ': 生徒が指定されていません');
                return;
            }
            if (seen[uid]) errors.push(label + ': 同じ生徒の点数が重複しています');
            seen[uid] = true;
            var attemptNo = s.attemptNo || 1;
            if (!Number.isInteger(attemptNo) || attemptNo < 1 || attemptNo > 20) {
                errors.push(label + ': 受験回数が不正です');
            } else if (!submitted[uid + '_' + attemptNo]) {
                errors.push(label + ': 提出済みの受験記録がありません');
            }
            var score = s.score;
            var maxScore = (typeof s.maxScore === 'number') ? s.maxScore : total;
            if (typeof score !== 'number' || !isFinite(score)) {
                errors.push(label + ': 点数が数値ではありません');
                return;
            }
            if (!isFinite(maxScore) || Math.abs(round2(maxScore) - total) > 0.01) {
                errors.push(label + ': 満点が試験の合計点と一致しません');
            }
            if (score < 0 || score > maxScore) {
                errors.push(label + ': 点数が0〜満点の範囲外です');
            }
            if (s.status !== undefined
                && ['auto', 'manual_pending', 'final'].indexOf(s.status) === -1) {
                errors.push(label + ': 状態が不正です');
            }
            var perQuestion = (s.perQuestion && typeof s.perQuestion === 'object')
                ? s.perQuestion : null;
            if (!perQuestion) {
                errors.push(label + ': 設問別得点がありません');
                return;
            }
            var sum = 0;
            Object.keys(perQuestion).forEach(function (qid) {
                var v = perQuestion[qid];
                if (questions.length && !(qid in pointsByQid)) {
                    errors.push(label + ': 試験に無い設問の得点があります');
                    return;
                }
                if (typeof v !== 'number' || !isFinite(v) || v < 0
                    || (questions.length && v > pointsByQid[qid])) {
                    errors.push(label + ': 設問別得点が配点の範囲外です');
                    return;
                }
                sum += v;
            });
            if (Math.abs(round2(sum) - round2(score)) > 0.01) {
                errors.push(label + ': 設問別得点の合計が点数と一致しません');
            }
            var comments = (s.comments && typeof s.comments === 'object') ? s.comments : {};
            Object.keys(comments).forEach(function (qid) {
                if (questions.length && !(qid in pointsByQid)) {
                    errors.push(label + ': 試験に無い設問のコメントがあります');
                }
                if (typeof comments[qid] !== 'string' || comments[qid].length > 2000) {
                    errors.push(label + ': コメントが長すぎます');
                }
            });
        });
        if (errors.length) throw new Error(errors.join('\n'));
    }

    // 点数保存。scoresArray: [{ studentUid, attemptNo, score, maxScore,
    //   perQuestion, comments, studentName, status }]
    // options: { regrade: boolean } 再採点・公開後の点数変更は監査ログ必須。
    // immediate 方式は採点保存で点数が読めるようになり、締切済みなら
    // 正解の写し・status=published 化まで自動で行う。
    function saveScores(profile, exam, scoresArray, options) {
        var examId = examIdOf(exam);
        var opts = options || {};
        // 旧形式は先に移行して問題一覧で検証できるようにする。
        return migrateLegacyExam(profile, examId).then(function () {
            return Promise.all([getExam(examId), listAttempts(examId)]);
        }).then(function (res) {
            var fresh = res[0];
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            var list = Array.isArray(scoresArray) ? scoresArray : [];
            validateScores(fresh, list, res[1]);
            // 採点検証サーバー (gas/cbt-scoring) 切替: 未設定時は fallback で
            // 従来どおり、required 時は検証失敗で保存を止める。
            var verifyPromise = (typeof CbtScoringVerify !== 'undefined'
                && CbtScoringVerify.verifyScores)
                ? CbtScoringVerify.verifyScores(fresh, list).then(function (v) {
                    list = CbtScoringVerify.attachTokens(list, v);
                })
                : Promise.resolve();
            return verifyPromise.then(function () {
            var chain = Promise.resolve();
            for (var i = 0; i < list.length; i += 400) {
                (function (chunk) {
                    chain = chain.then(function () {
                        var batch = db.batch();
                        chunk.forEach(function (s) {
                            var studentUid = s.studentUid || s.studentId;
                            batch.set(
                                db.collection('cbtExams').doc(examId).collection('scores').doc(studentUid),
                                {
                                    studentId: studentUid,
                                    attemptNo: s.attemptNo || 1,
                                    gradedAt: serverTs(),
                                    gradedBy: uidOf(profile),
                                    status: ['auto', 'manual_pending', 'final'].indexOf(s.status) !== -1 ? s.status : 'auto',
                                    updatedAt: serverTs(),
                                    score: (typeof s.score === 'number') ? round2(s.score) : 0,
                                    maxScore: (typeof s.maxScore === 'number') ? round2(s.maxScore) : (fresh.totalPoints || 0),
                                    perQuestion: (s.perQuestion && typeof s.perQuestion === 'object') ? s.perQuestion : {},
                                    comments: (s.comments && typeof s.comments === 'object') ? s.comments : {},
                                    studentName: s.studentName || '',
                                    verifyToken: s.verifyToken || null,
                                    verifyExp: (typeof s.verifyExp === 'number') ? s.verifyExp : null
                                });
                        });
                        return batch.commit();
                    });
                })(list.slice(i, i + 400));
            }
            return chain.then(function () {
                var result = { saved: list.length, published: fresh.status === 'published', publishDeferredReason: null };
                var afterAudit = function () {
                    var now = Date.now();
                    var shouldPublish = fresh.status === 'closed' && (
                        fresh.publishMode === 'immediate'
                        || (fresh.publishMode === 'scheduled' && tsMs(fresh.publishAt) !== null && now >= tsMs(fresh.publishAt))
                    );
                    if (fresh.publishMode === 'immediate' && fresh.status === 'open') {
                        result.publishDeferredReason = '受付中のため正解はまだ公開していません（点数は採点済みの生徒から見えます）。締切時に自動で結果公開します。';
                    }
                    if (!shouldPublish) return result;
                    return publishResults(profile, fresh).then(function () {
                        result.published = true;
                        return result;
                    });
                };
                if (opts.regrade || fresh.status === 'published') {
                    return auditExam(profile, 'cbt_regrade', fresh,
                        '再採点 (' + list.length + '件)').then(afterAudit);
                }
                return afterAudit();
            });
            });
        });
    }

    // 受験無効化 (理由必須・監査ログ必須)。理由は受験記録に平文で残さず
    // 監査ログの detail にだけ記録する。
    function voidAttempt(profile, attempt, reason) {
        var text = String(reason || '').trim();
        if (!text) return Promise.reject(new Error('無効化の理由を入力してください。'));
        var attemptId = typeof attempt === 'string' ? attempt : (attempt && attempt.id);
        return db.collection('cbtAttempts').doc(attemptId).get().then(function (doc) {
            if (!doc.exists) throw new Error('受験記録が見つかりませんでした。');
            var data = snapToObj(doc);
            if (data.status === 'voided') throw new Error('この受験はすでに無効化されています。');
            return db.collection('cbtAttempts').doc(attemptId).update({
                    status: 'voided',
                    voidedAt: serverTs(),
                    voidedBy: uidOf(profile),
                    voidReason: text.slice(0, 400),
                    updatedAt: serverTs()
                })
                .then(function () {
                    return audit(profile, 'cbt_attempt_void', 'cbt_attempt', attemptId,
                        data.studentName || '', '受験を無効化: ' + text.slice(0, 400),
                        { schoolId: data.schoolId, tenantId: data.tenantId });
                }).then(function () {
                    data.status = 'voided';
                    return data;
                });
        });
    }

    // 分析画面用: 試験 + 正解 + 受験記録 + 点数 + 名簿。
    function getAnalysisData(exam, profile) {
        var examId = examIdOf(exam);
        return getExam(examId).then(function (fresh) {
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            return Promise.all([
                fetchKey(examId),
                listAttempts(examId),
                fetchScores(examId),
                rosterForClasses(fresh.classIds || [], fresh.schoolId, fresh.tenantId, fresh.scopeType, profile)
            ]).then(function (res) {
                return { exam: fresh, key: res[0], attempts: res[1], scores: res[2], roster: res[3] };
            });
        });
    }

    // ---------------------------------------------------------------
    // クラス・名簿 (APIモジュール内に閉じる)
    // ---------------------------------------------------------------
    function listClasses(profile) {
        if (!profile) return Promise.resolve([]);
        var promise;
        if (profile.role === 'student' || profile.role === 'teacher') {
            var ids = classIdsOf(profile);
            if (!ids.length) return Promise.resolve([]);
            var chunks = [];
            for (var i = 0; i < ids.length; i += 10) chunks.push(ids.slice(i, i + 10));
            promise = Promise.all(chunks.map(function (chunk) {
                return db.collection('classes')
                    .where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get();
            })).then(function (snaps) {
                var out = [];
                snaps.forEach(function (snap) { snap.forEach(function (d) { out.push(snapToObj(d)); }); });
                return out;
            });
        } else if (profile.role === 'school_admin' || (profile.role === 'super_admin' && profile.schoolId)) {
            promise = db.collection('classes').where('schoolId', '==', profile.schoolId)
                .limit(LIMITS.classes).get()
                .then(function (snap) { return snap.docs.map(snapToObj); });
        } else if (profile.role === 'super_admin') {
            promise = db.collection('classes').limit(LIMITS.classes).get()
                .then(function (snap) { return snap.docs.map(snapToObj); });
        } else if (profile.role === 'tenant_admin' && profile.tenantId) {
            promise = db.collection('classes').where('tenantId', '==', profile.tenantId)
                .limit(LIMITS.classes).get()
                .then(function (snap) { return snap.docs.map(snapToObj); });
        } else {
            return Promise.resolve([]);
        }
        return promise.then(function (classes) {
            classes.sort(function (a, b) {
                return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
            });
            return classes;
        });
    }

    // 配信範囲の展開候補クラス。先生は担当クラスしか listClasses に
    // 出ないため、学年の全体像 (担当分が一部かどうか) を知るには
    // 自校の全クラスが要る (classes の read は自校分が許可されている)。
    // 学校管理者・テナント管理者・super_admin は listClasses と同じ範囲。
    function listScopeClasses(profile) {
        if (!profile) return Promise.resolve([]);
        var aff = affiliationOf(profile);
        if (profile.role === 'teacher' && aff.schoolId) {
            return db.collection('classes').where('schoolId', '==', aff.schoolId)
                .limit(LIMITS.classes).get()
                .then(function (snap) {
                    var classes = snap.docs.map(snapToObj);
                    classes.sort(function (a, b) {
                        return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
                    });
                    return classes;
                }, function () { return listClasses(profile); });
        }
        return listClasses(profile);
    }

    function rosterForClassesAdmin(ids, schoolId, tenantId, scopeType) {
        var tenantWide = scopeType === 'tenant';
        var byId = {};
        function addDoc(doc) {
            if (byId[doc.id]) return;
            var d = doc.data();
            var rosterClassId = null;
            if (ids.indexOf(d.classId) !== -1) rosterClassId = d.classId;
            else if (Array.isArray(d.classIds)) {
                rosterClassId = d.classIds.filter(function (id) {
                    return ids.indexOf(id) !== -1;
                })[0] || null;
            }
            if (!rosterClassId && Array.isArray(d.affiliations)) {
                var aff = d.affiliations.filter(function (a) {
                    return a && ids.indexOf(a.classId) !== -1;
                })[0];
                rosterClassId = aff ? aff.classId : null;
            }
            if (!rosterClassId) return;
            var student = snapToObj(doc);
            student.rosterClassId = rosterClassId;
            byId[doc.id] = student;
        }
        var chunks = [];
        for (var i = 0; i < ids.length; i += 10) chunks.push(ids.slice(i, i + 10));
        return Promise.all(chunks.map(function (chunk) {
            var limit = chunk.length * LIMITS.rosterPerClass;
            var mainQuery = db.collection('users').where('classId', 'in', chunk);
            if (!tenantWide) mainQuery = mainQuery.where('schoolId', '==', schoolId);
            var main = mainQuery.where('tenantId', '==', tenantId)
                .where('role', '==', 'student').limit(limit).get()
                .then(function (snap) { snap.forEach(addDoc); });
            return main.then(function () {
                var subQuery = db.collection('users')
                    .where('classIds', 'array-contains-any', chunk);
                if (!tenantWide) subQuery = subQuery.where('schoolId', '==', schoolId);
                return subQuery.where('tenantId', '==', tenantId)
                    .where('role', '==', 'student').limit(limit).get()
                    .then(function (snap) { snap.forEach(addDoc); },
                        function () { /* 主クエリ分で続行 */ });
            });
        })).then(function () {
            var out = Object.keys(byId).map(function (id) { return byId[id]; });
            out.sort(function (a, b) {
                var na = parseInt(a.attendanceNumber, 10);
                var nb = parseInt(b.attendanceNumber, 10);
                if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb;
                return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
            });
            return out;
        });
    }

    // クラス名簿。quiz.js の qzLoadRoster と同じ取得方法:
    // classId 主クエリ + classIds array-contains の併合 (証明失敗時は主のみ)。
    // 戻り値の各生徒には rosterClassId (対象クラス) を付ける。
    // scopeType='tenant' のときは学校をまたぐため schoolId 条件を外し、
    // tenantId 条件だけで絞る (テナント管理者の users read 証明に合わせる)。
    function rosterForClasses(classIds, schoolId, tenantId, scopeType, profile) {
        var ids = (Array.isArray(classIds) ? classIds : []).slice(0, LIMITS.classIds);
        if (!ids.length) return Promise.resolve([]);
        // 管理者は users read の証明が学校/テナント条件で通るため、
        // 10クラスずつ in / array-contains-any でまとめて取得する
        // (60クラスで最大12クエリ・7200件。従来は120クエリ・
        // 24000件)。先生は担当クラス証明のため従来のクラス別取得。
        if (profile && ['school_admin', 'tenant_admin', 'super_admin']
                .indexOf(profile.role) !== -1) {
            return rosterForClassesAdmin(ids, schoolId, tenantId, scopeType);
        }
        return Promise.all(ids.map(function (classId) {
            var byId = {};
            var addDoc = function (doc) {
                var d = doc.data();
                var belongs = d.classId === classId
                    || (Array.isArray(d.affiliations) && d.affiliations.some(function (a) { return a && a.classId === classId; }))
                    || (Array.isArray(d.classIds) && d.classIds.indexOf(classId) !== -1);
                if (belongs && !byId[doc.id]) {
                    var student = snapToObj(doc);
                    student.rosterClassId = classId;
                    byId[doc.id] = student;
                }
            };
            var tenantWide = scopeType === 'tenant';
            var mainQuery = db.collection('users').where('classId', '==', classId);
            if (!tenantWide) mainQuery = mainQuery.where('schoolId', '==', schoolId);
            var main = mainQuery
                .where('tenantId', '==', tenantId)
                .where('role', '==', 'student')
                .limit(LIMITS.rosterPerClass).get()
                .then(function (snap) { snap.forEach(addDoc); });
            return main.then(function () {
                var subQuery = db.collection('users').where('classIds', 'array-contains', classId);
                if (!tenantWide) subQuery = subQuery.where('schoolId', '==', schoolId);
                return subQuery
                    .where('tenantId', '==', tenantId)
                    .where('role', '==', 'student')
                    .limit(LIMITS.rosterPerClass).get()
                    .then(function (snap) { snap.forEach(addDoc); }, function () { /* 主クエリ分で続行 */ });
            }).then(function () {
                return Object.keys(byId).map(function (id) { return byId[id]; });
            });
        })).then(function (perClass) {
            var seen = {};
            var out = [];
            perClass.forEach(function (students) {
                students.forEach(function (s) {
                    if (!seen[s.id]) { seen[s.id] = true; out.push(s); }
                });
            });
            out.sort(function (a, b) {
                var na = parseInt(a.attendanceNumber, 10);
                var nb = parseInt(b.attendanceNumber, 10);
                if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb;
                return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
            });
            return out;
        });
    }

    // 名簿取得 (クラスIDだけから学校・テナントを引いて取得する)。
    // exam を渡すとその schoolId / tenantId / scopeType を使う
    // (テナント全体配信では先頭クラスの学校で絞らないため)。
    function listRoster(classIds, exam, profile) {
        var ids = (Array.isArray(classIds) ? classIds : []).slice(0, LIMITS.classIds);
        if (!ids.length) return Promise.resolve([]);
        if (exam && exam.tenantId) {
            return rosterForClasses(ids, exam.schoolId, exam.tenantId, exam.scopeType, profile);
        }
        return Promise.all(ids.map(function (id) {
            return db.collection('classes').doc(id).get();
        })).then(function (docs) {
            var first = null;
            docs.forEach(function (d) { if (!first && d.exists) first = d.data(); });
            if (!first) return [];
            return rosterForClasses(ids, first.schoolId, first.tenantId, null, profile);
        });
    }

    var CbtApi = {
        SCHEMA_VERSION: SCHEMA_VERSION,
        LIMITS: LIMITS,
        MODES: MODES,
        QUESTION_TYPES: QUESTION_TYPES,
        PUBLISH_MODES: PUBLISH_MODES,
        SCOPE_TYPES: SCOPE_TYPES,
        gradeOfClassName: gradeOfClassName,
        expandScope: expandScope,
        scopeLabelOf: scopeLabelOf,
        tsMs: tsMs,
        isResultsVisible: isResultsVisible,
        publishErrors: publishErrors,
        getAvailability: getAvailability,
        getTodaySummary: getTodaySummary,
        getTodayCount: getTodayCount,
        listExams: listExams,
        getExam: getExam,
        createExam: createExam,
        updateExam: updateExam,
        publishExam: publishExam,
        closeExam: closeExam,
        publishResults: publishResults,
        duplicateExam: duplicateExam,
        deleteExam: deleteExam,
        isLegacyExam: isLegacyExamData,
        migrateLegacyExam: migrateLegacyExam,
        migrateLegacyExams: migrateLegacyExams,
        listBank: listBank,
        saveBankQuestion: saveBankQuestion,
        deleteBankQuestion: deleteBankQuestion,
        startAttempt: startAttempt,
        saveAttemptDraft: saveAttemptDraft,
        submitAttempt: submitAttempt,
        getMyAttempts: getMyAttempts,
        getResult: getResult,
        listAttempts: listAttempts,
        getGradingData: getGradingData,
        saveScores: saveScores,
        voidAttempt: voidAttempt,
        getAnalysisData: getAnalysisData,
        listClasses: listClasses,
        listScopeClasses: listScopeClasses,
        listRoster: listRoster,
        ensureScopeChunks: ensureScopeChunks,
        splitScopeChunks: splitScopeChunks,
        gradeAttempt: gradeAttempt,
        normalizeShortAnswer: normalizeShortAnswer
    };

    if (typeof window !== 'undefined') window.CbtApi = CbtApi;
    if (typeof module !== 'undefined' && module.exports) module.exports = CbtApi;
})();
