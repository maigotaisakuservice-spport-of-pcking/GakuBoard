(function () {
    'use strict';

    var CONFIG = {

        gasUrl: 'https://gakuboard-cbt-scoring.gakuboard.workers.dev/',

        requireServerVerify: true,
        timeoutMs: 20000,
        chunkSize: 50
    };

    function config() {
        var override = (typeof window !== 'undefined' &&
            window.CBT_SCORING_VERIFY_CONFIG) || {};
        return {
            gasUrl: override.gasUrl !== undefined ? override.gasUrl : CONFIG.gasUrl,
            requireServerVerify: override.requireServerVerify !== undefined
                ? !!override.requireServerVerify : CONFIG.requireServerVerify,
            timeoutMs: override.timeoutMs || CONFIG.timeoutMs,
            chunkSize: override.chunkSize || CONFIG.chunkSize
        };
    }

    function resolveMode(cfg) {
        cfg = cfg || config();
        if (cfg.requireServerVerify) return 'required';
        if (cfg.gasUrl) return 'optional';
        return 'fallback';
    }

    function newNonce() {
        var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
        var out = '';
        if (typeof crypto === 'undefined' || !crypto.getRandomValues) {
            throw new Error('安全な乱数を利用できないため、採点検証を開始できません。');
        }
        var buf = new Uint8Array(32);
        crypto.getRandomValues(buf);
        for (var i = 0; i < 32; i++) {
            var n = buf[i];
            out += chars[n % chars.length];
        }
        return out;
    }

    function pointsByQidOf(exam) {
        var out = {};
        var questions = (exam && Array.isArray(exam.questions)) ? exam.questions : [];
        questions.forEach(function (q) {
            if (q && typeof q.qid === 'string') {
                out[q.qid] = (typeof q.points === 'number' && isFinite(q.points))
                    ? q.points : 0;
            }
        });
        return out;
    }

    function currentIdToken() {
        if (typeof auth === 'undefined' || !auth.currentUser ||
            typeof auth.currentUser.getIdToken !== 'function') {
            return Promise.reject(new Error('ログイン状態を確認できませんでした。'));
        }
        return auth.currentUser.getIdToken();
    }

    function postToGas(cfg, payload) {

        var controller = (typeof AbortController !== 'undefined')
            ? new AbortController() : null;
        var timer = controller
            ? setTimeout(function () { controller.abort(); }, cfg.timeoutMs) : null;
        return fetch(cfg.gasUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(payload),
            signal: controller ? controller.signal : undefined
        }).then(function (res) {
            if (timer) clearTimeout(timer);
            if (!res.ok) throw new Error('採点検証サーバー HTTP ' + res.status);
            return res.json();
        }, function (err) {
            if (timer) clearTimeout(timer);
            throw err;
        });
    }

    var REASON_MESSAGES = {
        auth: '採点検証: ログインの有効期限が切れています。再ログインしてください。',
        forbidden: '採点検証: この試験を採点する権限がありません。',
        email_unverified: '採点検証: 管理者はメール確認済みアカウントが必要です。',
        invalid_scores: '採点検証: 点数の数値検証で拒否されました（範囲・合計・配点を確認してください）。',
        attempt_not_found: '採点検証: 提出済みの受験記録が見つかりません。',
        attempt_not_submitted: '採点検証: 未提出の受験に点数を付けようとしています。',
        attempt_mismatch: '採点検証: 受験記録と生徒が一致しません。',
        exam_draft: '採点検証: 下書き状態の試験には点数を保存できません。',
        regrade_reason_required: '採点保存: 他の先生が確定した点数・公開済みの点数を管理者が上書きする場合は理由が必要です。理由を入力して保存し直してください。',
        exam_meta_missing: '採点検証: 試験の満点情報が無いため検証できません。',
        not_found: '採点検証: 試験が見つかりません。',
        replay: '採点検証: リクエストが重複しています。もう一度保存してください。',
        busy: '採点検証: サーバーが混み合っています。少し待って再試行してください。',
        disabled: '採点検証: サーバー検証が停止中です。管理者へ連絡してください。',
        unavailable: '採点検証: サーバーに接続できませんでした。',
        unavailable_federated: '採点保存: サーバー側の認証設定が未完了です。管理者へ連絡してください。',
        unavailable_write: '採点保存: サーバーへ書き込めませんでした。少し待って再試行してください。',
        bad_request: '採点検証: リクエスト形式が不正です。'
    };

    // Workerは理由に状態番号を付けて返す場合がある（例: 書込拒否）。
    // そのまま画面に出すと案内文が汎用表示に落ちるため、接頭辞で振り分ける。
    // 再試行で直る見込みがあるものと、管理者対応が要るものを区別する。
    function reasonMessage(reason, detail) {
        // 配点内訳の欠落・不正は再試行で直らないため、管理者対応として案内する。
        if (detail === 'points_missing' || detail === 'points_invalid') {
            return '採点検証: この試験の配点情報が未整備のため保存できません。管理者へ連絡してください。';
        }
        if (REASON_MESSAGES[reason]) return REASON_MESSAGES[reason];
        var r = String(reason || '');
        if (r === 'unavailable_write_401' || r === 'unavailable_write_403') {
            return REASON_MESSAGES.unavailable_federated;
        }
        if (r.indexOf('unavailable_write') === 0) return REASON_MESSAGES.unavailable_write;
        if (r.indexOf('unavailable_profile') === 0 || r.indexOf('unavailable_federated') === 0
            || r === 'unavailable_no_key') return REASON_MESSAGES.unavailable_federated;
        if (r.indexOf('unavailable') === 0 || r.indexOf('auth_lookup') === 0) {
            return '採点保存: サーバーに接続できませんでした。少し待ってから、もう一度保存してください。';
        }
        return '採点保存で拒否されました。画面を再読み込みして、もう一度保存してください。'
            + '直らない場合は管理者へ連絡してください。';
    }
    function isRetryableReason(reason) {
        var r = String(reason || '');
        if (r === 'unavailable_write_401' || r === 'unavailable_write_403') return false;
        return r === 'busy' || r === 'replay' || r.indexOf('unavailable_write') === 0
            || r.indexOf('auth_lookup') === 0
            || (r.indexOf('unavailable') === 0 && r !== 'unavailable_federated'
                && r.indexOf('unavailable_profile') !== 0 && r !== 'unavailable_no_key');
    }

    function verifyScores(exam, scoresArray) {
        var cfg = config();
        var mode = resolveMode(cfg);
        var list = Array.isArray(scoresArray) ? scoresArray : [];
        if (mode === 'fallback') {
            return Promise.resolve({ mode: mode, verified: false, tokensByUid: {}, exp: null });
        }
        if (!cfg.gasUrl) {
            return Promise.reject(new Error(
                '採点検証が必須設定ですが、検証サーバーのURLが未設定です。管理者へ連絡してください。'));
        }
        if (!list.length) {
            return Promise.resolve({ mode: mode, verified: true, tokensByUid: {}, exp: null });
        }
        var examId = exam && (exam.id || exam.examId);
        var pointsByQid = pointsByQidOf(exam);
        if (!examId || !Object.keys(pointsByQid).length) {
            var msg = '採点検証: 試験の問題情報が取得できていません。';
            if (mode === 'required') return Promise.reject(new Error(msg));
            return Promise.resolve({
                mode: mode, verified: false, tokensByUid: {}, exp: null, warning: msg
            });
        }

        var run = currentIdToken().then(function (idToken) {
            var tokensByUid = {};
            var exp = null;
            var chain = Promise.resolve();
            for (var i = 0; i < list.length; i += cfg.chunkSize) {
                (function (chunk) {
                    chain = chain.then(function () {
                        return postToGas(cfg, {
                            action: 'verifyScores',
                            idToken: idToken,
                            examId: examId,
                            nonce: newNonce(),
                            pointsByQid: pointsByQid,
                            scores: chunk.map(function (s) {
                                return {
                                    studentUid: s.studentUid || s.studentId,
                                    attemptNo: s.attemptNo || 1,
                                    score: s.score,
                                    maxScore: s.maxScore,
                                    perQuestion: s.perQuestion || {},
                                    status: s.status
                                };
                            })
                        }).then(function (data) {
                            if (!data || data.ok !== true) {
                                var reason = (data && data.reason) || 'unavailable';
                                var err = new Error(reasonMessage(reason, data && data.detail));
                                err.reason = reason;
                                err.retryable = isRetryableReason(reason);
                                err.detail = data && data.detail;
                                throw err;
                            }
                            exp = data.exp;
                            (data.tokens || []).forEach(function (t) {
                                tokensByUid[t.studentUid] = t.token;
                            });
                        });
                    });
                })(list.slice(i, i + cfg.chunkSize));
            }
            return chain.then(function () {
                return { mode: mode, verified: true, tokensByUid: tokensByUid, exp: exp };
            });
        });

        if (mode === 'optional') {
            return run.catch(function (err) {
                if (typeof console !== 'undefined') {
                    console.warn('cbt-scoring-verify optional failed:', err && err.message);
                }
                return {
                    mode: mode, verified: false, tokensByUid: {}, exp: null,
                    warning: err && err.message
                };
            });
        }
        return run;
    }

    function attachTokens(scoresArray, result) {
        var tokens = (result && result.tokensByUid) || {};
        return (Array.isArray(scoresArray) ? scoresArray : []).map(function (s) {
            var uid = s.studentUid || s.studentId;
            var copy = {};
            Object.keys(s).forEach(function (k) { copy[k] = s[k]; });
            copy.verifyToken = tokens[uid] || null;
            copy.verifyExp = tokens[uid] ? (result.exp || null) : null;
            return copy;
        });
    }

    function saveScoresViaWorker(exam, scoresArray, gradedBy, opts) {
        var cfg = config(); var mode = resolveMode(cfg);
        if (mode === 'fallback') return Promise.resolve({ mode: mode, saved: 0, viaWorker: false });
        if (!cfg.gasUrl) return Promise.reject(new Error('採点保存サーバーのURLが未設定です。'));
        var list = Array.isArray(scoresArray) ? scoresArray : [];
        var examId = exam && (exam.id || exam.examId);
        var pointsByQid = pointsByQidOf(exam);
        return currentIdToken().then(function (idToken) {
            var chain = Promise.resolve(); var saved = 0;
            for (var i = 0; i < list.length; i += cfg.chunkSize) {
                (function (chunk) {
                    chain = chain.then(function () {
                        return postToGas(cfg, {
                            action: 'saveScores', idToken: idToken, examId: examId,
                            nonce: newNonce(), pointsByQid: pointsByQid,
                            regradeReason: (opts && typeof opts.regradeReason === 'string'
                                && opts.regradeReason.trim())
                                ? opts.regradeReason.trim().slice(0, 500) : undefined,
                            scores: chunk.map(function (sc) {
                                var uid = sc.studentUid || sc.studentId;
                                var plain = { score: sc.score, maxScore: sc.maxScore,
                                    perQuestion: sc.perQuestion || {}, comments: sc.comments || {},
                                    studentName: sc.studentName || '' };
                                var enc = plain;
                                if (typeof FieldCrypto !== 'undefined' && FieldCrypto.encryptDoc) {
                                    enc = FieldCrypto.encryptDoc(
                                        'cbtExams/' + examId + '/scores/' + uid, plain);
                                }
                                return { studentUid: uid, attemptNo: sc.attemptNo || 1,
                                    score: sc.score, maxScore: sc.maxScore,
                                    perQuestion: sc.perQuestion || {}, status: sc.status, enc: enc };
                            })
                        }).then(function (data) {
                            if (!data || data.ok !== true) {
                                var reason = (data && data.reason) || 'unavailable';
                                var err = new Error(reasonMessage(reason, data && data.detail));
                                err.reason = reason;
                                err.retryable = isRetryableReason(reason);
                                throw err;
                            }
                            saved += data.saved || chunk.length;
                        });
                    });
                })(list.slice(i, i + cfg.chunkSize));
            }
            return chain.then(function () { return { mode: mode, saved: saved, viaWorker: true }; })
                .catch(function (err) {
                    // 途中失敗でも保存済み分は上書き保存で冪等。再試行で全件そろう。
                    var msg = (err && err.message) || '採点保存に失敗しました。';
                    if (!err || !err.reason) {
                        msg = '採点保存サーバーに接続できませんでした（停止中または通信エラー）。'
                            + '少し待ってから、もう一度保存してください。';
                    }
                    var e2 = new Error(msg + (saved > 0
                        ? '（' + saved + '件は保存済みです。再保存で残りも保存されます）'
                        : '（保存された点数はありません）'));
                    e2.reason = err && err.reason;
                    e2.retryable = !!(err && err.retryable) || !(err && err.reason);
                    e2.savedCount = saved;
                    throw e2;
                });
        });
    }

    // 読取時照合。失敗しても表示は止めず、状態だけ返す。
    function verifyStoredScores(examId, scoresArray) {
        var cfg = config();
        var list = (Array.isArray(scoresArray) ? scoresArray : []).filter(function (sc) {
            return sc && typeof sc.score === 'number' && typeof sc.maxScore === 'number';
        });
        if (!cfg.gasUrl || !examId || !list.length) return Promise.resolve({});
        return currentIdToken().then(function (idToken) {
            var out = {};
            var chain = Promise.resolve();
            for (var i = 0; i < list.length; i += cfg.chunkSize) {
                (function (chunk) {
                    chain = chain.then(function () {
                        return postToGas(cfg, {
                            action: 'verifyStoredScores', idToken: idToken, examId: examId,
                            scores: chunk.map(function (sc) {
                                return { studentUid: sc.studentUid || sc.studentId || sc.id,
                                    score: sc.score, maxScore: sc.maxScore,
                                    perQuestion: sc.perQuestion || {} };
                            })
                        }).then(function (data) {
                            if (!data || data.ok !== true) throw new Error('unavailable');
                            (data.results || []).forEach(function (r) { out[r.studentUid] = r.state; });
                        });
                    });
                })(list.slice(i, i + cfg.chunkSize));
            }
            return chain.then(function () { return out; });
        }).catch(function () {
            var out = {};
            list.forEach(function (sc) { out[sc.studentUid || sc.studentId || sc.id] = 'unavailable'; });
            return out;
        });
    }

    var api = {
        CONFIG: CONFIG,
        config: config,
        resolveMode: resolveMode,
        verifyScores: verifyScores,
        attachTokens: attachTokens,
        saveScoresViaWorker: saveScoresViaWorker,
        verifyStoredScores: verifyStoredScores,

        _reasonMessage: reasonMessage,
        _isRetryableReason: isRetryableReason,
        _pointsByQidOf: pointsByQidOf,
        _newNonce: newNonce
    };
    if (typeof window !== 'undefined') window.CbtScoringVerify = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
