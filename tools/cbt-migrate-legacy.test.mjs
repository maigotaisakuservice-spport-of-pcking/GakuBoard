// 旧形式試験移行（migrateLegacyExam/migrateLegacyExams）のガード単体テスト。
// 実行: node --test tools/cbt-migrate-legacy.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

class FakeDb {
  constructor() {
    this.store = new Map();
    this.writes = 0;
    this.failCommit = false;
  }
  seed(path, data) { this.store.set(path, clone(data)); }
  get(path) { return clone(this.store.get(path)); }
  collection(name) { return new FakeCollection(this, name); }
  batch() {
    const db = this;
    const ops = [];
    return {
      set(ref, data) { ops.push(['set', ref.path, data]); },
      update(ref, data) { ops.push(['update', ref.path, data]); },
      delete(ref) { ops.push(['delete', ref.path, null]); },
      commit() {
        if (db.failCommit) return Promise.reject(new Error('commit failed'));
        ops.forEach(([op, path, data]) => {
          db.writes++;
          if (op === 'set') db.store.set(path, clone(data));
          else if (op === 'update') db.store.set(path, { ...db.store.get(path), ...clone(data) });
          else db.store.delete(path);
        });
        return Promise.resolve();
      },
    };
  }
  runTransaction(fn) {
    const db = this;
    const tx = {
      get(ref) { return ref.get(); },
      update(ref, data) { db.writes++; db.store.set(ref.path, { ...db.store.get(ref.path), ...clone(data) }); },
      set(ref, data) { db.writes++; db.store.set(ref.path, clone(data)); },
    };
    return fn(tx);
  }
}

class FakeCollection {
  constructor(db, path, filters = [], limitN = null) {
    this.db = db; this.path = path; this.filters = filters; this.limitN = limitN;
  }
  doc(id) { return new FakeDoc(this.db, `${this.path}/${id}`); }
  where(field, op, value) {
    assert.equal(op, '==');
    return new FakeCollection(this.db, this.path, [...this.filters, [field, value]], this.limitN);
  }
  limit(n) { return new FakeCollection(this.db, this.path, this.filters, n); }
  get() {
    const prefix = `${this.path}/`;
    let docs = [...this.db.store.entries()]
      .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
      .filter(([, d]) => this.filters.every(([f, v]) => d[f] === v))
      .map(([p, d]) => ({
        id: p.slice(prefix.length), exists: true,
        data: () => clone(d), ref: new FakeDoc(this.db, p),
      }));
    if (this.limitN !== null) docs = docs.slice(0, this.limitN);
    return Promise.resolve({ docs, empty: docs.length === 0, size: docs.length });
  }
}

class FakeDoc {
  constructor(db, path) { this.db = db; this.path = path; this.id = path.split('/').pop(); }
  collection(name) { return new FakeCollection(this.db, `${this.path}/${name}`); }
  get() {
    const data = this.db.store.get(this.path);
    return Promise.resolve({
      id: this.id, exists: data !== undefined,
      data: () => clone(data), ref: this,
    });
  }
  set(data) { this.db.writes++; this.db.store.set(this.path, clone(data)); return Promise.resolve(); }
  update(data) {
    this.db.writes++;
    this.db.store.set(this.path, { ...this.db.store.get(this.path), ...clone(data) });
    return Promise.resolve();
  }
  delete() { this.db.writes++; this.db.store.delete(this.path); return Promise.resolve(); }
}

globalThis.db = new FakeDb();
const CbtApi = require('../js/cbt-api.js');

const teacher = { uid: 'teacher1', role: 'teacher', tenantId: 't1', schoolId: 's1', name: 'T' };
const questions = [
  { qid: 'q1', type: 'single', text: 'a', points: 6, choices: ['x', 'y'] },
  { qid: 'q2', type: 'single', text: 'b', points: 4, choices: ['x', 'y'] },
];

