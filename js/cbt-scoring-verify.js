// js/cbt-scoring-verify.js — GakuCabinet 採点検証クライアント (2026-12-27)
//
// gas/cbt-scoring/ の GAS (採点検証のみサーバー、テナント鍵なし) を
// 点数保存前に呼び、HMAC 署名トークンを点数文書へ添付するためのモジュール。
// 設計判断・デプロイ手順は gas/cbt-scoring/README.md を参照。
//
// 切替フラグ (3状態):
//   fallback : GAS_URL 未設定。現行どおりクライアント採点のみで保存する
//              (未デプロイ時の既定。挙動は従来と同一)。
//   optional : GAS_URL 設定済み・REQUIRE=false。検証を試み、成功すれば
//              トークンを添付、失敗しても保存は止めない (移行・様子見用)。
//   required : GAS_URL 設定済み・REQUIRE=true。検証成功時のみ保存可。
//              GAS 障害・検証拒否では保存を止める (fail-closed)。
// 設定は下の CONFIG を書き換えるか、読み込み前に
// window.CBT_SCORING_VERIFY_CONFIG = { gasUrl: '...', requireServerVerify: true }
// を置く (HTML 側の差し替えだけで切替できるようにするため)。
//
// 【cbt-api.js への組み込み方法 (親担当、未実施)】
//   1. cbt/ の HTML で cbt-api.js より前に本ファイルを読み込む。
//   2. saveScores 内、validateScores(fresh, list, res[1]) の直後に:
//        return CbtScoringVerify.verifyScores(fresh, list).then(function (v) {
//            var listWithTokens = CbtScoringVerify.attachTokens(list, v);
//            ...以降の batch.set では list の代わりに listWithTokens を使い、
//            各文書へ verifyToken / verifyExp を追加する:
//              verifyToken: s.verifyToken || null,
//              verifyExp:   s.verifyExp || null
//        });
//      verifyScores は required モードで失敗時に reject するので、
//      そのまま saveScores のエラーとして画面へ出る。
//   3. verifyToken / verifyExp は平文フィールド。field-crypto の
//      ENCRYPTED_FIELDS には登録しないこと (監査で読める必要がある。
//      HMAC 署名は秘密鍵なしでは点数を逆算できない)。
//   4. firestore.rules の cbtScoreWrite のキー許可リストへ
//      'verifyToken', 'verifyExp' を追加すること (追加前は書込みが
//      ルールで拒否される)。形式検証の例は gas/cbt-scoring/README.md。
(function () {
    'use strict';

    var CONFIG = {
        // デプロイ後に gas/cbt-scoring のウェブアプリ URL を設定する。
        // 空の間は fallback (現行クライアント採点) で動作する。
        gasUrl: 'https://script.google.com/macros/s/AKfycby6hmo60B8RR6hMMdS1yV3giIRog3BFMrF-G633S8C0xXiWCkN0t8I2z8cZ5R0oCuWY/exec',
        // true でサーバー検証必須 (required)。gasUrl 未設定のまま true に
        // しても fallback にはならない: 設定ミスで無検証保存に落ちないよう
        // required 扱いで保存を止める (resolveMode 参照)。
        requireServerVerify: false,
        timeoutMs: 20000,
        chunkSize: 50 // GAS 側上限 100 件/リクエストに対する余裕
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
        // GAS ウェブアプリは CORS プリフライトを受け付けないため
        // text/plain の単純リクエストで JSON 文字列を送る (support-ticket と同方式)。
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

    /**
     * 点数保存前のサーバー検証。
     * exam: cbt-api の試験オブジェクト (id, questions を含む平文形)
     * scoresArray: saveScores と同じ形
     * 戻り値: Promise<{ mode, verified, tokensByUid, exp, warning? }>
     *   fallback: verified=false, tokensByUid={} で即 resolve (現行動作)。
     *   optional: 失敗しても warning 付きで resolve (保存は続行)。
     *   required: 失敗で reject (保存を止める)。
     */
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

    /**
     * verifyScores の結果を点数配列へ反映した新しい配列を返す (元は変えない)。
     * 各要素に verifyToken / verifyExp が付く (未検証なら null)。
     */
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
        // テスト・確認用
        _pointsByQidOf: pointsByQidOf,
        _newNonce: newNonce
    };
    if (typeof window !== 'undefined') window.CbtScoringVerify = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
