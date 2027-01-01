// 署名を検証できない場合は受け付けない。
var FIRESTORE_PROJECT_ID = 'gakuboard';
var GLOBAL_LIMIT_PER_MIN = 600;
var AUTH_UID_LIMIT_PER_MIN = 60;
var MAX_PAYLOAD_CHARS = 1000000;
var MAX_SCORES_PER_REQUEST = 100;
var MAX_QUESTIONS = 100;
var TOKEN_TTL_MS = 10 * 60 * 1000;
var NONCE_TTL_SEC = 600;
var STAFF_ROLES = ['teacher', 'school_admin', 'tenant_admin', 'super_admin'];
var SCORE_STATUSES = ['auto', 'manual_pending', 'final'];

function doGet() {
  return jsonResponse({ ok: true, service: 'gakuboard-cbt-scoring-verify' });
}

function doPost(e) {
  var raw = (e && e.postData && e.postData.contents) || '{}';
  if (typeof raw !== 'string' || raw.length > MAX_PAYLOAD_CHARS) {
    return jsonResponse({ ok: false, reason: 'bad_request' });
  }
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('SCORING_ENABLED') === 'false') {
    return jsonResponse({ ok: false, reason: 'disabled' });
  }
  if (!checkRate('pre', GLOBAL_LIMIT_PER_MIN)) {
    return jsonResponse({ ok: false, reason: 'busy' });
  }
  var payload = parseJson(raw);
  if (!payload || typeof payload !== 'object') {
    return jsonResponse({ ok: false, reason: 'bad_request' });
  }
  var invalid = validatePayload(payload);
  if (invalid) {
    return jsonResponse({ ok: false, reason: 'bad_request', detail: invalid });
  }

  var auth = authenticate(payload.idToken, props);
  if (!auth.ok) return jsonResponse(auth.response);
  if (!checkRate('uid:' + auth.uid, AUTH_UID_LIMIT_PER_MIN)) {
    return jsonResponse({ ok: false, reason: 'busy' });
  }

  if (payload.action === 'verifyScores') return handleVerifyScores(payload, auth, props);
  if (payload.action === 'verifyToken') return handleVerifyToken(payload, auth, props);
  return jsonResponse({ ok: false, reason: 'bad_request' });
}


function isValidId(v) {
  return typeof v === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(v) &&
    v.indexOf('..') === -1 && v.charAt(0) !== '.' && v.charAt(v.length - 1) !== '.';
}

function isFiniteNumber(v) {
  return typeof v === 'number' && isFinite(v);
}

function validatePayload(p) {
  if (p.action !== 'verifyScores' && p.action !== 'verifyToken') return 'action';
  if (typeof p.idToken !== 'string' || !p.idToken || p.idToken.length > 8192) return 'idToken';
  if (!isValidId(p.examId)) return 'examId';
  if (p.action === 'verifyScores') {
    if (typeof p.nonce !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(p.nonce)) return 'nonce';
    if (!p.pointsByQid || typeof p.pointsByQid !== 'object' || Array.isArray(p.pointsByQid)) {
      return 'pointsByQid';
    }
    var qids = Object.keys(p.pointsByQid);
    if (!qids.length || qids.length > MAX_QUESTIONS) return 'pointsByQid.size';
    for (var i = 0; i < qids.length; i++) {
      if (!isValidId(qids[i])) return 'pointsByQid.qid';
      var pts = p.pointsByQid[qids[i]];
      if (!isFiniteNumber(pts) || pts < 1 || pts > 100) return 'pointsByQid.value';
    }
    if (!Array.isArray(p.scores) || !p.scores.length ||
        p.scores.length > MAX_SCORES_PER_REQUEST) return 'scores';
    for (var j = 0; j < p.scores.length; j++) {
      var s = p.scores[j];
      if (!s || typeof s !== 'object') return 'scores.item';
      if (!isValidId(s.studentUid)) return 'scores.studentUid';
      if (!Number.isInteger(s.attemptNo) || s.attemptNo < 1 || s.attemptNo > 20) {
        return 'scores.attemptNo';
      }
      if (!isFiniteNumber(s.score) || !isFiniteNumber(s.maxScore)) return 'scores.number';
      if (s.status !== undefined && SCORE_STATUSES.indexOf(s.status) === -1) return 'scores.status';
      if (!s.perQuestion || typeof s.perQuestion !== 'object' || Array.isArray(s.perQuestion)) {
        return 'scores.perQuestion';
      }
      if (Object.keys(s.perQuestion).length > MAX_QUESTIONS) return 'scores.perQuestion.size';
    }
  } else {
    if (!isValidId(p.studentUid)) return 'studentUid';
    if (!Number.isInteger(p.attemptNo) || p.attemptNo < 1 || p.attemptNo > 20) return 'attemptNo';
    if (!isFiniteNumber(p.score) || !isFiniteNumber(p.maxScore)) return 'number';
    if (!isValidId(p.gradedBy)) return 'gradedBy';
    if (!p.perQuestion || typeof p.perQuestion !== 'object' || Array.isArray(p.perQuestion)) {
      return 'perQuestion';
    }
    if (typeof p.token !== 'string' || p.token.length > 512) return 'token';
  }
  return null;
}


