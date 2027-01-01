'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + JSON.stringify(extra) : '')); }
}

const propsStore = { FIREBASE_WEB_API_KEY: 'test-web-api-key' };
const cacheStore = {};
const USERS = {
  teacher1: { role: 'teacher', tenantId: 't1', schoolId: 's1' },
  teacher2: { role: 'teacher', tenantId: 't1', schoolId: 's1' },
  schoolAdmin1: { role: 'school_admin', tenantId: 't1', schoolId: 's1' },
  otherSchoolAdmin: { role: 'school_admin', tenantId: 't1', schoolId: 's2' },
  student1: { role: 'student', tenantId: 't1', schoolId: 's1' }
};
const EXAM = {
  tenantId: 't1', schoolId: 's1', createdBy: 'teacher1', status: 'closed',
  scopeType: 'classes', totalPoints: 30, questionCount: 3,
  pointsByQid: { q1: 10, q2: 10, q3: 10 }
};
let examOverride = null;
function withExam(overrides, fn) {
  examOverride = Object.assign({}, EXAM, overrides);
  try { return fn(); } finally { examOverride = null; }
}
const ATTEMPTS = {
  'exam1_studentA_1': { examId: 'exam1', studentUid: 'studentA', status: 'submitted' },
  'exam1_studentB_1': { examId: 'exam1', studentUid: 'studentB', status: 'in_progress' }
};
function fsFields(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    else if (v === null) out[k] = { nullValue: null };
    else if (typeof v === 'string') out[k] = { stringValue: v };
    else if (typeof v === 'boolean') out[k] = { booleanValue: v };
    else if (Number.isInteger(v)) out[k] = { integerValue: String(v) };
    else if (typeof v === 'number') out[k] = { doubleValue: v };
    else if (typeof v === 'object') out[k] = { mapValue: { fields: fsFields(v) } };
  }
  return out;
}
function httpRes(code, obj) {
  return { getResponseCode: () => code, getContentText: () => JSON.stringify(obj) };
}
const sandbox = {
  console,
  PropertiesService: {
    getScriptProperties: () => ({
      getProperty: (k) => (k in propsStore ? propsStore[k] : null),
      setProperty: (k, v) => { propsStore[k] = v; },
      deleteProperty: (k) => { delete propsStore[k]; }
    })
  },
  CacheService: {
    getScriptCache: () => ({
      get: (k) => (k in cacheStore ? cacheStore[k] : null),
      put: (k, v) => { cacheStore[k] = v; }
    })
  },
  LockService: {
    getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} })
  },
  ScriptApp: { getOAuthToken: () => 'mock-oauth' },
  ContentService: {
    createTextOutput: (text) => ({
      text, setMimeType() { return this; }
    }),
    MimeType: { JSON: 'JSON' }
  },
  Utilities: {
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    Charset: { UTF_8: 'UTF-8' },
    computeDigest: (algo, text) =>
      Array.from(crypto.createHash('sha256').update(String(text), 'utf8').digest()),
    computeHmacSha256Signature: (value, key) =>
      Array.from(crypto.createHmac('sha256', String(key)).update(String(value), 'utf8').digest()),
    base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
    getUuid: () => crypto.randomUUID()
  },
  UrlFetchApp: {
    fetch: (url, opts) => {
      opts = opts || {};
      if (url.includes('identitytoolkit')) {
        const { idToken } = JSON.parse(opts.payload);
        const uid = idToken.replace(/^tok-/, '');
        if (!USERS[uid]) return httpRes(400, { error: 'bad' });
        return httpRes(200, { users: [{ localId: uid, emailVerified: true }] });
      }
      if (url.endsWith(':batchGet')) {
        const { documents } = JSON.parse(opts.payload);
        const entries = documents.map((name) => {
          const id = name.split('/').pop();
          return ATTEMPTS[id]
            ? { found: { name, fields: fsFields(ATTEMPTS[id]) } }
            : { missing: name };
        });
        return httpRes(200, entries);
      }
      const m = url.match(/\/documents\/(.+)$/);
      const docPath = m ? decodeURIComponent(m[1]) : '';
      if (docPath.startsWith('users/')) {
        const uid = docPath.slice(6);
        return USERS[uid]
          ? httpRes(200, { fields: fsFields(USERS[uid]) })
          : httpRes(404, {});
      }
      if (docPath === 'cbtExams/exam1') {
        return httpRes(200, { fields: fsFields(examOverride || EXAM) });
      }
      return httpRes(404, {});
    }
  }
};
vm.createContext(sandbox);
const codeGs = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');
vm.runInContext(codeGs, sandbox);