function setup(examOver = {}, extra = {}) {
  const db = new FakeDb();
  globalThis.db = db;
  db.seed('auditCounters/teacher1', { count: 0, gen: 0, windowStart: Date.now() });
  db.seed('auditCounters/admin1', { count: 0, gen: 0, windowStart: Date.now() });
  db.seed('cbtExams/ex1', {
    tenantId: 't1', schoolId: 's1', classIds: ['c2', 'c1', 'c1'], scopeType: 'classes',
    mode: 'exam', status: 'open', startsAt: 1000, endsAt: 2000, durationMin: 50,
    maxAttempts: 1, publishMode: 'manual', publishAt: null, showAnswers: true,
    shuffleQuestions: false, shuffleChoices: false, partialCreditMulti: false,
    questionCount: 2, totalPoints: 10, createdBy: 'teacher1',
    createdAt: 500, updatedAt: 900, schemaVersion: 1,
    title: 'enc:v2:title', description: null, authorName: null,
    questions: clone(questions), publishedAnswers: null, publishedExplanations: null,
    ...examOver,
  });
  for (const [path, data] of Object.entries(extra)) db.seed(path, data);
  return db;
}

test('生徒・作成者でない先生・他教師の学校管理者は書込前に拒否', async () => {
  let db = setup();
  await assert.rejects(CbtApi.migrateLegacyExam(
    { uid: 'student1', role: 'student', tenantId: 't1', schoolId: 's1' }, 'ex1'), /先生・管理者/);
  assert.equal(db.writes, 0);

  db = setup();
  await assert.rejects(CbtApi.migrateLegacyExam({ ...teacher, uid: 'teacher2' }, 'ex1'), /作成した先生/);
  assert.equal(db.writes, 0);

  db = setup({ questions: null, publishedAnswers: { q1: 0 }, status: 'closed' });
  await assert.rejects(CbtApi.migrateLegacyExam(
    { uid: 'admin1', role: 'school_admin', tenantId: 't1', schoolId: 's1' }, 'ex1'), /依頼/);
  assert.equal(db.writes, 0);
  assert.equal(db.get('cbtExams/ex1/published/answers'), undefined);
});

test('正常移行: content移行・本体null化・pointsByQid補完・クラス整列が原子的に行われる', async () => {
  const db = setup();
  const r = await CbtApi.migrateLegacyExam(teacher, 'ex1');
  assert.equal(r.migrated, true);
  assert.equal(r.pointsBackfilled, true);
  assert.equal(r.auditFailed, false);
  const exam = db.get('cbtExams/ex1');
  assert.equal(exam.questions, null);
  assert.deepEqual(exam.pointsByQid, { q1: 6, q2: 4 });
  assert.deepEqual(exam.classIds, ['c1', 'c2']);
  assert.deepEqual(db.get('cbtExams/ex1/content/questions').questions, questions);
  assert.ok([...db.store.keys()].some((p) => p.startsWith('auditLogs/')));
  const again = await CbtApi.migrateLegacyExam(teacher, 'ex1');
  assert.equal(again.migrated, false);
});

test('配点内訳が古い場合は問題データから修正される', async () => {
  const db = setup({ pointsByQid: { q1: 9, q2: 1 } });
  const r = await CbtApi.migrateLegacyExam(teacher, 'ex1');
  assert.equal(r.pointsCorrected, true);
  assert.deepEqual(db.get('cbtExams/ex1').pointsByQid, { q1: 6, q2: 4 });
});

test('下書きは問題数・合計点・配点内訳を補完する', async () => {
  const db = setup({ status: 'draft', questionCount: undefined, totalPoints: undefined });
  const exam0 = db.get('cbtExams/ex1');
  delete exam0.questionCount; delete exam0.totalPoints;
  db.seed('cbtExams/ex1', exam0);
  const r = await CbtApi.migrateLegacyExam(teacher, 'ex1');
  assert.equal(r.migrated, true);
  const exam = db.get('cbtExams/ex1');
  assert.equal(exam.questionCount, 2);
  assert.equal(exam.totalPoints, 10);
  assert.deepEqual(exam.pointsByQid, { q1: 6, q2: 4 });
});

test('不正な問題データ・メタ不整合は書込前に中止', async () => {
  let db = setup({ questions: [questions[0], { ...questions[1], qid: 'q1' }] });
  await assert.rejects(CbtApi.migrateLegacyExam(teacher, 'ex1'), /重複/);
  assert.equal(db.writes, 0);

  db = setup({ questions: [{ ...questions[0], points: 0 }, questions[1]] });
  await assert.rejects(CbtApi.migrateLegacyExam(teacher, 'ex1'), /配点/);
  assert.equal(db.writes, 0);

  db = setup({ questionCount: 3 });
  await assert.rejects(CbtApi.migrateLegacyExam(teacher, 'ex1'), /問題数/);
  assert.equal(db.writes, 0);

  db = setup({ totalPoints: 99 });
  await assert.rejects(CbtApi.migrateLegacyExam(teacher, 'ex1'), /合計点/);
  assert.equal(db.writes, 0);
});