function authFailure(reason) {
  return { ok: false, response: { ok: false, reason: reason } };
}

function authenticate(idToken, props) {
  var apiKey = props.getProperty('FIREBASE_WEB_API_KEY');
  if (!apiKey) {
    return authFailure('unavailable_no_key');
  }
  var res;
  try {
    res = UrlFetchApp.fetch(
      'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' +
        encodeURIComponent(apiKey),
      {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({ idToken: idToken }),
        muteHttpExceptions: true
      });
  } catch (err) {
    return authFailure('unavailable_lookup_fetch');
  }
  if (res.getResponseCode() !== 200) return authFailure('auth_lookup_' + res.getResponseCode());
  var data = parseJson(res.getContentText());
  if (!data || !data.users || !data.users.length) return authFailure('auth');
  var account = data.users[0];
  if (account.disabled === true) return authFailure('auth');
  var uid = account.localId;
  if (!isValidId(uid)) return authFailure('auth');

  var oauthToken;
  try {
    oauthToken = ScriptApp.getOAuthToken();
  } catch (err) {
    return authFailure('unavailable_oauth');
  }
  if (!oauthToken) return authFailure('unavailable_oauth_empty');

  var profile = firestoreGetDocument('users/' + encodeURIComponent(uid), oauthToken);
  if (profile.status !== 'ok') {
    return authFailure(profile.status === 'not_found' ? 'auth' : 'unavailable_profile_' + profile.status);
  }
  var f = profile.fields;
  if ((f.locked && f.locked.booleanValue === true) ||
      (f.suspended && f.suspended.booleanValue === true)) {
    return authFailure('auth');
  }
  var role = firestoreStringField(f, 'role');
  if (STAFF_ROLES.indexOf(role) === -1) return authFailure('forbidden');
  if (role !== 'teacher' && account.emailVerified !== true) {
    return authFailure('email_unverified');
  }
  var aff0 = affiliation0Fields(f);
  return {
    ok: true,
    uid: uid,
    role: role,
    tenantId: firestoreStringField(f, 'tenantId') ||
      (aff0 ? firestoreStringField(aff0, 'tenantId') : null),
    schoolId: firestoreStringField(f, 'schoolId') ||
      (aff0 ? firestoreStringField(aff0, 'schoolId') : null),
    oauthToken: oauthToken
  };
}

function isExamStaff(auth, examFields) {
  if (auth.role === 'super_admin') return true;
  var tenantId = firestoreStringField(examFields, 'tenantId');
  var schoolId = firestoreStringField(examFields, 'schoolId');
  if (auth.role === 'teacher') {
    return firestoreStringField(examFields, 'createdBy') === auth.uid &&
      auth.tenantId === tenantId && auth.schoolId === schoolId;
  }
  if (auth.role === 'school_admin') {
    return auth.tenantId === tenantId && auth.schoolId === schoolId;
  }
  if (auth.role === 'tenant_admin') {
    return firestoreStringField(examFields, 'scopeType') === 'tenant' &&
      auth.tenantId === tenantId;
  }
  return false;
}