let nonceSeq = 0;
function post(payload) {
  const res = sandbox.doPost({ postData: { contents: JSON.stringify(payload) } });
  return JSON.parse(res.text);
}
function verifyReq(overrides) {
  return Object.assign({
    action: 'verifyScores',
    idToken: 'tok-teacher1',
    examId: 'exam1',
    nonce: 'nonce-' + (++nonceSeq) + '-abcdefghij',
    pointsByQid: { q1: 10, q2: 10, q3: 10 },
    scores: [{
      studentUid: 'studentA', attemptNo: 1, score: 25, maxScore: 30,
      perQuestion: { q1: 10, q2: 10, q3: 5 }, status: 'final'
    }]
  }, overrides || {});
}

console.log('[GAS verifyScores]');
const good = post(verifyReq());
check('正規の採点を通しトークンを返す', good.ok === true && good.tokens.length === 1 &&
  /^v1\.\d+\./.test(good.tokens[0].token), good);
check('HMACシークレットが自動生成され応答に含まれない',
  !!propsStore.SCORING_HMAC_SECRET && !JSON.stringify(good).includes(propsStore.SCORING_HMAC_SECRET));

let r = post(verifyReq({ scores: [{ studentUid: 'studentA', attemptNo: 1, score: 31, maxScore: 30, perQuestion: { q1: 10, q2: 10, q3: 11 } }] }));
check('点数が満点超過を拒否', r.ok === false && r.detail === 'score_out_of_range', r);

r = post(verifyReq({ scores: [{ studentUid: 'studentA', attemptNo: 1, score: 20, maxScore: 30, perQuestion: { q1: 10, q2: 10, q3: 5 } }] }));
check('設問別合計と点数の不一致を拒否', r.ok === false && r.detail === 'sum_mismatch', r);

r = post(verifyReq({ scores: [{ studentUid: 'studentA', attemptNo: 1, score: 25, maxScore: 30, perQuestion: { q1: 15, q2: 10, q3: 0 } }] }));
check('設問別得点が配点超過を拒否', r.ok === false && r.detail === 'per_question_out_of_range', r);

// 合計・設問数の検証自体は、保存分が無い旧試験（従来フォールバック）で確認する。
// 保存分がある試験では下の points_mismatch が先に効く。
r = withExam({ pointsByQid: undefined }, () =>
  post(verifyReq({ pointsByQid: { q1: 20, q2: 20, q3: 20 } })));
check('配点合計が試験の満点と不一致を拒否（保存分なし）',
  r.ok === false && r.detail === 'total_points_mismatch', r);

r = withExam({ pointsByQid: undefined }, () =>
  post(verifyReq({ pointsByQid: { q1: 15, q2: 15 } })));
check('設問数が試験と不一致を拒否（保存分なし）',
  r.ok === false && r.detail === 'question_count_mismatch', r);

r = post(verifyReq({ scores: [{ studentUid: 'studentC', attemptNo: 1, score: 10, maxScore: 30, perQuestion: { q1: 10, q2: 0, q3: 0 } }] }));
check('受験記録が無い生徒を拒否', r.ok === false && r.reason === 'attempt_not_found', r);

r = post(verifyReq({ scores: [{ studentUid: 'studentB', attemptNo: 1, score: 10, maxScore: 30, perQuestion: { q1: 10, q2: 0, q3: 0 } }] }));
check('未提出の受験を拒否', r.ok === false && r.reason === 'attempt_not_submitted', r);

r = post(verifyReq({ idToken: 'tok-teacher2' }));
check('作成者でない先生を拒否', r.ok === false && r.reason === 'forbidden', r);

r = post(verifyReq({ idToken: 'tok-otherSchoolAdmin' }));
check('他校の学校管理者を拒否', r.ok === false && r.reason === 'forbidden', r);

