// DK SPA POS cloud API (Vercel serverless, Node 18+). No npm packages needed.
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ADMIN_SETUP_CODE, SESSION_SECRET (optional),
//      RESEND_API_KEY + OWNER_EMAIL (optional email alerts)
const crypto = require('crypto');
const SB = () => (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
const KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '';
const HD = () => ({ apikey: KEY(), Authorization: 'Bearer ' + KEY(), 'Content-Type': 'application/json' });
const enc = encodeURIComponent, now = () => Date.now(), lc = s => String(s || '').trim().toLowerCase();
const uid = () => crypto.randomBytes(5).toString('hex');

/* ---------- storage (Supabase REST, table public.kv) ---------- */
async function kget(k) { const r = await fetch(`${SB()}/rest/v1/kv?k=eq.${enc(k)}&select=v`, { headers: HD() }); if (!r.ok) throw new Error('kv get ' + r.status); const j = await r.json(); return j[0] ? j[0].v : null; }
async function kput(k, v) { const r = await fetch(`${SB()}/rest/v1/kv?on_conflict=k`, { method: 'POST', headers: { ...HD(), Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ k, v, updated_at: new Date().toISOString() }) }); if (!r.ok) throw new Error('kv put ' + r.status); }
async function kdel(k) { await fetch(`${SB()}/rest/v1/kv?k=eq.${enc(k)}`, { method: 'DELETE', headers: HD() }); }
async function kcas(k, ver, v) { // compare-and-set on v.ver; ver==null => insert only
  if (ver == null) { const r = await fetch(`${SB()}/rest/v1/kv`, { method: 'POST', headers: { ...HD(), Prefer: 'return=minimal' }, body: JSON.stringify({ k, v, updated_at: new Date().toISOString() }) }); return r.ok; }
  const r = await fetch(`${SB()}/rest/v1/kv?k=eq.${enc(k)}&v->>ver=eq.${ver}`, { method: 'PATCH', headers: { ...HD(), Prefer: 'return=representation' }, body: JSON.stringify({ v, updated_at: new Date().toISOString() }) });
  if (!r.ok) throw new Error('kv cas ' + r.status); return (await r.json()).length > 0; }
const bk = tid => tid ? 't:' + tid : 'master';
const getB = async tid => kget(bk(tid));
async function updB(tid, fn) { for (let i = 0; i < 5; i++) { const row = await getB(tid); if (!row) return null; const d = fn(JSON.parse(JSON.stringify(row.d))); if (await kcas(bk(tid), row.ver, { ver: row.ver + 1, d })) return d; } throw new Error('busy'); }

/* ---------- crypto ---------- */
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => e ? rej(e) : res(k)));
async function hashPw(pw) { const s = crypto.randomBytes(16); return 's1$' + s.toString('base64') + '$' + (await scrypt(pw, s)).toString('base64'); }
async function checkPw(pw, h) { if (!h || !h.startsWith('s1$')) return false; const [, s, k] = h.split('$'), d = await scrypt(pw, Buffer.from(s, 'base64')), kb = Buffer.from(k, 'base64'); return kb.length === d.length && crypto.timingSafeEqual(kb, d); }
const SECRET = () => process.env.SESSION_SECRET || crypto.createHash('sha256').update('dkspa|' + KEY()).digest('hex');
const sign = p => { const b = Buffer.from(JSON.stringify(p)).toString('base64url'); return b + '.' + crypto.createHmac('sha256', SECRET()).update(b).digest('base64url'); };
function unsign(t) { if (typeof t !== 'string') return null; const [b, s] = t.split('.'); if (!b || !s) return null; const e = crypto.createHmac('sha256', SECRET()).update(b).digest('base64url'); if (e.length !== s.length || !crypto.timingSafeEqual(Buffer.from(e), Buffer.from(s))) return null; try { const p = JSON.parse(Buffer.from(b, 'base64url').toString()); return p.exp > now() ? p : null; } catch (e) { return null; } }

/* ---------- M-Pesa secrets: encrypted at rest (AES-256-GCM) ---------- */
// Key = MPESA_ENC_KEY (recommended: set it in Vercel) or, if not set, derived from the Supabase service key.
// Old plain-text values still work and are encrypted the next time that spa's data is saved.
const MP_SECRET = ['ck', 'cs', 'pk', 'cred'], MP_TRIM = ['ck', 'cs', 'pk', 'cred', 'sc', 'till'], MASK = '••set';
const encKey = () => crypto.createHash('sha256').update('dkspa-mp|' + (process.env.MPESA_ENC_KEY || KEY())).digest();
function sealStr(v) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', encKey(), iv), ct = Buffer.concat([c.update(String(v), 'utf8'), c.final()]); return 'enc1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64'); }
function openStr(v) { if (typeof v !== 'string' || !v.startsWith('enc1:')) return v; try { const b = Buffer.from(v.slice(5), 'base64'), d = crypto.createDecipheriv('aes-256-gcm', encKey(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); } catch (e) { console.error('mp decrypt failed'); return ''; } }
function sealMp(n, o) { if (!n || typeof n !== 'object') return n; const out = { ...n }; for (const k of MP_TRIM) { let v = out[k]; if (typeof v !== 'string') continue; v = v.trim(); if (MP_SECRET.includes(k)) { if (v.startsWith('••')) v = (o && o[k]) || ''; if (v && !v.startsWith('enc1:')) v = sealStr(v); } out[k] = v; } return out; }
function openMp(c) { const out = { ...(c || {}) }; for (const k of MP_SECRET) if (out[k]) out[k] = openStr(out[k]); return out; }
function maskMp(o) { if (o && o.mp) MP_SECRET.forEach(k => { if (o.mp[k]) o.mp[k] = MASK; }); return o; }
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32enc = buf => { let bits = '', o = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i < bits.length; i += 5) o += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return o; };
const b32dec = s => { let bits = ''; for (const c of s) bits += B32.indexOf(c).toString(2).padStart(5, '0'); const o = []; for (let i = 0; i + 8 <= bits.length; i += 8) o.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(o); };
function totp(sec, t) { const c = Math.floor(t / 30000), b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(c)); const h = crypto.createHmac('sha1', b32dec(sec)).update(b).digest(), o = h[19] & 15; return String(((h[o] & 127) << 24 | h[o + 1] << 16 | h[o + 2] << 8 | h[o + 3]) % 1e6).padStart(6, '0'); }
const totpOk = (sec, code) => [-1, 0, 1].some(d => totp(sec, now() + d * 30000) === String(code || '').replace(/\s/g, ''));
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const pwBad = p => (typeof p !== 'string' || p.length < 8 || !/[a-zA-Z]/.test(p) || !/\d/.test(p)) ? 'Use 8 or more characters with letters and numbers.' : (['password1', '12345678a', 'qwerty123', 'password123', 'admin1234'].includes(p.toLowerCase()) ? 'That password is too common.' : '');