test('移行先contentが異なる場合は上書きせず中止、同一なら再実行可能', async () => {
  let db = setup({}, {
    'cbtExams/ex1/content/questions': {
      questions: [{ qid: 'q9', type: 'single', text: 'z', points: 10, choices: ['x', 'y'] }],
      updatedAt: 950,
    },
  });
  await assert.rejects(CbtApi.migrateLegacyExam(teacher, 'ex1'), /異なる問題データ/);
  assert.equal(db.writes, 0);
  assert.notEqual(db.get('cbtExams/ex1').questions, null);

  db = setup({}, {
    'cbtExams/ex1/content/questions': { questions: clone(questions), updatedAt: 950 },
  });
  const r = await CbtApi.migrateLegacyExam(teacher, 'ex1');
  assert.equal(r.migrated, true);
  assert.equal(r.contentWritten, false);
  assert.equal(db.get('cbtExams/ex1/content/questions').updatedAt, 950);
});

test('公開済み正解: 既存の公開先は上書きせず本体の旧コピーだけ消す', async () => {
  const db = setup(
    { status: 'closed', publishedAnswers: { q1: 1 }, publishedExplanations: { q1: 'old' } },
    { 'cbtExams/ex1/published/answers': { answers: { q1: 0 }, explanations: {}, updatedAt: 950 } },
  );
  const r = await CbtApi.migrateLegacyExam(teacher, 'ex1');
  assert.equal(r.publishedSkipped, true);
  assert.deepEqual(db.get('cbtExams/ex1/published/answers').answers, { q1: 0 });
  assert.equal(db.get('cbtExams/ex1').publishedAnswers, null);
});

test('解説だけ残っている場合は黙って消さず中止', async () => {
  const db = setup({
    status: 'closed', questions: null, pointsByQid: { q1: 6, q2: 4 },
    publishedAnswers: null, publishedExplanations: { q1: 'exp' },
  }, {
    'cbtExams/ex1/content/questions': { questions: clone(questions), updatedAt: 950 },
  });
  await assert.rejects(CbtApi.migrateLegacyExam(teacher, 'ex1'), /解説だけ/);
  assert.equal(db.writes, 0);
});

test('batch失敗時は中途半端な状態を作らず、再実行で移行できる', async () => {
  const db = setup();
  db.failCommit = true;
  await assert.rejects(CbtApi.migrateLegacyExam(teacher, 'ex1'), /commit failed/);
  assert.notEqual(db.get('cbtExams/ex1').questions, null);
  assert.equal(db.get('cbtExams/ex1/content/questions'), undefined);
  db.failCommit = false;
  const r = await CbtApi.migrateLegacyExam(teacher, 'ex1');
  assert.equal(r.migrated, true);
});

test('監査失敗は移行失敗にせず auditFailed で明示する', async () => {
  const db = setup();
  db.seed('auditCounters/teacher1', { count: 600, gen: 0, windowStart: Date.now() });
  const r = await CbtApi.migrateLegacyExam(teacher, 'ex1');
  assert.equal(r.migrated, true);
  assert.equal(r.auditFailed, true);
  assert.equal(db.get('cbtExams/ex1').questions, null);
});

test('一括移行は上限到達を truncated で明示する', async () => {
  const db = setup();
  for (let i = 0; i < 99; i++) {
    db.seed(`cbtExams/new${i}`, {
      tenantId: 't1', schoolId: 's1', createdBy: 'teacher1', status: 'draft',
      questions: null, publishedAnswers: null, publishedExplanations: null,
      startsAt: 1000, createdAt: 500,
    });
  }
  const r = await CbtApi.migrateLegacyExams(teacher);
  assert.equal(r.total, 1);
  assert.equal(r.migrated, 1);
  assert.equal(r.pointsBackfilled, 1);
  assert.equal(r.truncated, true);
  await assert.rejects(CbtApi.migrateLegacyExams(
    { uid: 'student1', role: 'student', tenantId: 't1', schoolId: 's1' }), /先生・管理者/);
});