r = post(verifyReq({ idToken: 'tok-student1' }));
check('生徒ロールを拒否', r.ok === false && r.reason === 'forbidden', r);

r = post(verifyReq({ idToken: 'tok-schoolAdmin1' }));
check('自校の学校管理者は通る', r.ok === true, r);

r = post(verifyReq({ idToken: 'tok-nobody' }));
check('不正なIDトークンを拒否', r.ok === false && r.reason === 'auth_lookup_400', r);

const replayReq = verifyReq();
post(replayReq);
r = post(replayReq);
check('同一nonceのリプレイを拒否', r.ok === false && r.reason === 'replay', r);

console.log('[GAS pointsByQid 保存分との完全一致]');
// 攻撃: 合計30・設問数3は保ったまま配点を付け替えて満点を取る申告。
// 保存分 {q1:10,q2:10,q3:10} がある試験では拒否されなければならない。
r = post(verifyReq({
  pointsByQid: { q1: 28, q2: 1, q3: 1 },
  scores: [{ studentUid: 'studentA', attemptNo: 1, score: 30, maxScore: 30,
    perQuestion: { q1: 28, q2: 1, q3: 1 } }]
}));
check('【攻撃】配点付け替え申告（合計・設問数一致）を拒否',
  r.ok === false && r.reason === 'invalid_scores' && r.detail === 'points_mismatch', r);

r = post(verifyReq({
  pointsByQid: { q1: 10, q2: 10, q4: 10 },
  scores: [{ studentUid: 'studentA', attemptNo: 1, score: 30, maxScore: 30,
    perQuestion: { q1: 10, q2: 10, q4: 10 } }]
}));
check('【攻撃】qidすり替え申告を拒否',
  r.ok === false && r.detail === 'points_mismatch', r);

r = post(verifyReq({
  pointsByQid: { q1: 10, q2: 10, q3: 5, q4: 5 },
  scores: [{ studentUid: 'studentA', attemptNo: 1, score: 30, maxScore: 30,
    perQuestion: { q1: 10, q2: 10, q3: 5, q4: 5 } }]
}));
check('【攻撃】qid追加申告を拒否',
  r.ok === false && r.detail === 'points_mismatch', r);

r = post(verifyReq({ pointsByQid: { q3: 10, q1: 10, q2: 10 } }));
check('保存分と完全一致（キー順違い）は通り pointsSource=server',
  r.ok === true && r.pointsSource === 'server', r);

// 小数配点: 保存分と一致すれば通り、0.01ずれた申告は拒否（Workerと同じ許容幅）。
r = withExam({ pointsByQid: { q1: 10.5, q2: 9.5, q3: 10 } }, () =>
  post(verifyReq({
    pointsByQid: { q1: 10.5, q2: 9.5, q3: 10 },
    scores: [{ studentUid: 'studentA', attemptNo: 1, score: 25, maxScore: 30,
      perQuestion: { q1: 10.5, q2: 9.5, q3: 5 } }]
  })));
check('小数配点の完全一致は通る', r.ok === true && r.pointsSource === 'server', r);

r = withExam({ pointsByQid: { q1: 10.5, q2: 9.5, q3: 10 } }, () =>
  post(verifyReq({
    pointsByQid: { q1: 10.51, q2: 9.49, q3: 10 },
    scores: [{ studentUid: 'studentA', attemptNo: 1, score: 25, maxScore: 30,
      perQuestion: { q1: 10.51, q2: 9.49, q3: 5 } }]
  })));
check('小数配点が0.01ずれた申告を拒否',
  r.ok === false && r.detail === 'points_mismatch', r);

// 保存分があるが不正な場合は、申告が正しく見えても常時拒否（strict設定によらない）。
const invalidSavedCases = [
  ['配点0を含む', { q1: 0, q2: 10, q3: 20 }],
  ['配点が100超', { q1: 101, q2: 10, q3: 10 }],
  ['空マップ', {}],
  ['不正なqid', { 'bad qid': 10, q2: 10, q3: 10 }],
  ['マップでない（文字列）', 'broken'],
  ['null値', null]
];
for (const strictVal of [undefined, 'false', 'true']) {
  if (strictVal === undefined) delete propsStore.POINTS_FALLBACK_STRICT;
  else propsStore.POINTS_FALLBACK_STRICT = strictVal;
  for (const [label, saved] of invalidSavedCases) {
    r = withExam({ pointsByQid: saved }, () => post(verifyReq()));
    check('不正な保存分を常時拒否: ' + label +
      ' (POINTS_FALLBACK_STRICT=' + String(strictVal) + ')',
      r.ok === false && r.detail === 'points_invalid', r);
  }
}
delete propsStore.POINTS_FALLBACK_STRICT;

