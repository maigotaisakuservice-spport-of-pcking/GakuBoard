// GakuCabinet scoring verification client.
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
        var buf = null;
        if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
            buf = new Uint8Array(32);
            crypto.getRandomValues(buf);
        }
        for (var i = 0; i < 32; i++) {
            var n = buf ? buf[i] : Math.floor(Math.random() * 256);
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
        exam_meta_missing: '採点検証: 試験の満点情報が無いため検証できません。',
        not_found: '採点検証: 試験が見つかりません。',
        replay: '採点検証: リクエストが重複しています。もう一度保存してください。',
        busy: '採点検証: サーバーが混み合っています。少し待って再試行してください。',
        disabled: '採点検証: サーバー検証が停止中です。管理者へ連絡してください。',
        unavailable: '採点検証: サーバーに接続できませんでした。',
        bad_request: '採点検証: リクエスト形式が不正です。'
    };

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
                                var err = new Error(REASON_MESSAGES[reason] ||
                                    '採点検証で拒否されました（' + reason + '）。');
                                err.reason = reason;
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

    var api = {
        CONFIG: CONFIG,
        config: config,
        resolveMode: resolveMode,
        verifyScores: verifyScores,
        attachTokens: attachTokens,

        _pointsByQidOf: pointsByQidOf,
        _newNonce: newNonce
    };
    if (typeof window !== 'undefined') window.CbtScoringVerify = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