/* ---------- rate limiting (kv counters) ---------- */
async function rlCheck(key, max, win) { const o = (await kget('rl:' + key)) || { h: [] }; o.h = o.h.filter(t => now() - t < win); return { key, o, max, blocked: o.h.length >= max, retry: o.h.length >= max ? Math.max(1, Math.ceil((o.h[0] + win - now()) / 1000)) : 0, left: Math.max(0, max - o.h.length) }; }
const rlHit = async s => { s.o.h.push(now()); s.left = Math.max(0, s.left - 1); await kput('rl:' + s.key, s.o); };
const rlClear = s => kdel('rl:' + s.key);

/* ---------- misc ---------- */
async function mail(to, subject, html) { const k = process.env.RESEND_API_KEY; if (!k || !to) return; try { await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + k }, body: JSON.stringify({ from: process.env.MAIL_FROM || 'DK SPA POS <onboarding@resend.dev>', to: [to], subject, html }) }); } catch (e) { } }
const E = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
async function audit(tid, e, a) { try { const k = 'aud:' + (tid || 'master'), o = (await kget(k)) || { l: [] }; o.l.unshift({ t: new Date().toISOString(), e, a }); o.l.length = Math.min(o.l.length, 100); await kput(k, o); } catch (x) { } }
const strip = d => { (d.users || []).forEach(u => { delete u.pw; }); (d.reqs || []).forEach(r => { delete r.pw; }); return d; };
const WA = ['sales', 'bookings', 'clients', 'expenses', 'products', 'tasks', 'closes', 'log', 'seq', 'otps'];
const UNION = ['sales', 'bookings', 'clients', 'expenses', 'tasks', 'pays', 'leads', 'reqs', 'tenants', 'notifs', 'otps'];
const MGR_BLOCK = ['plan', 'tenants', 'reqs', 'pays', 'leads', 'snaps', 'notifs'];
const union = (s, c) => { const m = new Map(); (s || []).forEach(x => m.set(x.id, x)); const out = (c || []).map(x => ({ ...(m.get(x.id) || {}), ...x })); const seen = new Set(out.map(x => x.id)); (s || []).forEach(x => { if (!seen.has(x.id)) out.push(x); }); return out; };
function applyRules(role, S, C, conflict) {
  const M = { ...S }, pf = role === 'platform', mg = role === 'manager';
  for (const k of Object.keys(C)) {
    if (k === 'users') { if (mg) M.users = (C.users || []).filter(u => u.role !== 'platform'); continue; }
    if (!pf && !mg && !WA.includes(k)) continue; if (mg && MGR_BLOCK.includes(k)) continue; M[k] = C[k];
  }
  if (conflict) {
    for (const k of UNION) if (k in M && (pf || mg ? !(mg && MGR_BLOCK.includes(k)) : WA.includes(k))) M[k] = union(S[k], C[k]);
    if (WA.includes('log') || pf) { const seen = new Set((C.log || []).map(x => x.t + '|' + x.u + '|' + x.a)); M.log = [...(C.log || []), ...(S.log || []).filter(x => !seen.has(x.t + '|' + x.u + '|' + x.a))].slice(0, 3000); }
    M.closes = { ...(S.closes || {}), ...(C.closes || {}) };
  }
  M.seq = Math.max(+S.seq || 0, +C.seq || 0); if (M.mp) M.mp = sealMp(M.mp, S.mp); return strip(M);
}
async function viewOf(ctx, d) { const o = JSON.parse(JSON.stringify(d)); strip(o); if (ctx.tid) { const m = await getB(''); const r = m && (m.d.tenants || []).find(x => x.id === ctx.tid); if (r) o.plan = Object.assign(o.plan || {}, { status: r.status, fee: r.fee, setup: r.setup, due: r.due, ver: !!r.ver }); }
  maskMp(o); return o; }

/* ---------- tenants ---------- */
function newTenantData(q, userId) {
  const mk = a => ({ id: uid(), name: a[0], price: a[1], dur: a[2], cat: a[3] }), ms = a => ({ id: uid(), name: a[0], role: a[1], model: a[2], base: a[3], comm: a[4] });
  return { biz: q.spa, accent: '#e8731c', cur: 'KES', lang: 'en', seq: 0, log: [], plan: { fee: 0, setup: 0, due: '', status: 'active', note: '' }, mods: { inv: 1, tasks: 1, close: 1 },
    mp: { env: 'sandbox', ck: '', cs: '', sc: '', till: '', pk: '', tt: 'CustomerPayBillOnline', cb: '', ar: 'DKSPAPOS', td: 'Payment', init: '', cred: '', res: '', to: '', conf: '', val: '' },
    services: [['Haircut', 800, 30, 'Barber'], ['Beard trim', 400, 20, 'Barber'], ['Styling & blow-dry', 2000, 60, 'Salon'], ['Braiding', 2500, 120, 'Salon'], ['Facial', 2500, 45, 'Spa'], ['Swedish massage', 3000, 60, 'Spa']].map(mk),
    staff: [['Brian', 'Barber', 'commission', 0, 40], ['Amina', 'Stylist', 'hybrid', 5000, 30], ['Grace', 'Therapist', 'commission', 0, 50]].map(ms),
    clients: [], bookings: [], sales: [], expenses: [], products: [], tasks: [], closes: {}, otps: [], reqs: [], imgs: [], wa: '', kra: q.pin || '', logo: q.logo || '',
    bd: { addr: q.loc || '', town: '', phone: q.phone || '', email: q.email, web: '', hrs: '', pay: '', vat: '0', terms: 'Services once rendered are non-refundable. Please keep this document as proof of payment.', foot: '' },
    users: [{ id: userId, name: q.owner, email: q.email, role: 'manager', perms: ['dash', 'book', 'pos', 'cli', 'msg', 'svc', 'exp', 'inv', 'tasks', 'close', 'rep', 'mpesa', 'camp', 'web', 'adj', 'users', 'log'] }] };
}
async function createTenant(q, h, mc) {
  const tid = uid() + uid(), u = uid();
  if (!(await kcas('t:' + tid, null, { ver: 1, d: newTenantData(q, u) }))) throw new Error('create failed');
  await kput('acct:' + q.email, { email: q.email, uid: u, tid, h, tv: 0, mc: mc ? 1 : 0, mfa: null });
  await updB('', d => { d.tenants = d.tenants || []; d.tenants.push({ id: tid, spa: q.spa, owner: q.owner, email: q.email, phone: q.phone || '', status: 'active', fee: +q.fee || 0, setup: +q.setup || 0, due: q.due || '', created: new Date().toISOString().slice(0, 10) }); return d; });
  return tid;
}
const emailFree = async e => !(await kget('acct:' + e)) && !(await kget('reqx:' + e));