// 保存分が無い旧試験: 既定はWorkerと揃えて従来フォールバック（合計・設問数検証のみ）。
// POINTS_FALLBACK_STRICT=true（および想定外の値）で points_missing 拒否に切り替わる。
r = withExam({ pointsByQid: undefined }, () => post(verifyReq({
  pointsByQid: { q1: 28, q2: 1, q3: 1 },
  scores: [{ studentUid: 'studentA', attemptNo: 1, score: 30, maxScore: 30,
    perQuestion: { q1: 28, q2: 1, q3: 1 } }]
})));
check('保存分なし・既定（未設定）は従来フォールバックで通る pointsSource=client_legacy',
  r.ok === true && r.pointsSource === 'client_legacy', r);

for (const [strictVal, expectOk] of [['', true], ['false', true], ['true', false], ['yes', false]]) {
  propsStore.POINTS_FALLBACK_STRICT = strictVal;
  r = withExam({ pointsByQid: undefined }, () => post(verifyReq()));
  check('保存分なし・POINTS_FALLBACK_STRICT=' + JSON.stringify(strictVal) +
    (expectOk ? ' は通る' : ' は points_missing で拒否（想定外の値はfail-closed）'),
    expectOk
      ? (r.ok === true && r.pointsSource === 'client_legacy')
      : (r.ok === false && r.detail === 'points_missing'), r);
}
delete propsStore.POINTS_FALLBACK_STRICT;

// strict有効時も、保存分と完全一致する正常系は通る。
propsStore.POINTS_FALLBACK_STRICT = 'true';
r = post(verifyReq());
check('strict有効時も保存分と完全一致する正常系は通る',
  r.ok === true && r.pointsSource === 'server', r);
delete propsStore.POINTS_FALLBACK_STRICT;

// 単体: Worker版 resolvePoints/serverPointsState/pointsFallbackStrict と同等の判定。
check('serverPointsState: フィールド無しは missing',
  sandbox.serverPointsState({}).state === 'missing');
check('serverPointsState: nullValue は invalid',
  sandbox.serverPointsState({ pointsByQid: { nullValue: null } }).state === 'invalid');
const manyFields = {};
for (let i = 0; i < 101; i++) manyFields['q' + i] = { integerValue: '1' };
check('serverPointsState: 101件は invalid',
  sandbox.serverPointsState({ pointsByQid: { mapValue: { fields: manyFields } } }).state === 'invalid');
check('resolvePoints: 欠落+strict は points_missing',
  sandbox.resolvePoints({}, { q1: 5 }, { strict: true }).error === 'points_missing');
check('resolvePoints: 欠落+非strict は client_legacy',
  sandbox.resolvePoints({}, { q1: 5 }, { strict: false }).source === 'client_legacy');
const strictOf = (v) => sandbox.pointsFallbackStrict({
  getProperty: (k) => (k === 'POINTS_FALLBACK_STRICT' ? v : null)
});
check('pointsFallbackStrict: 未設定/空/false=非strict、true/想定外=strict',
  strictOf(null) === false && strictOf('') === false && strictOf('false') === false &&
  strictOf('true') === true && strictOf('yes') === true);

console.log('[GAS verifyToken]');
const token = good.tokens[0].token;
function tokenReq(overrides) {
  return Object.assign({
    action: 'verifyToken', idToken: 'tok-teacher1', examId: 'exam1',
    studentUid: 'studentA', attemptNo: 1, score: 25, maxScore: 30,
    perQuestion: { q1: 10, q2: 10, q3: 5 }, gradedBy: 'teacher1', token
  }, overrides || {});
}
r = post(tokenReq());
check('正規トークンを受理', r.ok === true && r.signatureValid === true && r.expired === false, r);