function round2(v) {
  return Math.round(v * 100) / 100;
}

// 配点内訳は試験ドキュメント保存分を正とする。保存分があればクライアント申告と
// 完全一致を要求し、検証も保存分で行う。
// 保存分が「無い」旧試験は、補完が終わるまでクライアント申告を合計・設問数検証のみで
// 受ける従来動作を既定とする。非常時経路だけを先に厳格化すると、通常経路で通る
// 旧試験の採点が非常時にだけ止まり、フォールバックの目的（通常経路の障害時に
// 採点を継続すること）を損なうため、既定は通常経路と揃える。補完の完了を確認したら
// Script Property POINTS_FALLBACK_STRICT="true" で両経路同時に拒否へ切り替える。
// 未設定/空/"false"=従来動作、それ以外の値は設定ミスとして厳格側に倒す（fail-closed）。
// 保存分が「あるが不正」（範囲外・空・qid不正・型不正）は改変/破損の疑いとして常時拒否する。
function pointsFallbackStrict(props) {
  var v = props.getProperty('POINTS_FALLBACK_STRICT');
  if (v === undefined || v === null || v === '' || v === 'false') return false;
  return true;
}

function serverPointsState(examFields) {
  var raw = examFields ? examFields.pointsByQid : undefined;
  if (raw === undefined || raw === null) return { state: 'missing', points: null };
  var f = (raw && raw.mapValue) ? raw.mapValue.fields : null;
  if (!f || typeof f !== 'object' || Array.isArray(f)) {
    return { state: 'invalid', points: null };
  }
  var qids = Object.keys(f);
  if (!qids.length || qids.length > MAX_QUESTIONS) {
    return { state: 'invalid', points: null };
  }
  var out = {};
  for (var i = 0; i < qids.length; i++) {
    var n = firestoreNumberField({ x: f[qids[i]] }, 'x');
    if (!isValidId(qids[i]) || n === null || n < 1 || n > 100) {
      return { state: 'invalid', points: null };
    }
    out[qids[i]] = n;
  }
  return { state: 'ok', points: out };
}

function serverPointsByQid(examFields) {
  return serverPointsState(examFields).points;
}

function resolvePoints(examFields, clientPoints, opts) {
  var resolved = serverPointsState(examFields);
  if (resolved.state === 'invalid') return { error: 'points_invalid' };
  if (resolved.state === 'missing') {
    if (opts && opts.strict === true) return { error: 'points_missing' };
    return { points: clientPoints, source: 'client_legacy' };
  }
  var server = resolved.points;
  var sKeys = Object.keys(server).sort();
  var cKeys = Object.keys(clientPoints || {}).sort();
  if (JSON.stringify(sKeys) !== JSON.stringify(cKeys)) {
    return { error: 'points_mismatch' };
  }
  for (var i = 0; i < sKeys.length; i++) {
    if (Math.abs(round2(server[sKeys[i]]) - round2(clientPoints[sKeys[i]])) > 0.005) {
      return { error: 'points_mismatch' };
    }
  }
  return { points: server, source: 'server' };
}

function validateScoreNumbers(pointsByQid, scores, examMeta) {
  var qids = Object.keys(pointsByQid);
  if (typeof examMeta.questionCount === 'number' &&
      qids.length !== examMeta.questionCount) {
    return 'question_count_mismatch';
  }
  var total = 0;
  qids.forEach(function (qid) { total += pointsByQid[qid]; });
  total = round2(total);
  if (Math.abs(total - round2(examMeta.totalPoints)) > 0.01) {
    return 'total_points_mismatch';
  }
  var seen = {};
  for (var i = 0; i < scores.length; i++) {
    var s = scores[i];
    if (seen[s.studentUid]) return 'duplicate_student';
    seen[s.studentUid] = true;
    if (Math.abs(round2(s.maxScore) - total) > 0.01) return 'max_score_mismatch';
    if (s.score < 0 || s.score > total) return 'score_out_of_range';
    var sum = 0;
    var pqKeys = Object.keys(s.perQuestion);
    for (var j = 0; j < pqKeys.length; j++) {
      var qid = pqKeys[j];
      if (!(qid in pointsByQid)) return 'unknown_question';
      var v = s.perQuestion[qid];
      if (!isFiniteNumber(v) || v < 0 || v > pointsByQid[qid]) {
        return 'per_question_out_of_range';
      }
      sum += v;
    }
    if (Math.abs(round2(sum) - round2(s.score)) > 0.01) return 'sum_mismatch';
  }
  return null;
}

