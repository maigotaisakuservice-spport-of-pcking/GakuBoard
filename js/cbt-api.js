(function () {
    'use strict';

    var SCHEMA_VERSION = 1;
    var LIMITS = {
        examsTeacher: 100,
        examsStudentPerClass: 50,
        bank: 200,
        attemptsPerExam: 500,
        attemptsMax: 10000,
        attemptNoMax: 20,
        myAttempts: 100,

        rosterPerClass: 60,

        createExamsPerDay: 40,
        createBankPerDay: 200,
        createChunksPerDay: 300,
        questions: 100,
        choicesMin: 2,
        choicesMax: 8,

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

    var SCOPE_TYPES = ['classes', 'grade', 'school', 'tenant'];

    function setTruncated(obj, value) {
        Object.defineProperty(obj, 'truncated', {
            value: !!value, enumerable: false, writable: true, configurable: true
        });
        return obj;
    }

    function tsMs(v) {
        if (v === null || v === undefined) return null;
        var ms = null;
        try {
            if (typeof v === 'number') ms = v;
            else if (v instanceof Date) ms = v.getTime();
            else if (typeof v.toMillis === 'function') ms = v.toMillis();
            else if (typeof v.toDate === 'function') ms = v.toDate().getTime();
            else if (typeof v.seconds === 'number') ms = v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1e6);
            else if (typeof v === 'string') ms = Date.parse(v);
        } catch (e) { return null; }
        if (typeof ms !== 'number' || !isFinite(ms) || Math.abs(ms) > 8640000000000000) return null;
        return ms;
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

    function expandScope(classes, scopeType, grade, opts) {
        opts = opts || {};
        var list = (Array.isArray(classes) ? classes : []).filter(function (c) {
            return c && c.id && !isClubClass(c);
        });
        var inScope;
        var label;
        if (scopeType === 'grade' && !Number.isInteger(grade)) {
            return { classIds: [], label: '', totalInScope: 0, partial: false };
        }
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

    function randomIntBelow(n) {
        var buf = new Uint32Array(1);
        var limit = Math.floor(4294967296 / n) * n;
        do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
        return buf[0] % n;
    }

    function shuffle(arr) {
        var a = arr.slice();
        for (var i = a.length - 1; i > 0; i--) {
            var j = randomIntBelow(i + 1);
            var t = a[i]; a[i] = a[j]; a[j] = t;
        }
        return a;
    }

    function newQid() {
        var buf = new Uint8Array(8);
        crypto.getRandomValues(buf);
        return 'q' + Date.now().toString(36) +
            Array.from(buf, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    }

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
                var corr = Array.isArray(correct) ? correct.filter(function (v, i, a) { return typeof v === 'number' && a.indexOf(v) === i; }) : [];
                var sel = Array.isArray(mine) ? mine.filter(function (v, i, a) { return typeof v === 'number' && a.indexOf(v) === i; }) : [];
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
                isCorrect = value !== null && expected !== null && Math.abs(value - expected) <= tolerance + 1e-9;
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

    var AUDIT_WINDOW_MS = 6 * 3600e3;
    var AUDIT_CAPS = { teacher: 600, school_admin: 3000, tenant_admin: 6000, super_admin: 6000 };
    var auditCounterEnsuredUid = null;
    var auditQueue = Promise.resolve();

    function ensureAuditCounter(uid) {
        if (auditCounterEnsuredUid === uid) return Promise.resolve();
        var ref = db.collection('auditCounters').doc(uid);
        return ref.get().then(function (snap) {

            var d = snap.exists ? (snap.data() || {}) : null;
            if (d && d.count !== undefined && d.gen !== undefined
                && d.windowStart !== undefined) {
                auditCounterEnsuredUid = uid; return undefined;
            }
            return ref.set({
                count: 0, gen: 0, windowStart: serverTs(), updatedAt: serverTs()
            }).then(function () { auditCounterEnsuredUid = uid; }, function () {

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

                    var expired = winMs === null
                        || winMs <= Date.now() - AUDIT_WINDOW_MS - 30000;
                    var seq = expired ? 1 : (counter.count || 0) + 1;
                    var gen = expired ? (counter.gen || 0) + 1 : (counter.gen || 0);
                    if (seq > cap) {
                        throw new Error('監査ログの記録上限（6時間で' + cap
                            + '件）に達しています。時間をおいてから再試行してください。');
                    }
                    var ref = db.collection('auditLogs').doc(uid + '.' + seq + '.' + gen);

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

    function normalizeExamData(data) {
        data = data || {};
        var mode = MODES.indexOf(data.mode) !== -1 ? data.mode : 'check';
        var def = modeDefaults(mode);
        var questions = normalizeQuestions(data.questions);
        var overLimit = [];
        if (Array.isArray(data.questions) && data.questions.length > LIMITS.questions) overLimit.push('問題数が上限（' + LIMITS.questions + '問）を超えています。問題を減らしてください');
        if (Array.isArray(data.classIds) && data.classIds.filter(function (v, i, a) { return v && a.indexOf(v) === i; }).length > LIMITS.classIds) overLimit.push('対象クラスが上限（' + LIMITS.classIds + 'クラス）を超えています。配信範囲を狭めてください');
        (Array.isArray(data.questions) ? data.questions : []).forEach(function (q, i) { if (q && Array.isArray(q.choices) && q.choices.length > LIMITS.choicesMax) overLimit.push('問題' + (i + 1) + 'の選択肢が上限（' + LIMITS.choicesMax + '個）を超えています'); });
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

            classIds: Array.isArray(data.classIds)
                ? data.classIds.filter(function (v, i, a) { return v && a.indexOf(v) === i; })
                    .sort().slice(0, LIMITS.classIds)
                : [],
            scopeType: scopeType,
            scopeGrade: scopeGrade,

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
            pointsByQid: questions.reduce(function (m, q) {
                if (q && typeof q.qid === 'string') m[q.qid] = q.points || 0;
                return m;
            }, {}),
            title: String(data.title || '').slice(0, LIMITS.title),
            description: String(data.description || '').slice(0, 2000),
            questions: questions,
            overLimit: overLimit
        };
    }

    function structuralErrors(norm) {
        var errors = (norm.overLimit || []).slice();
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
        if (exam.scopeType === 'grade' && !Number.isInteger(exam.scopeGrade)) {
            errors.push('配信する学年を選んでください');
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
                if (!Number.isInteger(ans) || ans < 0 || ans >= (q.choices || []).length) {
                    errors.push(label + 'の正解が未設定です');
                }
            } else if (q.type === 'multi') {
                if (!Array.isArray(ans) || !ans.length) errors.push(label + 'の正解が未設定です');
                else if (ans.some(function (v, i) { return !Number.isInteger(v) || v < 0 || v >= (q.choices || []).length || ans.indexOf(v) !== i; })) {
                    errors.push(label + 'の正解が不正です。選び直してください');
                }
            } else if (q.type === 'short') {
                var list = Array.isArray(ans) ? ans : (ans ? [ans] : []);
                if (!list.some(function (a) { return normalizeShortAnswer(a) !== ''; })) {
                    errors.push(label + 'の許容表記が未設定です');
                }
            } else if (q.type === 'number') {
                var spec = (ans && typeof ans === 'object') ? ans : { value: ans };
                if (parseNumberAnswer(spec.value) === null) errors.push(label + 'の正解（数値）が未設定です');
                if (spec.tolerance !== undefined && spec.tolerance !== null && spec.tolerance !== ''
                    && (parseNumberAnswer(spec.tolerance) === null || parseNumberAnswer(spec.tolerance) < 0)) {
                    errors.push(label + 'の許容誤差が不正です');
                }
            }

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

    function isIndexBuildingError(e) {
        if (!e) return false;
        var code = String(e.code || '');
        var msg = String(e.message || e);
        return code.indexOf('failed-precondition') !== -1
            || /requires an index|index.*(building|not ready)|FAILED_PRECONDITION/i.test(msg);
    }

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

                        var gross = Math.max(0, started - ended);
                        out.openCount = started;
                        out.inProgressCount = res[3];
                        out.truncated = res[2].truncated;
                        var doneIds = Object.keys(res[2].ids);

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

                        if (isIndexBuildingError(e)) {
                            return studentCountFallback(profile, aff, classIds, maxItems, out);
                        }
                        throw e;
                    });
            }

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
                    .where('startsAt', '<=', toTimestamp(Date.now()))
                    .limit(LIMITS.examsStudentPerClass).get());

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

    function createExam(profile, data, keyData) {
        var norm = normalizeExamData(data);
        var errors = structuralErrors(norm);
        if (errors.length) return Promise.reject(new Error(errors.join('\n')));
        var aff = affiliationOf(profile);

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
            pointsByQid: norm.pointsByQid,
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

        return ensureScopeChunks(profile, tenantId, schoolId,
            norm.scopeType, norm.classIds).then(function (chunkIds) {
            if (chunkIds) doc.scopeChunkIds = chunkIds;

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
                pointsByQid: norm.pointsByQid,
                updatedAt: serverTs(),
                title: norm.title,
                description: norm.description,
                questions: null,
                publishedAnswers: null,
                publishedExplanations: null
            };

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

        return migrateLegacyExam(profile, examId).then(function () {
            return Promise.all([getExam(examId), fetchKey(examId)]);
        }).then(function (res) {
            var fresh = res[0];
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            if (fresh.status !== 'draft') throw new Error('この試験はすでに公開されています。');
            var errors = publishErrors(fresh, res[1].answers);
            if (errors.length) throw new Error('公開できません:\n' + errors.join('\n'));

            return ensureScopeChunks(profile, fresh.tenantId, fresh.schoolId,
                fresh.scopeType || 'classes', fresh.classIds || [])
                .then(function (chunkIds) {
                    var update = {
                        status: 'open',
                        classIds: (fresh.classIds || []).slice().sort(),
                        updatedAt: serverTs()
                    };
                    var normPub = normalizeExamData(fresh);
                    if (Object.keys(normPub.pointsByQid).length === normPub.questionCount
                        && normPub.questionCount > 0) {
                        update.pointsByQid = normPub.pointsByQid;
                        update.questionCount = normPub.questionCount;
                        update.totalPoints = normPub.totalPoints;
                    }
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

    function publishResults(profile, exam) {
        var examId = examIdOf(exam);
        return Promise.all([getExam(examId), fetchKey(examId)]).then(function (res) {
            var fresh = res[0];
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            if (fresh.status === 'open') {
                throw new Error('受付中のため結果を公開できません。先に受付を締め切ってください。');
            }
            if (fresh.status === 'draft') throw new Error('公開前の試験の結果は公開できません。');
            return Promise.all([
                countQuery(db.collection('cbtAttempts').where('examId', '==', examId)),
                countQuery(db.collection('cbtExams').doc(examId).collection('scores'))
            ]).then(function (counts) {
                if (counts[0] > LIMITS.attemptsMax || counts[1] > LIMITS.attemptsMax) {
                    throw new Error('受験記録または点数が上限（' + LIMITS.attemptsMax
                        + '件）を超えているため、一部が欠けたまま結果を公開できません。管理者に連絡してください。');
                }
                return publishResultsInner(profile, fresh, res[1]);
            });
        });
    }

    function publishResultsInner(profile, fresh, key) {
        var examId = fresh.id;
        return Promise.resolve().then(function () {
            var res = [fresh, key];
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

    function isLegacyExamData(d) {
        return !!d && ((Array.isArray(d.questions) && d.questions.length > 0)
            || d.publishedAnswers !== null && d.publishedAnswers !== undefined
            || d.publishedExplanations !== null && d.publishedExplanations !== undefined);
    }

    // 旧形式移行のガード: 書込前に権限・問題データ・配点内訳を検証し、
    // content/published/試験本体は1つのbatchで原子的に切り替える。
    // 途中失敗で「本体だけ新形式・問題は旧形式」のような中途半端な状態を
    // 作らない。配点内訳 pointsByQid は問題データから導出して補完する
    // （非draftではRulesが移行時・欠落時のみ pointsByQid 変更を許可し、
    // questionCount/totalPoints は変更しないため、不整合なら書込前に止める）。
    function legacyPointsOf(questions) {
        var errors = [];
        var pointsByQid = {};
        var total = 0;
        if (!Array.isArray(questions) || !questions.length) {
            return { pointsByQid: null, totalPoints: null, errors: ['問題がありません'] };
        }
        if (questions.length > LIMITS.questions) {
            errors.push('問題数が上限（' + LIMITS.questions + '問）を超えています');
        }
        questions.forEach(function (q, i) {
            var qid = q && q.qid;
            if (typeof qid !== 'string' || !qid) {
                errors.push('問題' + (i + 1) + 'のIDがありません');
                return;
            }
            if (Object.prototype.hasOwnProperty.call(pointsByQid, qid)) {
                errors.push('問題IDが重複しています（' + qid + '）');
                return;
            }
            if (typeof q.points !== 'number' || !isFinite(q.points)
                || q.points < 1 || q.points > 100) {
                errors.push('問題' + (i + 1) + 'の配点が1〜100点の範囲外です');
                return;
            }
            pointsByQid[qid] = q.points;
            total += q.points;
        });
        if (errors.length) return { pointsByQid: null, totalPoints: null, errors: errors };
        return { pointsByQid: pointsByQid, totalPoints: round2(total), errors: [] };
    }

    function legacyPointsEqual(a, b) {
        if (!a || typeof a !== 'object' || Array.isArray(a) || !b) return false;
        var ka = Object.keys(a).sort();
        var kb = Object.keys(b).sort();
        if (JSON.stringify(ka) !== JSON.stringify(kb)) return false;
        return ka.every(function (k) {
            return typeof a[k] === 'number' && isFinite(a[k])
                && Math.abs(round2(a[k]) - round2(b[k])) <= 0.005;
        });
    }

    function assertMigrateStaff(profile) {
        if (!isStaff(profile) || !uidOf(profile)) {
            throw new Error('旧形式試験の移行は先生・管理者アカウントだけが実行できます。');
        }
    }

    function migrateLegacyExam(profile, exam) {
        var examId = examIdOf(exam);
        try {
            assertMigrateStaff(profile);
            if (typeof examId !== 'string' || !examId) {
                throw new Error('試験が指定されていません。');
            }
        } catch (e) {
            return Promise.reject(e);
        }
        var examRef = db.collection('cbtExams').doc(examId);
        return examRef.get().then(function (doc) {
            if (!doc.exists) throw new Error('試験が見つかりませんでした。');
            var raw = snapToObj(doc);
            if (raw.questions !== null && raw.questions !== undefined
                && !Array.isArray(raw.questions)) {
                throw new Error('問題データを読み取れないため移行できません。'
                    + '再ログインしてからもう一度実行してください。');
            }
            if (!isLegacyExamData(raw)) {
                return { migrated: false, id: examId };
            }
            // Rulesと同条件の事前確認。書込を始めてから権限で失敗し、
            // 一部だけ移行済みになる事態を避ける。
            var aff = affiliationOf(profile);
            var uid = uidOf(profile);
            if (profile.role === 'teacher') {
                if (raw.createdBy !== uid || !aff.tenantId || !aff.schoolId
                    || aff.tenantId !== raw.tenantId || aff.schoolId !== raw.schoolId) {
                    throw new Error('この試験は作成した先生だけが移行できます。');
                }
            } else if (profile.role === 'school_admin') {
                if (!aff.tenantId || !aff.schoolId
                    || aff.tenantId !== raw.tenantId || aff.schoolId !== raw.schoolId) {
                    throw new Error('自校の試験だけ移行できます。');
                }
                if (raw.createdBy !== uid) {
                    throw new Error('他の先生が作成した試験は、作成した先生に移行を依頼してください。');
                }
            } else if (profile.role === 'tenant_admin') {
                if (raw.scopeType !== 'tenant' || !aff.tenantId
                    || aff.tenantId !== raw.tenantId) {
                    throw new Error('テナント全体配信の試験だけ移行できます。');
                }
            }
            var inlineQuestions = Array.isArray(raw.questions) && raw.questions.length
                ? raw.questions : null;
            var classIds = [];
            (Array.isArray(raw.classIds) ? raw.classIds : []).forEach(function (id) {
                if (typeof id === 'string' && id && classIds.indexOf(id) === -1) {
                    classIds.push(id);
                }
            });
            classIds.sort();
            if (inlineQuestions && (!classIds.length || classIds.length > LIMITS.classIds)) {
                throw new Error('対象クラスが不正なため移行できません。管理者に連絡してください。');
            }
            var wantPublished = raw.showAnswers === true
                && (raw.status === 'closed' || raw.status === 'published');
            var hasAnswers = raw.publishedAnswers !== null
                && raw.publishedAnswers !== undefined;
            var hasExplanations = raw.publishedExplanations !== null
                && raw.publishedExplanations !== undefined;
            if (hasAnswers && (typeof raw.publishedAnswers !== 'object'
                || Array.isArray(raw.publishedAnswers))) {
                throw new Error('公開済み正解を読み取れないため移行できません。'
                    + '再ログインしてからもう一度実行してください。');
            }
            if (hasExplanations && (typeof raw.publishedExplanations !== 'object'
                || Array.isArray(raw.publishedExplanations))) {
                throw new Error('公開済み解説を読み取れないため移行できません。'
                    + '再ログインしてからもう一度実行してください。');
            }
            return Promise.all([
                examRef.collection('content').doc('questions').get(),
                examRef.collection('published').doc('answers').get()
            ]).then(function (snaps) {
                var contentDoc = snaps[0];
                var publishedDoc = snaps[1];
                var contentQuestions = null;
                if (contentDoc.exists) {
                    var cd = contentDoc.data() || {};
                    contentQuestions = Array.isArray(cd.questions) && cd.questions.length
                        ? cd.questions : null;
                    if (!contentQuestions) {
                        throw new Error('移行先の問題データが不正なため移行を中止しました。'
                            + '管理者に連絡してください。');
                    }
                    if (inlineQuestions
                        && JSON.stringify(contentQuestions) !== JSON.stringify(inlineQuestions)) {
                        throw new Error('移行先に異なる問題データがあるため移行を中止しました。'
                            + 'どちらが正しいか確認してから実行してください。');
                    }
                }
                if (wantPublished && !hasAnswers && hasExplanations
                    && !publishedDoc.exists) {
                    throw new Error('解説だけが残っていて正解が無いため移行を中止しました。'
                        + '管理者に連絡してください。');
                }
                var questions = inlineQuestions || contentQuestions;
                var derived = questions ? legacyPointsOf(questions) : null;
                if (derived && derived.errors.length) {
                    throw new Error('問題データが不正なため移行できません:\n'
                        + derived.errors.join('\n'));
                }
                var update = {
                    questions: null,
                    publishedAnswers: null,
                    publishedExplanations: null,
                    updatedAt: serverTs()
                };
                var pointsBackfilled = false;
                var pointsCorrected = false;
                var pointsConflict = false;
                if (derived) {
                    var count = Object.keys(derived.pointsByQid).length;
                    var hasCount = typeof raw.questionCount === 'number'
                        && isFinite(raw.questionCount);
                    var hasTotal = typeof raw.totalPoints === 'number'
                        && isFinite(raw.totalPoints);
                    if (hasCount && raw.questionCount !== count) {
                        throw new Error('問題数の記録が問題データと一致しないため移行を中止しました。'
                            + '管理者に連絡してください。');
                    }
                    if (hasTotal
                        && Math.abs(round2(raw.totalPoints) - derived.totalPoints) > 0.01) {
                        throw new Error('合計点の記録が問題データと一致しないため移行を中止しました。'
                            + '管理者に連絡してください。');
                    }
                    if ((!hasCount || !hasTotal) && raw.status !== 'draft') {
                        throw new Error('問題数・合計点の記録が無いため移行できません。'
                            + '管理者に連絡してください。');
                    }
                    if (!hasCount) update.questionCount = count;
                    if (!hasTotal) update.totalPoints = derived.totalPoints;
                    var existingPoints = (raw.pointsByQid === undefined)
                        ? null : raw.pointsByQid;
                    if (!legacyPointsEqual(existingPoints, derived.pointsByQid)) {
                        if (inlineQuestions || existingPoints === null
                            || raw.status === 'draft') {
                            update.pointsByQid = derived.pointsByQid;
                            pointsBackfilled = existingPoints === null;
                            pointsCorrected = existingPoints !== null;
                        } else {
                            // 本体は移行済みで配点内訳だけ食い違う非draftは
                            // クライアントから直せない。黙って成功扱いにせず
                            // 結果と監査に残す。
                            pointsConflict = true;
                        }
                    }
                }
                if (inlineQuestions) update.classIds = classIds;
                var chunksPromise = inlineQuestions
                    ? ensureScopeChunks(profile, raw.tenantId, raw.schoolId,
                        raw.scopeType || 'classes', classIds)
                    : Promise.resolve(null);
                return chunksPromise.then(function (chunkIds) {
                    if (chunkIds) update.scopeChunkIds = chunkIds;
                    // batch直前に再読し、検証後に編集されていたら中止する。
                    return examRef.get().then(function (freshDoc) {
                        if (!freshDoc.exists) {
                            throw new Error('試験が見つかりませんでした。');
                        }
                        var fresh = snapToObj(freshDoc);
                        if (fresh.status !== raw.status
                            || tsMs(fresh.updatedAt) !== tsMs(raw.updatedAt)
                            || JSON.stringify(fresh.questions || null)
                                !== JSON.stringify(raw.questions || null)
                            || JSON.stringify(fresh.publishedAnswers || null)
                                !== JSON.stringify(raw.publishedAnswers || null)) {
                            throw new Error('試験が更新されていたため移行を中止しました。'
                                + 'もう一度実行してください。');
                        }
                        var batch = db.batch();
                        var contentWritten = false;
                        var publishedWritten = false;
                        var publishedSkipped = false;
                        if (inlineQuestions && !contentDoc.exists) {
                            batch.set(examRef.collection('content').doc('questions'),
                                { questions: inlineQuestions, updatedAt: serverTs() });
                            contentWritten = true;
                        }
                        if (wantPublished && hasAnswers) {
                            if (publishedDoc.exists) {
                                // 公開先が既にある場合は上書きせず、
                                // 本体の旧コピーだけを消す。
                                publishedSkipped = true;
                            } else {
                                batch.set(examRef.collection('published').doc('answers'), {
                                    answers: raw.publishedAnswers,
                                    explanations: raw.publishedExplanations || {},
                                    updatedAt: serverTs()
                                });
                                publishedWritten = true;
                            }
                        }
                        batch.update(examRef, update);
                        return batch.commit().then(function () {
                            return {
                                contentWritten: contentWritten,
                                publishedWritten: publishedWritten,
                                publishedSkipped: publishedSkipped
                            };
                        });
                    });
                }).then(function (wrote) {
                    var result = {
                        migrated: true,
                        id: examId,
                        pointsBackfilled: pointsBackfilled,
                        pointsCorrected: pointsCorrected,
                        pointsConflict: pointsConflict,
                        contentWritten: wrote.contentWritten,
                        publishedWritten: wrote.publishedWritten,
                        publishedSkipped: wrote.publishedSkipped,
                        auditFailed: false
                    };
                    var detail = '旧形式試験を移行'
                        + (pointsBackfilled ? '（配点内訳を補完）' : '')
                        + (pointsCorrected ? '（配点内訳を修正）' : '')
                        + (pointsConflict ? '（配点内訳の不整合が残っています）' : '')
                        + (wrote.publishedSkipped ? '（公開済み正解は既存を保持）' : '');
                    return auditExam(profile, 'cbt_exam_migrate', raw, detail)
                        .then(function () { return result; }, function () {
                            // 移行自体は完了している。監査失敗で失敗扱いに
                            // すると再実行しても監査は残らないため、結果で
                            // 明示して呼び出し側に伝える。
                            result.auditFailed = true;
                            return result;
                        });
                });
            });
        });
    }

    function migrateLegacyExams(profile) {
        try {
            assertMigrateStaff(profile);
        } catch (e) {
            return Promise.reject(e);
        }
        return listExams(profile).then(function (exams) {
            var targets = exams.filter(isLegacyExamData);
            var result = {
                total: targets.length,
                migrated: 0,
                failed: [],
                auditFailed: [],
                pointsBackfilled: 0,
                pointsConflict: [],
                // 一覧上限に達していると、表示外に旧形式が残る可能性がある。
                truncated: exams.length >= LIMITS.examsTeacher
            };
            var chain = Promise.resolve();
            targets.forEach(function (exam) {
                chain = chain.then(function () {
                    return migrateLegacyExam(profile, exam.id).then(function (r) {
                        if (r.migrated) result.migrated++;
                        if (r.pointsBackfilled || r.pointsCorrected) {
                            result.pointsBackfilled++;
                        }
                        if (r.pointsConflict) result.pointsConflict.push(exam.id);
                        if (r.auditFailed) result.auditFailed.push(exam.id);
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
            var prepare = Promise.resolve();
            if (profile.role === 'teacher' && fresh.status !== 'draft') {
                throw new Error('下書き以外の試験は先生アカウントでは削除できません。学校管理者に依頼してください。');
            }
            if (fresh.status !== 'draft' && fresh.status !== 'deleting') {
                prepare = prepare.then(function () {
                    return db.collection('cbtExams').doc(examId).update({
                        status: 'deleting', updatedAt: serverTs()
                    });
                }).then(function () { fresh.status = 'deleting'; });
            }
            return prepare.then(function () { return round(0); }).then(function (res) {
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

    function getMyAttempts(profile, examId) {
        var query = db.collection('cbtAttempts').where('studentUid', '==', uidOf(profile));
        if (examId) query = query.where('examId', '==', examId);
        return query.limit(LIMITS.myAttempts).get().then(function (snap) {
            var attempts = snap.docs.map(snapToObj);
            attempts.sort(function (a, b) { return (a.attemptNo || 0) - (b.attemptNo || 0); });
            return attempts;
        });
    }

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
                    var ord = inProgress.questionOrder || [];
                    if (ord.length && typeof ord[0] === 'string' && ord[0].indexOf('pending') === 0) {
                        var qs2 = Array.isArray(fresh.questions) ? fresh.questions : [];
                        if (!qs2.length) throw new Error('問題文を読み込めませんでした。画面を再読み込みしてください。');
                        var order2 = qs2.map(function (q) { return q.qid; });
                        if (fresh.shuffleQuestions) order2 = shuffle(order2);
                        var co2 = {};
                        qs2.forEach(function (q) {
                            var idx2 = (q.choices || []).map(function (_, i) { return i; });
                            co2[q.qid] = fresh.shuffleChoices ? shuffle(idx2) : idx2;
                        });
                        inProgress.questionOrder = order2;
                        inProgress.choiceOrder = co2;
                        return db.collection('cbtAttempts').doc(inProgress.id)
                            .update({ questionOrder: order2, choiceOrder: co2, updatedAt: serverTs() })
                            .then(function () { return inProgress; });
                    }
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
                if (attemptNo > LIMITS.attemptNoMax) throw new Error('この試験は受験回数の上限（' + LIMITS.attemptNoMax + '回）に達しています。');
                var questions = Array.isArray(fresh.questions) ? fresh.questions : [];
                var placeholder = !questions.length;
                if (placeholder) {
                    var qc = fresh.questionCount;
                    if (!Number.isInteger(qc) || qc < 1) throw new Error('問題文を読み込めませんでした。開始時刻や利用設定を確認してください。');
                    questions = [];
                    for (var qi = 0; qi < qc; qi++) questions.push({ qid: 'pending' + qi, choices: [] });
                }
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
                        if (placeholder) {
                            return getExam(examId).then(function (withQ) {
                                var qs = (withQ && Array.isArray(withQ.questions)) ? withQ.questions : [];
                                if (!qs.length) throw new Error('問題文を読み込めませんでした。画面を再読み込みして続きから受験してください。');
                                var order = qs.map(function (q) { return q.qid; });
                                if (fresh.shuffleQuestions) order = shuffle(order);
                                var co = {};
                                qs.forEach(function (q) {
                                    var idx = (q.choices || []).map(function (_, i) { return i; });
                                    co[q.qid] = fresh.shuffleChoices ? shuffle(idx) : idx;
                                });
                                saved.exam = withQ;
                                saved.questionOrder = order;
                                saved.choiceOrder = co;
                                return ref.update({ questionOrder: order, choiceOrder: co, updatedAt: serverTs() }).then(function () { return saved; });
                            });
                        }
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

        return leaveEvents.slice(0, LIMITS.leaveEvents).map(function (e) {
            return {
                type: String((e && e.type) || 'leave').slice(0, 20),
                at: (e && typeof e.at === 'number') ? e.at : Date.now()
            };
        });
    }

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
                        if (!base.score || typeof CbtScoringVerify === 'undefined'
                            || !CbtScoringVerify.verifyStoredScores) return base;
                        var mine = Object.assign({}, base.score, { studentUid: uidOf(profile) });
                        return CbtScoringVerify.verifyStoredScores(examId, [mine])
                            .then(function (states) {
                                base.scoreVerification = states[uidOf(profile)] || 'unavailable';
                                return base;
                            }, function () {
                                base.scoreVerification = 'unavailable';
                                return base;
                            });
                    }, function () {

                        base.visible = false;
                        base.publishedAnswers = null;
                        base.publishedExplanations = null;
                        return base;
                    });
            });
        });
    }

    function fetchAllPages(makeQuery) {
        var docs = [];
        function page(last) {
            var q = makeQuery().limit(LIMITS.attemptsPerExam);
            if (last) q = q.startAfter(last);
            return q.get().then(function (snap) {
                snap.docs.forEach(function (d) { docs.push(d); });
                if (snap.size >= LIMITS.attemptsPerExam && docs.length < LIMITS.attemptsMax) {
                    return page(snap.docs[snap.docs.length - 1]);
                }
                if (snap.size >= LIMITS.attemptsPerExam && docs.length >= LIMITS.attemptsMax) {
                    return makeQuery().limit(1)
                        .startAfter(snap.docs[snap.docs.length - 1]).get()
                        .then(function (probe) {
                            docs.truncated = !probe.empty;
                            return docs;
                        }, function () {
                            docs.truncated = true;
                            return docs;
                        });
                }
                docs.truncated = false;
                return docs;
            });
        }
        return page(null);
    }

    function listAttempts(exam) {
        return fetchAllPages(function () {
            var q = db.collection('cbtAttempts').where('examId', '==', examIdOf(exam));
            if (exam && typeof exam === 'object') {
                if (exam.tenantId) q = q.where('tenantId', '==', exam.tenantId);
                if (exam.schoolId && exam.scopeType !== 'tenant') {
                    q = q.where('schoolId', '==', exam.schoolId);
                }
            }
            return q;
        }).then(function (docs) {
            var attempts = docs.map(snapToObj);
            attempts.truncated = !!docs.truncated;
            attempts.sort(function (a, b) {
                return String(a.studentName || '').localeCompare(String(b.studentName || ''), 'ja')
                    || (a.attemptNo || 0) - (b.attemptNo || 0);
            });
            return attempts;
        });
    }

    function fetchScores(examId) {
        return fetchAllPages(function () {
            return db.collection('cbtExams').doc(examId).collection('scores');
        }).then(function (docs) {
            var byUid = {};
            docs.forEach(function (d) { byUid[d.id] = snapToObj(d); });
            setTruncated(byUid, docs.truncated);
            if (typeof CbtScoringVerify === 'undefined'
                || !CbtScoringVerify.verifyStoredScores) return byUid;
            var scoreUids = Object.keys(byUid).filter(function (uid) {
                return byUid[uid] && typeof byUid[uid] === 'object';
            });
            var list = scoreUids.map(function (uid) {
                return Object.assign({}, byUid[uid], { studentUid: uid });
            });
            return CbtScoringVerify.verifyStoredScores(examId, list)
                .then(function (states) {
                    scoreUids.forEach(function (uid) {
                        byUid[uid].verification = (states && states[uid]) || 'unavailable';
                    });
                    return byUid;
                }, function () { return byUid; });
        });
    }


    // scores一覧クエリが本番で拒否されても、提出済み受験者の文書を
    // 個別getして得点を復旧する。一覧が空でも提出済みがあれば個別確認する。
    function fetchScoresWithFallback(examId, attempts, errors) {
        var submittedUids = [];
        (attempts || []).forEach(function (a) {
            if ((a.status === 'submitted' || a.status === 'expired')
                    && a.studentUid && submittedUids.indexOf(a.studentUid) === -1) {
                submittedUids.push(a.studentUid);
            }
        });
        function perDoc() {
            var byUid = {};
            setTruncated(byUid, false);
            var chain = Promise.resolve();
            var failed = 0;
            for (var i = 0; i < submittedUids.length; i += 50) {
                (function (chunk) {
                    chain = chain.then(function () {
                        return Promise.all(chunk.map(function (uid) {
                            return db.collection('cbtExams').doc(examId)
                                .collection('scores').doc(uid).get()
                                .then(function (doc) {
                                    if (doc.exists) byUid[uid] = snapToObj(doc);
                                }, function () { failed++; });
                        }));
                    });
                })(submittedUids.slice(i, i + 50));
            }
            return chain.then(function () {
                if (failed) errors.push('scores: per-doc failed ' + failed);
                return byUid;
            });
        }
        return fetchScores(examId).then(function (byUid) {
            var found = Object.keys(byUid).length;
            if (found || !submittedUids.length) return byUid;
            return perDoc();
        }, function (e) {
            errors.push('scores: ' + ((e && (e.code || e.message)) || 'unknown'));
            if (typeof console !== 'undefined') console.warn('CbtApi load failed', 'scores', e);
            return perDoc();
        });
    }

    function settle(promise, fallback, label, errors) {
        return promise.then(function (v) { return v; }, function (e) {
            errors.push(label + ': ' + ((e && (e.code || e.message)) || 'unknown'));
            if (typeof console !== 'undefined') console.warn('CbtApi load failed', label, e);
            return fallback;
        });
    }

    function backfillPointsByQid(fresh) {
        if (!fresh || fresh.pointsByQid != null) return Promise.resolve(fresh);
        var derived = legacyPointsOf(fresh.questions);
        if (derived.errors.length) return Promise.resolve(fresh);
        if (Object.keys(derived.pointsByQid).length !== fresh.questionCount) return Promise.resolve(fresh);
        if (typeof fresh.totalPoints === 'number'
            && Math.abs(derived.totalPoints - round2(fresh.totalPoints)) > 0.005) return Promise.resolve(fresh);
        return db.collection('cbtExams').doc(fresh.id).update({
            pointsByQid: derived.pointsByQid, updatedAt: serverTs()
        }).then(function () {
            fresh.pointsByQid = derived.pointsByQid;
            return fresh;
        }, function () { return fresh; });
    }

    function getGradingData(exam) {
        var examId = examIdOf(exam);
        var errors = [];
        return getExam(examId).then(backfillPointsByQid).then(function (fresh) {
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            var emptyAttempts = []; emptyAttempts.truncated = false;
            var emptyScores = setTruncated({}, false);
            return Promise.all([
                settle(fetchKey(examId), { answers: {}, explanations: {} }, 'key', errors),
                settle(listAttempts(fresh), emptyAttempts, 'attempts', errors)
            ]).then(function (res) {
                return fetchScoresWithFallback(examId, res[1], errors)
                    .then(function (scores) {
                        return { exam: fresh, key: res[0], attempts: res[1], scores: scores,
                            loadErrors: errors,
                            truncated: !!(res[1].truncated || scores.truncated) };
                    });
            });
        });
    }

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
        if (list.length > LIMITS.attemptsMax) {
            errors.push('点数の件数が上限（' + LIMITS.attemptsMax + '件）を超えています');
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
            if (!Number.isInteger(attemptNo) || attemptNo < 1 || attemptNo > LIMITS.attemptNoMax) {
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

    function saveScores(profile, exam, scoresArray, options) {
        var examId = examIdOf(exam);
        var opts = options || {};

        return migrateLegacyExam(profile, examId).then(function () {
            return Promise.all([getExam(examId), listAttempts(examId), fetchScores(examId)]);
        }).then(function (res) {
            var fresh = res[0];
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            if (res[1].truncated || res[2].truncated) {
                throw new Error('受験記録または点数が上限（' + LIMITS.attemptsMax
                    + '件）を超えているため、一部が欠けたまま採点結果を保存できません。管理者に連絡してください。');
            }
            var list = Array.isArray(scoresArray) ? scoresArray : [];
            validateScores(fresh, list, res[1]);

            if (typeof CbtScoringVerify !== 'undefined' && CbtScoringVerify.saveScoresViaWorker
                && CbtScoringVerify.resolveMode() !== 'fallback') {
                // 作成者でない管理者が他者の確定済み・公開済み点数を上書きする場合は
                // 理由必須（サーバー側でも強制）。ここで入力を受けて渡す。
                var needReason = profile && profile.role !== 'teacher'
                    && fresh.createdBy !== uidOf(profile)
                    && list.some(function (s) {
                        var prev = res[2][s.studentUid || s.studentId];
                        return prev && prev.gradedBy && prev.gradedBy !== uidOf(profile)
                            && (fresh.status === 'published' || prev.status === 'final');
                    });
                var reasonPromise = Promise.resolve(
                    typeof opts.regradeReason === 'string' ? opts.regradeReason : '');
                if (needReason && !(opts.regradeReason && opts.regradeReason.trim().length >= 4)) {
                    if (typeof showInputDialog !== 'function') {
                        throw new Error('他の先生が確定した点数を上書きするには理由が必要です。画面を再読み込みして、もう一度保存してください。');
                    }
                    reasonPromise = showInputDialog(
                        '他の先生が確定した点数・公開済みの点数を上書きします。理由を入力してください（監査ログに記録されます）。',
                        { title: '再採点の理由', inputLabel: '理由（必須）', okText: '保存する', maxLength: 500 }
                    ).then(function (r) {
                        if (!r || r.trim().length < 4) {
                            throw new Error('理由が入力されていないため保存を中止しました。');
                        }
                        return r.trim();
                    });
                }
                return reasonPromise.then(function (regradeReason) {
                    return CbtScoringVerify.saveScoresViaWorker(fresh, list, uidOf(profile),
                        { regradeReason: regradeReason });
                }).then(function () {
                        var result = { saved: list.length, published: fresh.status === 'published', publishDeferredReason: null };
                        var afterAudit = function () {
                            var now = Date.now();
                            var shouldPublish = fresh.status === 'closed' && (
                                fresh.publishMode === 'immediate'
                                || (fresh.publishMode === 'scheduled' && tsMs(fresh.publishAt) !== null && now >= tsMs(fresh.publishAt)));
                            if (fresh.publishMode === 'immediate' && fresh.status === 'open') {
                                result.publishDeferredReason = '受付中のため正解はまだ公開していません（点数は採点済みの生徒から見えます）。締切時に自動で結果公開します。';
                            }
                            if (!shouldPublish) return result;
                            return publishResults(profile, fresh).then(function () { result.published = true; return result; });
                        };
                        // 監査ログは採点サーバーが点数と同一commitで必ず書くため、
                        // ここでは重ねて書かない。
                        return afterAudit();
                    });
            }
            if (typeof CbtScoringVerify === 'undefined') {
                throw new Error('採点保存モジュールが読み込めていないため保存できません。ページを再読み込みしてください。');
            }
            var verifyPromise = Promise.resolve();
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

    function getAnalysisData(exam, profile) {
        var examId = examIdOf(exam);
        return getExam(examId).then(backfillPointsByQid).then(function (fresh) {
            if (!fresh) throw new Error('試験が見つかりませんでした。');
            var errors = [];
            var emptyAttempts = []; emptyAttempts.truncated = false;
            var emptyScores = setTruncated({}, false);
            var emptyRoster = []; emptyRoster.truncated = false; emptyRoster.countCheckFailed = true;
            return Promise.all([
                settle(fetchKey(examId), { answers: {}, explanations: {} }, 'key', errors),
                settle(listAttempts(fresh), emptyAttempts, 'attempts', errors),
                settle(rosterForClasses(fresh.classIds || [], fresh.schoolId, fresh.tenantId, fresh.scopeType, profile), emptyRoster, 'roster', errors)
            ]).then(function (res) {
                return fetchScoresWithFallback(examId, res[1], errors)
                    .then(function (scores) {
                        return { exam: fresh, key: res[0], attempts: res[1], scores: scores, roster: res[2],
                            loadErrors: errors,
                            rosterTruncated: !!res[2].truncated,
                            rosterCountCheckFailed: !!res[2].countCheckFailed,
                            truncated: !!(res[1].truncated || scores.truncated || res[2].truncated) };
                    });
            });
        });
    }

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
        var rosterTruncated = false;
        var rosterCheckFailed = false;
        function fetchWithCount(query, limit, swallow) {
            // classIds副クエリはRulesで証明できずcountが常に失敗するため、
            // 副クエリはcountせず取得件数が上限に達したら切り捨て扱いにする。
            var counted = swallow
                ? Promise.resolve()
                : countQuery(query).then(function (count) {
                    if (count > limit) rosterTruncated = true;
                }, function () { rosterCheckFailed = true; });
            return counted.then(function () {
                return query.limit(limit).get().then(function (snap) {
                    if (swallow && snap.size >= limit) rosterTruncated = true;
                    snap.forEach(addDoc);
                }, swallow ? function () {  } : undefined);
            });
        }
        return Promise.all(chunks.map(function (chunk) {
            var limit = chunk.length * LIMITS.rosterPerClass;
            var mainQuery = db.collection('users').where('classId', 'in', chunk);
            if (!tenantWide) mainQuery = mainQuery.where('schoolId', '==', schoolId);
            mainQuery = mainQuery.where('tenantId', '==', tenantId)
                .where('role', '==', 'student');
            return fetchWithCount(mainQuery, limit, false).then(function () {
                var subQuery = db.collection('users')
                    .where('classIds', 'array-contains-any', chunk);
                if (!tenantWide) subQuery = subQuery.where('schoolId', '==', schoolId);
                subQuery = subQuery.where('tenantId', '==', tenantId)
                    .where('role', '==', 'student');
                return fetchWithCount(subQuery, limit, true);
            });
        })).then(function () {
            var out = Object.keys(byId).map(function (id) { return byId[id]; });
            out.truncated = rosterTruncated;
            out.countCheckFailed = rosterCheckFailed;
            out.sort(function (a, b) {
                var na = parseInt(a.attendanceNumber, 10);
                var nb = parseInt(b.attendanceNumber, 10);
                if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb;
                return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
            });
            return out;
        });
    }

    function rosterForClasses(classIds, schoolId, tenantId, scopeType, profile) {
        var ids = (Array.isArray(classIds) ? classIds : []).slice(0, LIMITS.classIds);
        if (!ids.length) return Promise.resolve([]);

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
            var classTruncated = false;
            var classCheckFailed = false;
            function fetchClass(query, swallow) {
                var counted = swallow
                    ? Promise.resolve()
                    : countQuery(query).then(function (count) {
                        if (count > LIMITS.rosterPerClass) classTruncated = true;
                    }, function () { classCheckFailed = true; });
                return counted.then(function () {
                    return query.limit(LIMITS.rosterPerClass).get()
                        .then(function (snap) {
                            if (swallow && snap.size >= LIMITS.rosterPerClass) {
                                classTruncated = true;
                            }
                            snap.forEach(addDoc);
                        }, swallow ? function () {  } : undefined);
                });
            }
            var mainQuery = db.collection('users').where('classId', '==', classId);
            if (!tenantWide) mainQuery = mainQuery.where('schoolId', '==', schoolId);
            mainQuery = mainQuery.where('tenantId', '==', tenantId)
                .where('role', '==', 'student');
            return fetchClass(mainQuery, false).then(function () {
                var subQuery = db.collection('users').where('classIds', 'array-contains', classId);
                if (!tenantWide) subQuery = subQuery.where('schoolId', '==', schoolId);
                subQuery = subQuery.where('tenantId', '==', tenantId)
                    .where('role', '==', 'student');
                return fetchClass(subQuery, true);
            }).then(function () {
                var students = Object.keys(byId).map(function (id) { return byId[id]; });
                students.truncated = classTruncated;
                students.countCheckFailed = classCheckFailed;
                return students;
            });
        })).then(function (perClass) {
            var seen = {};
            var out = [];
            out.truncated = perClass.some(function (x) { return x.truncated; });
            out.countCheckFailed = perClass.some(function (x) { return x.countCheckFailed; });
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