/* ---------- auth context ---------- */
async function authed(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, ''), p = unsign(t); if (!p || p.k) return null;
  const ac = await kget('acct:' + p.e); if (!ac || ac.tv !== p.tv) return null;
  const row = await getB(ac.tid); if (!row) return null; const u = (row.d.users || []).find(x => x.id === ac.uid); if (!u || u.st === 'suspended' || u.st === 'locked') return null;
  let suspended = false; if (ac.tid) { const m = await getB(''); const r = m && (m.d.tenants || []).find(x => x.id === ac.tid); suspended = !!(r && r.status !== 'active'); }
  return { e: p.e, ac, tid: ac.tid, uid: ac.uid, role: u.role, row, suspended };
}
const issue = ac => sign({ e: ac.email, tv: ac.tv, exp: now() + 7 * 864e5 });
// Trusted device: skips the 6-digit code for 30 days on a device that already passed it once. Dies on password change/reset, MFA reset, or log-out-all (tv changes).
const otpMail = (name, otp) => `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;border:1px solid #eee;border-radius:10px;overflow:hidden"><div style="background:#0b0b0b;padding:16px 20px"><b style="color:#fff;font-size:18px">DK <span style="color:#e8731c">SPA POS</span></b></div><div style="padding:20px"><p>Hello ${E(name)},</p><p>Use this code to reset your password. It expires in 10 minutes.</p><p style="font-size:30px;letter-spacing:6px;font-weight:bold">${otp}</p><p style="color:#666;font-size:13px">If you did not request this, ignore this email and tell your manager.</p></div><div style="background:#f6f6f6;padding:12px 20px;color:#888;font-size:12px">Powered by DK Global Tech · dkglobaltech.co.ke</div></div>`;
const DEV_DAYS = 30;
const devTok = ac => sign({ e: ac.email, tv: ac.tv, k: 'dev', exp: now() + DEV_DAYS * 864e5 });
const devOk = (t, ac) => { const p = unsign(t); return !!(p && p.k === 'dev' && p.e === ac.email && p.tv === ac.tv); };
const done = async (ctx, extra) => { const d = await viewOf(ctx, ctx.row.d); return { data: d, v: ctx.row.ver, uid: ctx.uid, role: ctx.role, tid: ctx.tid, mc: !!ctx.ac.mc, mfa: !!(ctx.ac.mfa && ctx.ac.mfa.on), sec: ((await kget('aud:' + (ctx.tid || 'master'))) || { l: [] }).l.slice(0, 50), ...extra }; };