function handleVerifyScores(p, auth, props) {
  if (!consumeNonce(auth.uid, p.nonce)) {
    return jsonResponse({ ok: false, reason: 'replay' });
  }

  var exam = firestoreGetDocument(
    'cbtExams/' + encodeURIComponent(p.examId), auth.oauthToken);
  if (exam.status === 'not_found') return jsonResponse({ ok: false, reason: 'not_found' });
  if (exam.status !== 'ok') return jsonResponse({ ok: false, reason: 'unavailable' });
  if (!isExamStaff(auth, exam.fields)) {
    return jsonResponse({ ok: false, reason: 'forbidden' });
  }
  if (firestoreStringField(exam.fields, 'status') === 'draft') {
    return jsonResponse({ ok: false, reason: 'exam_draft' });
  }
  var totalPoints = firestoreNumberField(exam.fields, 'totalPoints');
  var questionCount = firestoreNumberField(exam.fields, 'questionCount');
  if (totalPoints === null || !(totalPoints > 0)) {
    return jsonResponse({ ok: false, reason: 'exam_meta_missing' });
  }

  var resolved = resolvePoints(exam.fields, p.pointsByQid, {
    strict: pointsFallbackStrict(props)
  });
  if (resolved.error) {
    return jsonResponse({ ok: false, reason: 'invalid_scores', detail: resolved.error });
  }
  var invalid = validateScoreNumbers(resolved.points, p.scores, {
    totalPoints: totalPoints,
    questionCount: questionCount
  });
  if (invalid) return jsonResponse({ ok: false, reason: 'invalid_scores', detail: invalid });

  var attempts = fetchAttempts(p.examId, p.scores, auth.oauthToken);
  if (attempts === null) return jsonResponse({ ok: false, reason: 'unavailable' });
  for (var i = 0; i < p.scores.length; i++) {
    var s = p.scores[i];
    var att = attempts[s.studentUid + '_' + s.attemptNo];
    if (!att) return jsonResponse({ ok: false, reason: 'attempt_not_found' });
    var attStatus = firestoreStringField(att, 'status');
    if (attStatus !== 'submitted' && attStatus !== 'expired') {
      return jsonResponse({ ok: false, reason: 'attempt_not_submitted' });
    }
    if (firestoreStringField(att, 'studentUid') !== s.studentUid ||
        firestoreStringField(att, 'examId') !== p.examId) {
      return jsonResponse({ ok: false, reason: 'attempt_mismatch' });
    }
  }

  var secret = ensureHmacSecret(props);
  if (!secret) return jsonResponse({ ok: false, reason: 'unavailable' });
  var exp = Date.now() + TOKEN_TTL_MS;
  var tokens = p.scores.map(function (score) {
    return {
      studentUid: score.studentUid,
      token: signScoreToken(secret, {
        examId: p.examId,
        studentUid: score.studentUid,
        attemptNo: score.attemptNo,
        score: score.score,
        maxScore: score.maxScore,
        perQuestion: score.perQuestion,
        gradedBy: auth.uid,
        exp: exp,
        nonce: p.nonce
      })
    };
  });
  console.log('cbt-scoring verify ok exam=' + p.examId + ' count=' + tokens.length +
    ' pointsSource=' + resolved.source);
  return jsonResponse({ ok: true, exp: exp, tokens: tokens, pointsSource: resolved.source });
}

