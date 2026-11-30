// Regression tests for reading-request approvals: real API, throwaway (embedded) Postgres, temp file storage.
// Run: npm run build && npm run test:approvals            (all cases)
//      node test/reading-approvals.mjs shared-book renewal (only the named cases)
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import EmbeddedPostgres from 'embedded-postgres';
import { createRequire } from 'node:module';
const { PrismaClient } = createRequire(import.meta.url)('@prisma/client');

const PG_PORT = Number(process.env.PG_PORT) || 54330;
const ADMIN_LOGIN = { email: 'admin@test.dev', password: 'AdminPass123' };
// External services are blanked explicitly: dotenv never overrides a variable that is already set.
const BLANK = Object.fromEntries(['CLOUDINARY_URL', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'STORAGE_BUCKET', 'STORAGE_ENDPOINT', 'STORAGE_ACCESS_KEY', 'STORAGE_SECRET_KEY', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_BOT_USERNAME', 'TELEGRAM_CHANNEL_ID', 'TELEGRAM_WEBHOOK_URL', 'TELEGRAM_URL'].map((k) => [k, '']));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function waitFor(fn, label, ms = 40000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout: ${label}`);
}

function makePdf() {
  const text = 'BT /F1 90 Tf 120 260 Td (1) Tj ET';
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [4 0 R] /Count 1 >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 560] /Contents 5 0 R /Resources << /Font << /F1 3 0 R >> >> >>', `<< /Length ${text.length} >>\nstream\n${text}\nendstream`];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** One API process + database per READING_ACCESS_DAYS value, with helpers bound to it. */
async function environment(pg, { name, port, accessDays }) {
  await pg.createDatabase(name);
  const url = `postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/${name}`;
  execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url } });
  const storage = mkdtempSync(join(tmpdir(), 'ra-store-'));
  const server = spawn('node', ['dist/main.js'], {
    env: { ...process.env, ...BLANK, NODE_ENV: 'development', DATABASE_URL: url, PORT: String(port), JWT_SECRET: 'test-secret-test-secret-123', FRONTEND_URL: 'http://localhost:5173', ADMIN_EMAIL: ADMIN_LOGIN.email, ADMIN_PASSWORD: ADMIN_LOGIN.password, STORAGE_LOCAL_DIR: storage, READING_ACCESS_DAYS: accessDays, MENTORSHIP_TEST_MODE: 'false', MENTORSHIP_PRICE_USDT: '150', MENTORSHIP_WALLET_ADDRESS: 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE', PAYMENT_RATE_LIMIT_PER_MIN: '500' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  const base = `http://127.0.0.1:${port}/api/v1`;
  await waitFor(() => fetch(base + '/health').then((r) => r.ok).catch(() => false), 'api up');
  const db = new PrismaClient({ datasourceUrl: url });

  let seq = 0;
  const call = async (method, path, { token, body, form, ip } = {}) => {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    if (ip) headers['X-Forwarded-For'] = ip; // local only: one rate-limit bucket per test sign-up
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: form ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    return { status: res.status, data: (res.headers.get('content-type') || '').includes('json') ? await res.json() : null };
  };
  const must = async (method, path, opts) => {
    const r = await call(method, path, opts);
    assert.ok(r.status < 300, `${method} ${path} -> ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  };
  const admin = (await must('POST', '/auth/login', { body: ADMIN_LOGIN, ip: '10.9.9.9' })).token;
  const asAdmin = (opts = {}) => ({ token: admin, ...opts });

  const h = {
    db, call, must,
    async user() {
      const n = ++seq;
      const r = await must('POST', '/auth/register', { ip: `10.0.${Math.floor(n / 250)}.${n % 250}`, body: { name: `Reader ${n}`, email: `r${n}@test.dev`, phone: '+919876543210', password: 'password123' } });
      return { token: r.token, id: r.user.id };
    },
    async book(title) {
      const form = new FormData();
      form.append('title', title);
      form.append('file', new Blob([makePdf()], { type: 'application/pdf' }), 'b.pdf');
      const { id } = await must('POST', '/admin/books', asAdmin({ form }));
      await waitFor(async () => (await must('GET', '/admin/books', asAdmin())).find((b) => b.id === id)?.status === 'READY', `book ${title}`);
      return id;
    },
    updateBook: (id, body) => must('PATCH', `/admin/books/${id}`, asAdmin({ body })),
    task: (title, bookIds) => must('POST', '/admin/tasks', asAdmin({ body: { title, description: `Do: ${title}`, bookIds } })),
    updateTask: (id, body) => must('PATCH', `/admin/tasks/${id}`, asAdmin({ body })),
    trySubmit: (u, task) => call('POST', `/reading/tasks/${task.id}/submit`, { token: u.token }),
    async submit(u, task) {
      await must('POST', `/reading/tasks/${task.id}/submit`, { token: u.token });
      return (await must('GET', '/admin/reading/requests', asAdmin())).find((r) => r.task.id === task.id && r.user.id === u.id);
    },
    approve: (r) => call('PATCH', `/admin/reading/requests/${r.id}/approve`, asAdmin()),
    reject: (r, reason) => call('PATCH', `/admin/reading/requests/${r.id}/reject`, asAdmin({ body: { reason } })),
    entry: async (u, bookId) => (await must('GET', '/reading/library', { token: u.token })).books.find((b) => b.id === bookId),
    opens: async (u, bookId) => (await call('POST', `/reading/books/${bookId}/session`, { token: u.token })).status === 201,
    row: (u, bookId) => db.readingAccess.findUnique({ where: { userId_bookId: { userId: u.id, bookId } } }),
    /** The real 1:1 flow: the reader submits a payment, the admin approves it. Returns the payment id. */
    async joinMentorship(u) {
      const form = new FormData();
      form.append('amountPaid', '150');
      form.append('txHash', String(++seq).padStart(64, 'a'));
      form.append('paymentDate', new Date().toISOString().slice(0, 10));
      form.append('screenshot', new Blob([PNG], { type: 'image/png' }), 's.png');
      await must('POST', '/mentorship/payments', { token: u.token, form });
      const payment = (await must('GET', '/admin/mentorship/payments?status=PENDING', asAdmin())).find((p) => p.user.id === u.id);
      await must('PATCH', `/admin/mentorship/payments/${payment.id}/approve`, asAdmin());
      return payment.id;
    },
    leaveMentorship: (paymentId) => must('PATCH', `/admin/mentorship/payments/${paymentId}/reject`, asAdmin({ body: {} })),
    /** "N days later": every expiry stored for this reader moves into the past. */
    async timePasses(u) {
      await db.readingAccess.updateMany({ where: { userId: u.id, expiresAt: { not: null } }, data: { expiresAt: new Date(Date.now() - 1000) } });
    },
    async stop() { await db.$disconnect(); server.kill(); rmSync(storage, { recursive: true, force: true }); },
  };
  return h;
}

// ---------------------------------------------------------------- cases (each states the expected behaviour)
const CASES = {
  async 'shared-book'(h) {
    const x = await h.book('X'), y = await h.book('Y');
    // rejecting a request that is still pending takes nothing away
    const u = await h.user();
    await h.approve(await h.submit(u, await h.task('one', [x])));
    await h.reject(await h.submit(u, await h.task('two', [x, y])), 'not done');
    assert.equal(await h.opens(u, x), true, 'rejecting a PENDING request must keep a book earned elsewhere');
    // withdrawing one of two approvals keeps what the other still grants
    const v = await h.user();
    const r1 = await h.submit(v, await h.task('three', [x]));
    const r2 = await h.submit(v, await h.task('four', [x, y]));
    await h.approve(r1); await h.approve(r2);
    await h.reject(r2, 'undo');
    assert.equal(await h.opens(v, x), true, 'approval #1 still grants X');
    assert.equal(await h.opens(v, y), false, 'Y was only granted by approval #2');
    await h.reject(r1, 'undo too');
    assert.equal(await h.opens(v, x), false, 'with no approval left, X closes');
  },

  async 'ghost-access'(h) {
    const x = await h.book('X'), u = await h.user(), task = await h.task('t', [x]);
    await h.leaveMentorship(await h.joinMentorship(u));
    assert.equal(await h.opens(u, x), false, 'withdrawn mentorship closes the book');
    const r = await h.submit(u, task);
    await h.approve(r);
    assert.equal(await h.opens(u, x), true);
    const grantedAs = (await h.row(u, x)).source;
    await h.reject(r, 'approved by mistake');
    assert.equal(await h.opens(u, x), false, 'withdrawing the approval must close the book');
    assert.equal(grantedAs, 'TASK', 'the grant is recorded as coming from the task');
  },

  async resubmit(h) {
    const x = await h.book('X'), u = await h.user(), task = await h.task('t', [x]);
    const r = await h.submit(u, task);
    await h.approve(r);
    await h.reject(r, 'Please redo chapter 2');
    const e = await h.entry(u, x);
    assert.deepEqual([e.state, e.rejectionReason, e.task?.id], ['REJECTED', 'Please redo chapter 2', task.id], 'reader sees the reason and can submit again');
    assert.equal((await h.trySubmit(u, task)).status, 201);
    assert.equal((await h.entry(u, x)).state, 'PENDING_REVIEW');
    await h.approve(r);
    assert.equal(await h.opens(u, x), true);
    // several rejected requests: the reader is shown the admin's LATEST decision, not the latest submission
    const y = await h.book('Y'), v = await h.user();
    const first = await h.task('first', [y]);
    const r1 = await h.submit(v, first);
    await h.approve(r1);
    const r2 = await h.submit(v, await h.task('second', [y, x])); // submitted after r1
    await h.reject(r2);
    await h.reject(r1, 'Redo the first task');
    const f = await h.entry(v, y);
    assert.deepEqual([f.state, f.task?.id, f.rejectionReason], ['REJECTED', first.id, 'Redo the first task'], 'the latest decision and its reason are shown');
  },

  async 'member-expiry'(h) {
    const x = await h.book('X');
    // task request pending -> becomes a member -> request approved
    const u = await h.user(), r = await h.submit(u, await h.task('a', [x]));
    await h.joinMentorship(u);
    await h.approve(r);
    assert.equal((await h.row(u, x)).expiresAt, null, 'approving a task must not time-limit member access');
    await h.timePasses(u);
    assert.equal(await h.opens(u, x), true, 'member still reads 30 days later');
    // task approved first -> becomes a member afterwards
    const v = await h.user();
    await h.approve(await h.submit(v, await h.task('b', [x])));
    await h.joinMentorship(v);
    await h.timePasses(v);
    assert.equal(await h.opens(v, x), true, 'member still reads 30 days later');
    // leaving the mentorship falls back to what the task granted, with the task's own expiry
    const w = await h.user();
    await h.approve(await h.submit(w, await h.task('c', [x])));
    const taskExpiry = (await h.row(w, x)).expiresAt;
    await h.leaveMentorship(await h.joinMentorship(w));
    const after = await h.row(w, x);
    assert.deepEqual([after.status, after.source, after.expiresAt?.getTime()], ['ACTIVE', 'TASK', taskExpiry.getTime()], 'task grant survives with its original expiry');
  },

  async renewal(h) {
    const x = await h.book('X'), u = await h.user(), task = await h.task('t', [x]);
    const r = await h.submit(u, task);
    await h.approve(r);
    assert.equal((await h.trySubmit(u, task)).status, 409, 'nothing to renew while access is open');
    await h.timePasses(u);
    assert.equal(await h.opens(u, x), false);
    const e = await h.entry(u, x);
    assert.deepEqual([e.state, e.canRenew], ['EXPIRED', true], 'library offers a renewal');
    assert.equal((await h.trySubmit(u, task)).status, 201, 'reader can ask again');
    assert.equal((await h.entry(u, x)).state, 'PENDING_REVIEW');
    assert.equal(await h.opens(u, x), false, 'asking again does not open anything by itself');
    assert.equal((await h.approve(r)).status, 200);
    assert.equal(await h.opens(u, x), true);
    assert.ok((await h.row(u, x)).expiresAt > new Date(), 'with a fresh expiry');
  },

  async 'parallel-approvals'(h) {
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push(await h.book(`P${i}`));
    const t1 = await h.task('forward', ids), t2 = await h.task('backward', [...ids].reverse());
    const tally = {};
    for (let i = 0; i < 25; i++) {
      const u = await h.user();
      const reqs = [await h.submit(u, t1), await h.submit(u, t2)];
      for (const o of await Promise.all(reqs.map((r) => h.approve(r)))) tally[o.status] = (tally[o.status] || 0) + 1;
    }
    assert.deepEqual(tally, { 200: 50 }, `every approval succeeds, got ${JSON.stringify(tally)}`);
    // approve vs reject at the same instant: the request status and the access always agree
    for (let i = 0; i < 15; i++) {
      const u = await h.user(), r = await h.submit(u, t1);
      const out = await Promise.all([h.approve(r), h.reject(r)]);
      assert.ok(out.every((o) => o.status < 500), 'no server error');
      const sub = await h.db.taskSubmission.findUnique({ where: { id: r.id } });
      const open = await h.db.readingAccess.count({ where: { userId: u.id, status: 'ACTIVE' } });
      assert.equal(open, sub.status === 'APPROVED' ? ids.length : 0, `status ${sub.status} but ${open} books open`);
    }
  },

  async 'edited-task'(h) {
    const x = await h.book('X'), y = await h.book('Y'), z = await h.book('Z');
    const u = await h.user(), task = await h.task('t', [x, y]);
    const r = await h.submit(u, task);
    await h.approve(r);
    await h.updateTask(task.id, { bookIds: [x, z] }); // Y unlinked, Z added
    await h.entry(u, z); // loading the library is what syncs books added to a task later
    assert.equal(await h.opens(u, z), true, 'a book added later unlocks for approved readers');
    await h.reject(r, 'undo');
    for (const [label, id] of [['kept', x], ['unlinked', y], ['added later', z]]) {
      assert.equal(await h.opens(u, id), false, `the ${label} book closes when the approval is withdrawn`);
    }
  },

  async 'newer-task'(h) {
    const x = await h.book('X'), u = await h.user(), old = await h.task('old', [x]);
    await h.submit(u, old);
    await h.task('new', [x]);
    const e = await h.entry(u, x);
    assert.deepEqual([e.state, e.task?.id], ['PENDING_REVIEW', old.id], 'a pending request stays visible');
  },

  async 'club-only'(h) {
    const x = await h.book('X'), y = await h.book('Y');
    const u = await h.user(), r = await h.submit(u, await h.task('only x', [x]));
    await h.updateBook(x, { clubOnly: true });
    const res = await h.approve(r);
    assert.equal(res.status, 409, 'an approval that would open nothing is refused with a reason');
    assert.equal((await h.db.taskSubmission.findUnique({ where: { id: r.id } })).status, 'PENDING_REVIEW', 'and the request stays pending');
    // mixed task: the public book opens, the club book does not
    const v = await h.user();
    await h.updateBook(x, { clubOnly: false });
    const r2 = await h.submit(v, await h.task('both', [x, y]));
    await h.updateBook(x, { clubOnly: true });
    assert.equal((await h.approve(r2)).status, 200);
    assert.equal(await h.opens(v, y), true);
    assert.equal(await h.opens(v, x), false);
    assert.equal(await h.row(v, x), null, 'no hidden grant that would open the book if it became public again');
  },
};
/** Cases that only mean something when approvals expire. */
const NEEDS_EXPIRY = new Set(['member-expiry', 'renewal']);

const wanted = process.argv.slice(2);
const unknown = wanted.filter((n) => !CASES[n]);
if (unknown.length) { console.error(`Unknown case(s): ${unknown.join(', ')}. Known: ${Object.keys(CASES).join(', ')}`); process.exit(2); }
const selected = wanted.length ? wanted : Object.keys(CASES);

const dataDir = mkdtempSync(join(tmpdir(), 'ra-pg-'));
const pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port: PG_PORT, persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {} });
const envs = {};
let failed = 0;
try {
  await pg.initialise();
  await pg.start();
  for (const name of selected) {
    const days = NEEDS_EXPIRY.has(name) ? '30' : '';
    envs[days] ??= await environment(pg, { name: days ? 'expiry' : 'noexpiry', port: days ? 4202 : 4201, accessDays: days });
    try {
      await CASES[name](envs[days]);
      console.log(`  PASS  ${name}`);
    } catch (e) {
      failed++;
      console.log(`  FAIL  ${name}\n        ${e.message.split('\n')[0]}`);
    }
  }
} catch (e) {
  failed++;
  console.error(e);
} finally {
  for (const env of Object.values(envs)) await env.stop();
  await pg.stop().catch(() => {});
  rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${selected.length - failed}/${selected.length} cases passed.`);
process.exit(failed ? 1 : 0);