/* ---------- shared helpers for M-Pesa + public spa listing ---------- */
const eat = () => new Date(now() + 3 * 3600e3);                       // Nairobi time (UTC+3)
const todayEAT = () => eat().toISOString().slice(0, 10);
const toMin = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '')); return m ? (+m[1]) * 60 + (+m[2]) : -1; };
const ph254 = p => { let d = String(p || '').replace(/\D/g, ''); if (d[0] === '0') d = '254' + d.slice(1); else if (/^[17]\d{8}$/.test(d)) d = '254' + d; return d.length >= 11 && d.length <= 13 ? d : ''; };
const httpsUrl = u => { u = String(u || '').trim(); return /^https:\/\/[^\s"'<>]{4,300}$/.test(u) ? u : ''; };
const clip = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n);

/* ---------- M-Pesa Daraja (STK Push) ---------- */
const DARAJA = env => env === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';
const stamp = () => { const d = eat(), z = n => String(n).padStart(2, '0'); return '' + d.getUTCFullYear() + z(d.getUTCMonth() + 1) + z(d.getUTCDate()) + z(d.getUTCHours()) + z(d.getUTCMinutes()) + z(d.getUTCSeconds()); };
async function dToken(c) {
  const r = await fetch(DARAJA(c.env) + '/oauth/v1/generate?grant_type=client_credentials', { headers: { Authorization: 'Basic ' + Buffer.from(c.ck + ':' + c.cs).toString('base64') } });
  if (!r.ok) throw new Error('daraja auth ' + r.status); const j = await r.json(); if (!j.access_token) throw new Error('daraja no token'); return j.access_token;
}
const mpMissing = c => !c || !c.ck || !c.cs || !c.sc || !c.pk || (c.tt === 'CustomerBuyGoodsOnline' && !c.till);

/* ---------- actions ---------- */
const A = {};
A.ping = async () => { const m = await getB(''); return { ok: true, setup: !m, mail: !!process.env.RESEND_API_KEY }; };

A.setup = async (b, req, ip) => {
  const code = process.env.ADMIN_SETUP_CODE; if (!code) return [500, { err: 'ADMIN_SETUP_CODE is not set in Vercel environment variables.' }];
  const rl = await rlCheck('setup:' + ip, 5, 15 * 60e3); if (rl.blocked) return [429, { err: 'Too many attempts. Try again later.', retryAfterSeconds: rl.retry }];
  if (String(b.code || '') !== code) { await rlHit(rl); return [401, { err: 'Setup code is not correct.' }]; }
  if (await getB('')) return [409, { err: 'The platform is already set up.' }];
  const em = lc(b.email), bad = pwBad(b.pw); if (!em.includes('@')) return [400, { err: 'Enter a valid email.' }]; if (bad) return [400, { err: bad }];
  const d = b.data && typeof b.data === 'object' ? b.data : {}; d.users = (d.users || []).filter(u => u.role === 'platform');
  let pu = d.users[0]; if (!pu) { pu = { id: uid(), name: 'DK Global Tech (Platform admin)', role: 'platform', perms: [] }; d.users = [pu]; } pu.email = em;
  d.tenants = d.tenants || []; d.reqs = d.reqs || [];
  const T = b.tenants || {};
  for (const id of Object.keys(T)) { const td = T[id]; if (!td || !Array.isArray(td.users)) continue; for (const u of td.users) { if (u.pw && u.email && !(await kget('acct:' + lc(u.email)))) await kput('acct:' + lc(u.email), { email: lc(u.email), uid: u.id, tid: id, h: await hashPw(u.pw), tv: 0, mc: u.mc ? 1 : 0, mfa: null }); } strip(td); await kput('t:' + id, { ver: 1, d: td }); }
  for (const r of d.reqs) if (r.pw) { await kput('req:' + r.id, { h: await hashPw(r.pw) }); await kput('reqx:' + lc(r.email), { id: r.id }); }
  strip(d); await kput('acct:' + em, { email: em, uid: pu.id, tid: '', h: await hashPw(b.pw), tv: 0, mc: 0, mfa: null });
  await kput('master', { ver: 1, d }); return { ok: true };
};

A.login = async (b, req, ip) => {
  const em = lc(b.email), pw = String(b.pw || ''), a = await rlCheck('a:' + em + '|' + ip, 5, 15 * 60e3), p = await rlCheck('ip:' + ip, 20, 15 * 60e3);
  if (a.blocked || p.blocked) { const r = Math.max(a.retry, p.retry); return [429, { err: 'Too many login attempts. Please try again later.', retryAfterSeconds: r }, { 'Retry-After': r }]; }
  const ac = await kget('acct:' + em), ok = ac ? await checkPw(pw, ac.h) : (await checkPw(pw, 's1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='), false);
  if (!ok) {
    await rlHit(a); await rlHit(p);
    const rx = await kget('reqx:' + em); if (rx) { const r = await kget('req:' + rx.id), m = await getB(''), q = m && (m.d.reqs || []).find(x => x.id === rx.id); if (r && q && await checkPw(pw, r.h)) return [403, { err: q.status === 'rejected' ? 'This request was declined. Contact DK Global Tech.' : 'Your account is awaiting approval by DK Global Tech.' }]; }
    await audit(ac && ac.tid, em, 'Failed login'); return [401, { err: 'Wrong email or password.', attemptsLeft: Math.max(0, a.left - 1) }];
  }
  const row = await getB(ac.tid); const u = row && (row.d.users || []).find(x => x.id === ac.uid);
  if (!u) return [401, { err: 'Wrong email or password.' }];
  if (u.st === 'suspended') return [403, { err: 'Your account is suspended. Please contact your manager.' }];
  if (u.st === 'locked') return [403, { err: 'Your account is locked. Ask your manager to unlock you.' }];
  await rlClear(a);
  if (ac.mfa && ac.mfa.on) {
    if (b.dev && devOk(b.dev, ac)) { await audit(ac.tid, em, 'Login (trusted device)'); return { token: issue(ac), dev: devTok(ac) }; }
    return { mfa: true, ticket: sign({ e: em, k: 'mfa', exp: now() + 5 * 60e3 }) };
  }
  await audit(ac.tid, em, 'Login'); return { token: issue(ac) };
};
A.mfa = async (b, req, ip) => {
  const t = unsign(b.ticket); if (!t || t.k !== 'mfa') return [401, { err: 'Please log in again.' }];
  const r = await rlCheck('m:' + t.e + '|' + ip, 5, 15 * 60e3); if (r.blocked) return [429, { err: 'Too many wrong codes. Try again later.', retryAfterSeconds: r.retry }, { 'Retry-After': r.retry }];
  const ac = await kget('acct:' + t.e); if (!ac || !ac.mfa) return [401, { err: 'Please log in again.' }];
  const code = String(b.code || '').replace(/\s/g, ''); let ok = totpOk(ac.mfa.secret, code);
  if (!ok && ac.mfa.rec) { const h = sha(code.toLowerCase()), i = ac.mfa.rec.indexOf(h); if (i >= 0) { ac.mfa.rec.splice(i, 1); await kput('acct:' + t.e, ac); ok = true; } }
  if (!ok) { await rlHit(r); await audit(ac.tid, t.e, 'Wrong MFA code'); return [401, { err: 'Wrong code.', attemptsLeft: Math.max(0, r.left - 1) }]; }
  await rlClear(r); await audit(ac.tid, t.e, 'Login (MFA)'); return b.trust ? { token: issue(ac), dev: devTok(ac) } : { token: issue(ac) };
};

A.signup = async (b, req, ip) => {
  const rl = await rlCheck('su:' + ip, 5, 3600e3); if (rl.blocked) return [429, { err: 'Too many sign-ups from this network. Try again later.', retryAfterSeconds: rl.retry }];
  await rlHit(rl); const em = lc(b.email), bad = pwBad(b.pw);
  if (!b.spa || !b.owner || !em.includes('@') || String(b.phone || '').length < 9) return [400, { err: 'Fill every required field.' }]; if (bad) return [400, { err: bad }];
  if (String(b.logo || '').length > 200000) return [400, { err: 'Logo is too large.' }];
  if (!(await emailFree(em))) return [409, { err: 'That email is already registered.' }];
  if (!(await getB(''))) return [503, { err: 'The platform has not been set up yet.' }];
  const id = uid(), q = { id, spa: String(b.spa).slice(0, 80), owner: String(b.owner).slice(0, 80), email: em, phone: String(b.phone).slice(0, 20), loc: String(b.loc || '').slice(0, 120), pin: String(b.pin || '').slice(0, 12), logo: b.logo || '', status: 'pending', agr: '', date: new Date().toISOString().slice(0, 10) };
  await kput('req:' + id, { h: await hashPw(b.pw) }); await kput('reqx:' + em, { id });
  await updB('', d => { d.reqs = d.reqs || []; d.reqs.push(q); d.notifs = d.notifs || []; d.notifs.unshift({ id: uid(), type: 'new_signup', title: 'New client account request', message: `${q.owner} (${q.spa}) has created an account.`, data: { owner: q.owner, spa: q.spa, phone: q.phone, email: q.email }, read: false, t: new Date().toISOString() }); d.notifs.length = Math.min(d.notifs.length, 100); return d; });
  await mail(process.env.OWNER_EMAIL, 'New client account request – DK SPA POS', `<h3>New account request</h3><p><b>Name:</b> ${E(q.owner)}</p><p><b>Business:</b> ${E(q.spa)}</p><p><b>Phone:</b> ${E(q.phone)}</p><p><b>Email:</b> ${E(q.email)}</p><p><b>Time:</b> ${new Date().toISOString()}</p><p>Log in to approve or reject.</p>`);
  return { ok: true };
};

A.otpReq = async (b, req, ip) => {
  const rl = await rlCheck('otp:' + ip, 5, 3600e3); if (rl.blocked) return [429, { err: 'Too many requests. Try again later.', retryAfterSeconds: rl.retry }]; await rlHit(rl);
  const em = lc(b.email), ac = await kget('acct:' + em);
  if (ac && ac.tid) { const row = await getB(ac.tid), u = row && (row.d.users || []).find(x => x.id === ac.uid); if (u && u.role !== 'manager' && u.role !== 'platform' && u.st !== 'suspended') { const otp = String(100000 + crypto.randomInt(900000)); await updB(ac.tid, d => { d.otps = (d.otps || []).filter(x => x.uid !== u.id || x.status !== 'open'); d.otps.push({ id: uid(), uid: u.id, name: u.name, email: u.email, otp, exp: now() + 6e5, tries: 0, status: 'open' }); return d; }); await mail(u.email, 'DK SPA POS: your password reset code', otpMail(u.name, otp)); } }
  return { ok: true };
};
A.otpUse = async (b, req, ip) => {
  const em = lc(b.email), rl = await rlCheck('otpu:' + em + '|' + ip, 5, 15 * 60e3); if (rl.blocked) return [429, { err: 'Too many attempts. Try again later.', retryAfterSeconds: rl.retry }];
  const bad = pwBad(b.pw); if (bad) return [400, { err: bad }]; const ac = await kget('acct:' + em); let good = false, msg = 'That code is not valid or has expired. Request a new one.';
  if (ac && ac.tid) await updB(ac.tid, d => { const o = (d.otps || []).find(x => x.uid === ac.uid && x.status === 'open'); if (!o || o.exp < now()) return d; if (String(b.code || '').trim() !== o.otp) { o.tries++; if (o.tries >= 3) o.status = 'used'; msg = o.tries >= 3 ? 'Too many wrong codes. Request a new one.' : 'Wrong code.'; return d; } o.status = 'used'; good = true; return d; });
  if (!good) { await rlHit(rl); return [400, { err: msg }]; }
  ac.h = await hashPw(b.pw); ac.tv++; ac.mc = 0; await kput('acct:' + em, ac); await rlClear(rl); await audit(ac.tid, em, 'Password reset with OTP'); return { ok: true };
};
A.recover = async (b, req, ip) => {
  const code = process.env.ADMIN_SETUP_CODE, rl = await rlCheck('rec:' + ip, 5, 3600e3); if (rl.blocked) return [429, { err: 'Too many attempts. Try again later.', retryAfterSeconds: rl.retry }];
  const em = lc(b.email), ac = await kget('acct:' + em), bad = pwBad(b.pw);
  if (!code || !ac || ac.tid !== '' || String(b.code || '') !== code) { await rlHit(rl); return [401, { err: 'The email or setup code is not correct.' }]; } if (bad) return [400, { err: bad }];
  ac.h = await hashPw(b.pw); ac.tv++; ac.mfa = null; ac.mc = 0; await kput('acct:' + em, ac); await audit('', em, 'Admin password reset (setup code)'); return { ok: true };
};

/* ----- token required ----- */
A.load = async (b, ctx) => done(ctx);
A.poll = async (b, ctx) => { const o = { v: ctx.row.ver, suspended: ctx.suspended }; if (ctx.role === 'platform') { const n = ctx.row.d.notifs || []; o.unread = n.filter(x => !x.read).length; o.pend = (ctx.row.d.reqs || []).filter(x => x.status === 'pending').length; o.latest = n.filter(x => !x.read).slice(0, 3); } return o; };
A.save = async (b, ctx) => {
  if (ctx.suspended && ctx.role !== 'platform') return [403, { err: 'suspended' }];
  if (!b.data || typeof b.data !== 'object' || JSON.stringify(b.data).length > 4e6) return [400, { err: 'Bad or too large data.' }];
  for (let i = 0; i < 5; i++) {
    const row = await getB(ctx.tid); if (!row) return [404, { err: 'No data.' }]; const conflict = b.base !== row.ver, M = applyRules(ctx.role, row.d, b.data, conflict);
    if (await kcas(bk(ctx.tid), row.ver, { ver: row.ver + 1, d: M })) return { v: row.ver + 1, merged: conflict, data: conflict ? await viewOf(ctx, M) : undefined };
  }
  return [409, { err: 'Busy, try again.' }];
};
A.viewAll = async (b, ctx) => { if (ctx.role !== 'platform') return [403, { err: 'Not allowed.' }]; const o = {}; for (const r of (ctx.row.d.tenants || [])) { const t = await getB(r.id); if (t) o[r.id] = maskMp(strip(JSON.parse(JSON.stringify(t.d)))); } return { tenants: o }; };
A.mkT = async (b, ctx) => {
  if (ctx.role !== 'platform') return [403, { err: 'Not allowed.' }]; const em = lc(b.email), bad = pwBad(b.pw); if (!b.spa || !b.owner || !em.includes('@')) return [400, { err: 'Enter the spa, owner and a valid email.' }]; if (bad) return [400, { err: bad }];
  if (!(await emailFree(em))) return [409, { err: 'That email is already used.' }];
  const tid = await createTenant({ spa: b.spa, owner: b.owner, email: em, phone: b.phone, fee: b.fee, setup: b.setup, due: b.due }, await hashPw(b.pw), b.mc !== 0); await audit('', ctx.e, 'Client created: ' + b.spa); return { tid };
};
A.approve = async (b, ctx) => {
  if (ctx.role !== 'platform') return [403, { err: 'Not allowed.' }]; const q = (ctx.row.d.reqs || []).find(x => x.id === b.id); if (!q) return [404, { err: 'Request not found.' }]; if (q.status === 'approved') return [409, { err: 'Already approved.' }]; if (q.agr !== 'signed') return [400, { err: 'Share the agreement and mark it signed first.' }];
  const r = await kget('req:' + q.id); if (!r) return [404, { err: 'Request password missing.' }]; const em = lc(q.email); if (await kget('acct:' + em)) return [409, { err: 'That email is already used.' }];
  const p = await getB(''), pl = (p.d.plan) || {}; const tid = await createTenant({ ...q, fee: pl.fee, setup: pl.setup, due: pl.due }, r.h, false);
  await updB('', d => { const x = (d.reqs || []).find(y => y.id === q.id); if (x) { x.status = 'approved'; x.tid = tid; } return d; }); await kdel('req:' + q.id); await kdel('reqx:' + em); await audit('', ctx.e, 'Approved: ' + q.spa); return { tid };
};
A.reject = async (b, ctx) => { if (ctx.role !== 'platform') return [403, { err: 'Not allowed.' }]; await updB('', d => { const x = (d.reqs || []).find(y => y.id === b.id); if (x) x.status = 'rejected'; return d; }); await audit('', ctx.e, 'Rejected request'); return { ok: true }; };
A.notifRead = async (b, ctx) => { if (ctx.role !== 'platform') return [403, { err: 'Not allowed.' }]; await updB('', d => { (d.notifs || []).forEach(n => n.read = true); return d; }); return { ok: true }; };
A.credSet = async (b, ctx) => {
  const em = lc(b.email), old = lc(b.oldEmail || b.email), pf = ctx.role === 'platform', mg = ctx.role === 'manager'; if (!pf && !mg) return [403, { err: 'Not allowed.' }];
  let ac = await kget('acct:' + old); const tid = pf ? (b.tid || (ac && ac.tid) || '') : ctx.tid;
  if (ac && (ac.tid === '' || (!pf && ac.tid !== ctx.tid))) return [403, { err: 'Not allowed.' }];
  if (!ac) { if (!tid) return [400, { err: 'Missing spa.' }]; if (!b.uid || !b.pw) return [400, { err: 'Enter a password.' }]; if (!(await emailFree(em))) return [409, { err: 'That email is already used.' }]; ac = { email: em, uid: b.uid, tid, h: '', tv: 0, mc: 0, mfa: null }; }
  else if (em !== old) { if (!(await emailFree(em))) return [409, { err: 'That email is already used.' }]; await kdel('acct:' + old); ac.email = em; }
  if (b.pw) { const bad = pwBad(b.pw); if (bad) return [400, { err: bad }]; ac.h = await hashPw(b.pw); ac.tv++; ac.mc = b.mc ? 1 : 0; }
  if (b.mfaReset) { ac.mfa = null; ac.tv++; }
  await kput('acct:' + em, ac); await audit(ac.tid, ctx.e, 'Credentials updated for ' + em); return { ok: true };
};
A.credDel = async (b, ctx) => { const em = lc(b.email), ac = await kget('acct:' + em); if (ac && ac.tid && (ctx.role === 'platform' || (ctx.role === 'manager' && ac.tid === ctx.tid))) { await kdel('acct:' + em); await audit(ac.tid, ctx.e, 'Account removed ' + em); } return { ok: true }; };
A.chpw = async (b, ctx) => {
  const ac = ctx.ac, bad = pwBad(b.n); if (bad) return [400, { err: bad }];
  if (!b.forced || !ac.mc) { const rl = await rlCheck('cp:' + ctx.e, 5, 15 * 60e3); if (rl.blocked) return [429, { err: 'Too many attempts.', retryAfterSeconds: rl.retry }]; if (!(await checkPw(String(b.o || ''), ac.h))) { await rlHit(rl); return [400, { err: 'Current password is not correct.' }]; } }
  if (await checkPw(b.n, ac.h)) return [400, { err: 'Choose a different password.' }];
  ac.h = await hashPw(b.n); ac.tv++; ac.mc = 0; await kput('acct:' + ctx.e, ac); await audit(ac.tid, ctx.e, 'Password changed'); await mail(ctx.e, 'Your DK SPA POS password was changed', '<p>Your password was just changed. If this was not you, contact DK Global Tech immediately.</p>'); return { token: issue(ac) };
};
A.mfaEnrol = async (b, ctx) => { const ac = ctx.ac; if (ac.mfa && ac.mfa.on) return [409, { err: 'Already enabled.' }]; const sec = b32enc(crypto.randomBytes(20)); ac.mfa = { on: false, secret: sec, rec: [] }; await kput('acct:' + ctx.e, ac); return { secret: sec, uri: `otpauth://totp/DK%20SPA%20POS:${enc(ctx.e)}?secret=${sec}&issuer=DK%20SPA%20POS` }; };
A.mfaOn = async (b, ctx) => { const ac = ctx.ac; if (!ac.mfa || !ac.mfa.secret) return [400, { err: 'Start again.' }]; if (!totpOk(ac.mfa.secret, b.code)) return [400, { err: 'Wrong code. Check the time on your phone.' }]; const codes = Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex')); ac.mfa.on = true; ac.mfa.rec = codes.map(sha); await kput('acct:' + ctx.e, ac); await audit(ac.tid, ctx.e, 'MFA turned on'); await mail(ctx.e, 'Two-step login turned on', '<p>Two-step login was turned on for your DK SPA POS account.</p>'); return { codes }; };
A.mfaOff = async (b, ctx) => { if (ctx.role === 'platform') return [403, { err: 'The platform owner must keep two-step login on.' }]; const ac = ctx.ac; if (!(await checkPw(String(b.pw || ''), ac.h))) return [400, { err: 'Password is not correct.' }]; ac.mfa = null; await kput('acct:' + ctx.e, ac); await audit(ac.tid, ctx.e, 'MFA turned off'); await mail(ctx.e, 'Two-step login turned off', '<p>Two-step login was turned off for your DK SPA POS account.</p>'); return { ok: true }; };
A.logoutAll = async (b, ctx) => { ctx.ac.tv++; await kput('acct:' + ctx.e, ctx.ac); return { ok: true }; };


/* ----- M-Pesa: send the payment prompt, then watch for the result ----- */
A.stk = async (b, ctx, ip, req) => {
  if (!ctx.tid) return [403, { err: 'Open a spa account to take payments.' }];
  if (ctx.suspended) return [403, { err: 'This account is suspended.' }];
  const u = (ctx.row.d.users || []).find(x => x.id === ctx.uid) || {};
  if (!(ctx.role === 'manager' || (u.perms || []).includes('mpesa') || (u.perms || []).includes('pos'))) return [403, { err: 'You do not have the right to take payments.' }];
  const c = openMp(ctx.row.d.mp); if (mpMissing(c)) return [400, { err: 'Daraja settings are incomplete. The manager must finish them in M-Pesa > Edit Daraja settings.' }];
  if (c.env === 'production' && c.sc === '174379') return [400, { err: 'Sandbox test shortcode 174379 cannot be used in Production. Enter your own Paybill or Till.' }];
  const phone = ph254(b.phone), amount = Math.round(+b.amount);
  if (!/^254[17]\d{8}$/.test(phone)) return [400, { err: 'Enter a valid Safaricom number.' }];
  if (!(amount >= 1 && amount <= 250000)) return [400, { err: 'Amount must be between 1 and 250,000.' }];
  const rl = await rlCheck('stk:' + ctx.tid, 15, 10 * 60e3); if (rl.blocked) return [429, { err: 'Too many payment prompts. Wait a few minutes.', retryAfterSeconds: rl.retry }];
  await rlHit(rl);
  const id = uid(), host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const cbTok = sign({ k: 'cb', t: ctx.tid, i: id, exp: now() + 3 * 3600e3 }), cbUrl = `https://${host}/api/s?cb=${cbTok}`;
  const ts = stamp(); let j;
  try {
    const tok = await dToken(c);
    const r = await fetch(DARAJA(c.env) + '/mpesa/stkpush/v1/processrequest', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ BusinessShortCode: c.sc, Password: Buffer.from(c.sc + c.pk + ts).toString('base64'), Timestamp: ts, TransactionType: c.tt || 'CustomerPayBillOnline', Amount: amount, PartyA: phone, PartyB: c.tt === 'CustomerBuyGoodsOnline' ? c.till : c.sc, PhoneNumber: phone, CallBackURL: cbUrl, AccountReference: clip(b.ref || c.ar || 'DKSPAPOS', 12) || 'DKSPAPOS', TransactionDesc: clip(c.td || 'Payment', 13) || 'Payment' }) });
    j = await r.json().catch(() => ({}));
  } catch (e) { console.error('stk', e.message); return [502, { err: 'Could not reach Safaricom. Check the Daraja keys and try again.' }]; }
  if (String(j.ResponseCode) !== '0') return [502, { err: clip(j.errorMessage || j.CustomerMessage || j.ResponseDescription || 'Safaricom did not accept the request. Check the Daraja settings.', 160) }];
  await kput('mp:' + id, { id, tid: ctx.tid, st: 'pending', phone, amount, ref: clip(b.ref, 30), cid: j.CheckoutRequestID, mid: j.MerchantRequestID, at: now(), by: ctx.e });
  await audit(ctx.tid, ctx.e, `STK prompt sent: KES ${amount} to ${phone.slice(0, 6)}***${phone.slice(-2)}`);
  return { id };
};
A.stkStatus = async (b, ctx) => {
  const rec = await kget('mp:' + clip(b.id, 20)); if (!rec || rec.tid !== ctx.tid) return [404, { err: 'Payment not found.' }];
  if (rec.st === 'pending' && now() - rec.at > 25e3 && now() - (rec.lq || 0) > 8e3) { // callback is late: ask Safaricom directly
    rec.lq = now(); const c = openMp(ctx.row.d.mp);
    try {
      const ts = stamp(), tok = await dToken(c);
      const r = await fetch(DARAJA(c.env) + '/mpesa/stkpushquery/v1/query', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ BusinessShortCode: c.sc, Password: Buffer.from(c.sc + c.pk + ts).toString('base64'), Timestamp: ts, CheckoutRequestID: rec.cid }) });
      const j = await r.json().catch(() => ({}));
      if (j.ResultCode !== undefined && j.ResultCode !== null && j.ResultCode !== '') { if (String(j.ResultCode) === '0') { rec.st = 'paid'; rec.rc = rec.rc || ''; } else { rec.st = 'failed'; rec.err = clip(j.ResultDesc || 'Payment was not completed.', 120); } }
    } catch (e) { }
    await kput('mp:' + rec.id, rec);
  }
  return { st: rec.st, rc: rec.rc || '', err: rec.err || '', amount: rec.amount };
};