function handleVerifyToken(p, auth, props) {
  var exam = firestoreGetDocument(
    'cbtExams/' + encodeURIComponent(p.examId), auth.oauthToken);
  if (exam.status === 'not_found') return jsonResponse({ ok: false, reason: 'not_found' });
  if (exam.status !== 'ok') return jsonResponse({ ok: false, reason: 'unavailable' });
  if (!isExamStaff(auth, exam.fields)) {
    return jsonResponse({ ok: false, reason: 'forbidden' });
  }
  var result = verifyScoreToken(props, p.token, {
    examId: p.examId,
    studentUid: p.studentUid,
    attemptNo: p.attemptNo,
    score: p.score,
    maxScore: p.maxScore,
    perQuestion: p.perQuestion,
    gradedBy: p.gradedBy
  });
  return jsonResponse({
    ok: result.signatureValid && !result.expired,
    signatureValid: result.signatureValid,
    expired: result.expired
  });
}


function perQuestionHash(perQuestion) {
  var canonical = Object.keys(perQuestion).sort().map(function (qid) {
    return qid + '=' + Number(perQuestion[qid]).toFixed(2);
  }).join(',');
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, canonical, Utilities.Charset.UTF_8);
  return base64UrlEncode(digest);
}

function tokenCanonical(c) {
  return ['v1', c.examId, c.studentUid, String(c.attemptNo),
    Number(c.score).toFixed(2), Number(c.maxScore).toFixed(2),
    perQuestionHash(c.perQuestion), c.gradedBy,
    String(c.exp), c.nonce].join('|');
}

function signScoreToken(secret, c) {
  var sig = Utilities.computeHmacSha256Signature(tokenCanonical(c), secret);
  return 'v1.' + c.exp + '.' + c.nonce + '.' + base64UrlEncode(sig);
}

function verifyScoreToken(props, token, c) {
  var parts = String(token || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    return { signatureValid: false, expired: true };
  }
  var exp = parseInt(parts[1], 10);
  var nonce = parts[2];
  if (!exp || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) {
    return { signatureValid: false, expired: true };
  }
  var full = {
    examId: c.examId, studentUid: c.studentUid, attemptNo: c.attemptNo,
    score: c.score, maxScore: c.maxScore, perQuestion: c.perQuestion,
    gradedBy: c.gradedBy, exp: exp, nonce: nonce
  };
  var secrets = [props.getProperty('SCORING_HMAC_SECRET'),
                 props.getProperty('SCORING_HMAC_SECRET_PREV')];
  var valid = false;
  for (var i = 0; i < secrets.length; i++) {
    if (!secrets[i]) continue;
    var expected = signScoreToken(secrets[i], full);
    if (timingSafeEqualStr(expected, token)) { valid = true; break; }
  }
  return { signatureValid: valid, expired: !(exp > Date.now()) };
}

function ensureHmacSecret(props) {
  var secret = props.getProperty('SCORING_HMAC_SECRET');
  if (secret) return secret;
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(5000);
  } catch (err) {
    return null;
  }
  try {
    secret = props.getProperty('SCORING_HMAC_SECRET');
    if (!secret) {
      var digest = Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256,
        Utilities.getUuid() + Utilities.getUuid() +
          Utilities.getUuid() + Utilities.getUuid(),
        Utilities.Charset.UTF_8);
      secret = Utilities.base64Encode(digest);
      props.setProperty('SCORING_HMAC_SECRET', secret);
    }
    return secret;
  } finally {
    lock.releaseLock();
  }
}

function rotateScoringSecret() {
  var props = PropertiesService.getScriptProperties();
  var current = props.getProperty('SCORING_HMAC_SECRET');
  if (current) props.setProperty('SCORING_HMAC_SECRET_PREV', current);
  props.deleteProperty('SCORING_HMAC_SECRET');
  ensureHmacSecret(props);
  console.log('cbt-scoring: HMAC secret rotated');
}


function consumeNonce(uid, nonce) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(3000);
  } catch (err) {
    return false;
  }
  try {
    var cache = CacheService.getScriptCache();
    var digest = Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256, uid + ':' + nonce, Utilities.Charset.UTF_8);
    var key = 'cs:nonce:' + base64UrlEncode(digest);
    if (cache.get(key)) return false;
    cache.put(key, '1', NONCE_TTL_SEC);
    return true;
  } catch (err) {
    return false;
  } finally {
    lock.releaseLock();
  }
}