r = post(tokenReq({ score: 30, perQuestion: { q1: 10, q2: 10, q3: 10 } }));
check('点数を改竄したトークンを拒否', r.ok === false && r.signatureValid === false, r);

const tampered = token.slice(0, -2) + (token.endsWith('A') ? 'B' : 'A') + token.slice(-1);
r = post(tokenReq({ token: tampered }));
check('署名を改竄したトークンを拒否', r.ok === false && r.signatureValid === false, r);

const expiredToken = sandbox.signScoreToken(propsStore.SCORING_HMAC_SECRET, {
  examId: 'exam1', studentUid: 'studentA', attemptNo: 1, score: 25, maxScore: 30,
  perQuestion: { q1: 10, q2: 10, q3: 5 }, gradedBy: 'teacher1',
  exp: Date.now() - 1000, nonce: 'nonce-expired-abcdefghij'
});
r = post(tokenReq({ token: expiredToken }));
check('期限切れトークンを拒否 (署名自体は正当と区別)',
  r.ok === false && r.signatureValid === true && r.expired === true, r);

sandbox.rotateScoringSecret();
r = post(tokenReq());
check('ローテーション後も旧トークンは監査検証可能', r.signatureValid === true, r);
r = post(verifyReq());
check('ローテーション後の新規発行も通る', r.ok === true, r);

propsStore.SCORING_ENABLED = 'false';
r = post(verifyReq());
check('キルスイッチで全拒否', r.ok === false && r.reason === 'disabled', r);
delete propsStore.SCORING_ENABLED;

console.log('[client cbt-scoring-verify]');
global.window = {};
global.auth = { currentUser: { getIdToken: async () => 'tok-teacher1' } };
let fetchImpl = async () => ({ ok: true, json: async () => ({ ok: true, exp: 123, tokens: [{ studentUid: 'studentA', token: 'v1.123.n.sig' }] }) });
global.fetch = (...args) => fetchImpl(...args);
const client = require(path.join(__dirname, '..', '..', '..', 'js', 'cbt-scoring-verify.js'));
const exam = { id: 'exam1', questions: [{ qid: 'q1', points: 10 }, { qid: 'q2', points: 10 }, { qid: 'q3', points: 10 }] };
const scores = [{ studentUid: 'studentA', attemptNo: 1, score: 25, maxScore: 30, perQuestion: { q1: 10, q2: 10, q3: 5 } }];

(async () => {
  check('未設定は required（Worker必須が既定）', client.resolveMode() === 'required');
  let v = await client.verifyScores(exam, scores);
  check('required 既定で検証してトークン取得',
    v.mode === 'required' && v.verified === true && v.tokensByUid.studentA === 'v1.123.n.sig', v);

  global.window.CBT_SCORING_VERIFY_CONFIG = { gasUrl: 'https://example.invalid/exec', requireServerVerify: false };
  check('URL設定のみは optional', client.resolveMode() === 'optional');
  v = await client.verifyScores(exam, scores);
  check('optional 成功でトークン取得', v.verified === true && v.tokensByUid.studentA === 'v1.123.n.sig', v);
  const attached = client.attachTokens(scores, v);
  check('attachTokens が verifyToken/verifyExp を付ける',
    attached[0].verifyToken === 'v1.123.n.sig' && attached[0].verifyExp === 123 &&
    scores[0].verifyToken === undefined, attached);

  fetchImpl = async () => ({ ok: true, json: async () => ({ ok: false, reason: 'invalid_scores' }) });
  v = await client.verifyScores(exam, scores);
  check('optional 失敗は warning 付きで保存続行', v.verified === false && !!v.warning, v);

  global.window.CBT_SCORING_VERIFY_CONFIG = { gasUrl: 'https://example.invalid/exec', requireServerVerify: true };
  check('必須設定は required', client.resolveMode() === 'required');
  let rejected = false;
  try { await client.verifyScores(exam, scores); } catch (e) { rejected = true; }
  check('required 失敗は reject (保存を止める)', rejected);

  global.window.CBT_SCORING_VERIFY_CONFIG = { gasUrl: '', requireServerVerify: true };
  rejected = false;
  try { await client.verifyScores(exam, scores); } catch (e) { rejected = true; }
  check('required だが URL 未設定は無検証に落ちず reject', rejected);

  console.log('\n結果: ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