/* ----- Public: list of spas, and online booking ----- */
let SPC = { t: 0, v: null };
const isReady = pub => !!(pub && pub.ready && +pub.until > now());
async function listedSpas() {
  if (SPC.v && now() - SPC.t < 20e3) return SPC.v;
  const m = await getB(''), out = [];
  for (const tr of ((m && m.d.tenants) || [])) {
    if (tr.status !== 'active' || !tr.ver) continue;
    const row = await getB(tr.id); if (!row || !row.d.pub || !row.d.pub.on) continue;
    const d = row.d, pub = d.pub, bd = d.bd || {}, wa = ph254(d.wa || bd.phone || '');
    out.push({
      id: tr.id, name: clip(d.biz || tr.spa, 80), place: clip([bd.addr, bd.town].filter(Boolean).join(', '), 140), hrs: clip(bd.hrs, 60), wa, cur: clip(d.cur || 'KES', 4),
      ready: isReady(pub), until: isReady(pub) ? Math.min(+pub.until, now() + 8 * 3600e3) : 0,
      styles: (pub.styles || []).slice(0, 8).map(x => ({ n: clip(x.n, 60), p: Math.max(0, Math.round(+x.p || 0)), i: httpsUrl(x.i) })).filter(x => x.n),
      services: (d.services || []).slice(0, 20).map(x => ({ id: x.id, n: clip(x.name, 60), p: Math.round(+x.price || 0), d: +x.dur || 30 }))
    });
  }
  out.sort((a, b) => (b.ready - a.ready) || a.name.localeCompare(b.name));
  SPC = { t: now(), v: out }; return out;
}
A.spas = async (b, req, ip) => {
  const rl = await rlCheck('sp:' + ip, 120, 3600e3); if (rl.blocked) return [429, { err: 'Please wait a little and try again.', retryAfterSeconds: rl.retry }];
  await rlHit(rl); return { spas: await listedSpas() };
};
A.book = async (b, req, ip) => {
  const rl = await rlCheck('bk:' + ip, 10, 3600e3); if (rl.blocked) return [429, { err: 'Too many booking requests from this network. Try again later.', retryAfterSeconds: rl.retry }];
  const name = clip(b.name, 60), phone = clip(b.phone, 20), ph = ph254(phone), date = String(b.date || ''), time = String(b.time || ''), tid = clip(b.tid, 40);
  if (name.length < 2 || !ph) return [400, { err: 'Enter your name and a valid phone number.' }];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < todayEAT() || date > new Date(now() + 3 * 3600e3 + 90 * 864e5).toISOString().slice(0, 10)) return [400, { err: 'Pick a date from today up to 90 days ahead.' }];
  if (toMin(time) < 0 || toMin(time) > 1439) return [400, { err: 'Pick a valid time.' }];
  const m = await getB(''), tr = m && (m.d.tenants || []).find(x => x.id === tid);
  if (!tr || tr.status !== 'active' || !tr.ver) return [404, { err: 'This spa is not taking online bookings.' }];
  await rlHit(rl);
  for (let i = 0; i < 5; i++) {
    const row = await getB(tid); if (!row || !row.d.pub || !row.d.pub.on) return [404, { err: 'This spa is not taking online bookings.' }];
    const d = JSON.parse(JSON.stringify(row.d)); d.bookings = d.bookings || []; d.clients = d.clients || []; d.log = d.log || [];
    const svc = (d.services || []).find(x => x.id === b.svc) || (d.services || [])[0]; if (!svc || !(d.staff || []).length) return [409, { err: 'This spa has not finished setting up.' }];
    if (d.bookings.filter(x => x.pub && x.status === 'booked').length >= 100) return [429, { err: 'This spa has many pending requests. Please call them.' }];
    if (d.bookings.some(x => x.pub && x.status === 'booked' && x.date === date && x.time === time && ph254((d.clients.find(c => c.id === x.cl) || {}).phone) === ph)) return { ok: true, dup: true, spa: clip(d.biz, 80) };
    const s0 = toMin(time), e0 = s0 + (+svc.dur || 30), dur = bk2 => ((d.services || []).find(x => x.id === bk2.svc) || {}).dur || 30;
    const fr = d.staff.find(x => !d.bookings.some(k => k.status !== 'cancelled' && k.st === x.id && k.date === date && s0 < toMin(k.time) + dur(k) && toMin(k.time) < e0));
    if (!fr) return [409, { err: 'That time is fully booked. Please pick another time.' }];
    let cl = d.clients.find(x => x.phone && ph254(x.phone) === ph); if (!cl) { cl = { id: uid(), name, phone, notes: '' }; d.clients.push(cl); }
    const style = clip(b.style, 60), note = clip(b.note, 120);
    d.bookings.push({ id: uid(), cl: cl.id, svc: svc.id, st: fr.id, date, time, status: 'booked', src: 'online', pub: 1, note: [style && 'Style: ' + style, note].filter(Boolean).join(' · ') });
    d.log.unshift({ t: eat().toISOString().replace('T', ' ').slice(0, 19), d: todayEAT(), u: 'Online client', a: `Booking (online): ${name}` }); d.log.length = Math.min(d.log.length, 3000);
    if (await kcas(bk(tid), row.ver, { ver: row.ver + 1, d })) {
      await mail(tr.email, 'New online booking – ' + d.biz, `<p><b>${E(name)}</b> (${E(phone)}) asked to book <b>${E(svc.name)}</b> on ${E(date)} at ${E(time)}.</p><p>It is in your Bookings list.</p>`);
      return { ok: true, spa: clip(d.biz, 80), wa: ph254(d.wa || (d.bd || {}).phone || ''), svc: clip(svc.name, 60) };
    }
  }
  return [409, { err: 'Busy, please try again.' }];
};