function checkRate(bucket, limitPerMin) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(3000);
  } catch (err) {
    return false;
  }
  try {
    var cache = CacheService.getScriptCache();
    var key = 'cs:rate:' + bucket + ':' + Math.floor(Date.now() / 60000);
    var count = parseInt(cache.get(key) || '0', 10);
    if (count >= limitPerMin) return false;
    cache.put(key, String(count + 1), 120);
    return true;
  } catch (err) {
    return false;
  } finally {
    lock.releaseLock();
  }
}


function firestoreDocumentsUrl() {
  return 'https://firestore.googleapis.com/v1/projects/' + FIRESTORE_PROJECT_ID +
    '/databases/(default)/documents';
}

function firestoreGetDocument(path, token) {
  var res;
  try {
    res = UrlFetchApp.fetch(firestoreDocumentsUrl() + '/' + path, {
      method: 'get',
      headers: { 'Authorization': 'Bearer ' + token, 'x-goog-user-project': FIRESTORE_PROJECT_ID },
      muteHttpExceptions: true
    });
  } catch (err) {
    return { status: 'error' };
  }
  var code = res.getResponseCode();
  if (code === 404) return { status: 'not_found' };
  if (code !== 200) {
    console.error('cbt-scoring firestore get failed: HTTP ' + code);
    return { status: 'error_' + code };
  }
  var data = parseJson(res.getContentText());
  if (!data || !data.fields) return { status: 'error' };
  return { status: 'ok', fields: data.fields };
}

function fetchAttempts(examId, scores, token) {
  var prefix = 'projects/' + FIRESTORE_PROJECT_ID +
    '/databases/(default)/documents/cbtAttempts/';
  var names = scores.map(function (s) {
    return prefix + examId + '_' + s.studentUid + '_' + s.attemptNo;
  });
  var res;
  try {
    res = UrlFetchApp.fetch(firestoreDocumentsUrl() + ':batchGet', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'Authorization': 'Bearer ' + token, 'x-goog-user-project': FIRESTORE_PROJECT_ID },
      payload: JSON.stringify({ documents: names }),
      muteHttpExceptions: true
    });
  } catch (err) {
    return null;
  }
  if (res.getResponseCode() !== 200) {
    console.error('cbt-scoring firestore batchGet failed: HTTP ' + res.getResponseCode());
    return null;
  }
  var data = parseJson(res.getContentText());
  if (!Array.isArray(data)) return null;
  var out = {};
  data.forEach(function (entry) {
    if (entry && entry.found && entry.found.fields && entry.found.name) {
      var docId = entry.found.name.split('/').pop();
      var rest = docId.slice(examId.length + 1);
      out[rest] = entry.found.fields;
    }
  });
  return out;
}

function firestoreStringField(fields, name) {
  if (!fields || !fields[name]) return null;
  var value = fields[name].stringValue;
  return typeof value === 'string' ? value : null;
}

function firestoreNumberField(fields, name) {
  if (!fields || !fields[name]) return null;
  var f = fields[name];
  if (typeof f.doubleValue === 'number') return f.doubleValue;
  if (typeof f.integerValue === 'string') {
    var n = parseInt(f.integerValue, 10);
    return isNaN(n) ? null : n;
  }
  if (typeof f.integerValue === 'number') return f.integerValue;
  return null;
}

function affiliation0Fields(fields) {
  try {
    var values = fields.affiliations.arrayValue.values || [];
    if (values.length && values[0].mapValue && values[0].mapValue.fields) {
      return values[0].mapValue.fields;
    }
  } catch (err) { }
  return null;
}


function base64UrlEncode(bytes) {
  return Utilities.base64Encode(bytes)
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  var diff = a.length ^ b.length;
  var len = Math.max(a.length, b.length);
  for (var i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i % Math.max(1, a.length)) || 0) ^
            (b.charCodeAt(i % Math.max(1, b.length)) || 0);
  }
  return diff === 0;
}

function parseJson(text) {
  if (!text || typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