/* ----- Safaricom calls this when the customer pays or cancels ----- */
async function mpesaCallback(req, res) {
  const ok = () => res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
  try {
    const p = unsign(String(req.query.cb || '')); if (!p || p.k !== 'cb') return ok();
    let b = req.body; if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
    const cb = b && b.Body && b.Body.stkCallback; const rec = await kget('mp:' + p.i);
    if (!cb || !rec || rec.tid !== p.t || rec.cid !== cb.CheckoutRequestID) return ok();
    if (String(cb.ResultCode) === '0') {
      const it = {}; ((cb.CallbackMetadata || {}).Item || []).forEach(x => { it[x.Name] = x.Value; });
      rec.st = 'paid'; rec.rc = clip(it.MpesaReceiptNumber, 20); rec.paid = +it.Amount || rec.amount; await kput('mp:' + rec.id, rec); await audit(rec.tid, 'M-Pesa', `Payment received: KES ${rec.paid} (${rec.rc})`);
    } else if (rec.st === 'pending') { rec.st = 'failed'; rec.err = clip(cb.ResultDesc || 'Payment was not completed.', 120); await kput('mp:' + rec.id, rec); }
  } catch (e) { console.error('cb', e.message); }
  return ok();
}

const PUBLIC = new Set(['ping', 'setup', 'login', 'mfa', 'signup', 'otpReq', 'otpUse', 'recover', 'spas', 'book']);
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.query && req.query.cb) return mpesaCallback(req, res);
  const out = (c, o, h) => { if (h) for (const k in h) res.setHeader(k, h[k]); res.status(c).json(o); };
  try {
    if (req.method === 'GET') { const cfg = !!(SB() && KEY()); let table = false, done = false; if (cfg) { try { await kget('ping'); table = true; done = !!(await getB('')); } catch (e) { } } return out(200, { ok: true, service: 'DK SPA POS API', supabaseKeys: cfg, kvTableReachable: table, adminSetupCode: !!process.env.ADMIN_SETUP_CODE, platformSetupDone: done, emailAlerts: !!process.env.RESEND_API_KEY }); }
    if (req.method !== 'POST') return out(405, { err: 'POST or GET only' });
    if (!SB() || !KEY()) return out(500, { err: 'Server is not configured (Supabase environment variables missing).' });
    let b = req.body; if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } } b = b || {};
    const fn = A[b.a]; if (!fn) return out(400, { err: 'Unknown action' });
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    let r; if (PUBLIC.has(b.a)) r = await fn(b, req, ip); else { const ctx = await authed(req); if (!ctx) return out(401, { err: 'Please log in again.' }); if (ctx.ac.mc && !['chpw', 'load', 'poll'].includes(b.a)) return out(403, { err: 'Choose a new password first.' }); r = await fn(b, ctx, ip, req); }
    if (Array.isArray(r)) return out(r[0], r[1], r[2]); return out(200, r);
  } catch (e) { console.error(e); return out(500, { err: 'Server error. Please try again.' }); }
};
