// Salvataggio online di Ricette Sane: tutto lo stato (ricette, abitudini, allenamenti, spesa) protetto da password.
import { getStore } from '@netlify/blobs';
import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';

const store = () => getStore({ name: 'ricette', consistency: 'strong' });
const json = (d, status = 200) => Response.json(d, { status, headers: { 'cache-control': 'no-store' } });
const sha = s => createHash('sha256').update(s).digest('hex');
const hashPass = p => { const salt = randomBytes(16); return { salt: salt.toString('hex'), hash: scryptSync(p, salt, 64).toString('hex') }; };
const checkPass = (p, a) => timingSafeEqual(scryptSync(p, Buffer.from(a.salt, 'hex'), 64), Buffer.from(a.hash, 'hex'));
async function newToken(s) {
  const t = randomBytes(32).toString('hex');
  const list = (await s.get('tokens', { type: 'json' })) || [];
  list.unshift(sha(t));
  await s.setJSON('tokens', list.slice(0, 20));
  return t;
}
async function authed(req, s) {
  const t = req.headers.get('x-token') || '';
  if (!/^[a-f0-9]{64}$/.test(t)) return false;
  return ((await s.get('tokens', { type: 'json' })) || []).includes(sha(t));
}
async function tooMany(s) { const l = (await s.get('lock', { type: 'json' })) || { n: 0, t: 0 }; return l.n >= 8 && Date.now() - l.t < 15 * 60000; }
async function failed(s) { const l = (await s.get('lock', { type: 'json' })) || { n: 0, t: 0 }; await s.setJSON('lock', { n: Date.now() - l.t > 15 * 60000 ? 1 : l.n + 1, t: Date.now() }); }
const okPass = p => typeof p === 'string' && p.length >= 4 && p.length <= 200;

export default async (req) => {
  const path = new URL(req.url).pathname.replace(/^\/api\//, '');
  const s = store();
  try {
    if (path === 'status') return json({ setup: !!(await s.get('auth', { type: 'json' })) });
    if (path === 'setup' && req.method === 'POST') {
      if (await s.get('auth', { type: 'json' })) return json({ error: 'exists' }, 409);
      const { pass } = await req.json();
      if (!okPass(pass)) return json({ error: 'short' }, 400);
      await s.setJSON('auth', hashPass(pass));
      return json({ token: await newToken(s) });
    }
    if (path === 'login' && req.method === 'POST') {
      if (await tooMany(s)) return json({ error: 'wait' }, 429);
      const a = await s.get('auth', { type: 'json' });
      const { pass } = await req.json();
      if (!a || typeof pass !== 'string' || !checkPass(pass, a)) { await failed(s); return json({ error: 'wrong' }, 401); }
      await s.setJSON('lock', { n: 0, t: 0 });
      return json({ token: await newToken(s) });
    }
    if (path === 'reset' && req.method === 'POST') {
      if (await tooMany(s)) return json({ error: 'wait' }, 429);
      const secret = (process.env.RICETTE_RESET || '').trim();
      if (secret.length < 6) return json({ error: 'no_code' }, 501);
      const { code, pass } = await req.json();
      if (!timingSafeEqual(Buffer.from(sha(String(code || '').trim())), Buffer.from(sha(secret)))) { await failed(s); return json({ error: 'wrong' }, 401); }
      if (!okPass(pass)) return json({ error: 'short' }, 400);
      await s.setJSON('auth', hashPass(pass));
      await s.setJSON('tokens', []);
      return json({ token: await newToken(s) });
    }

    if (!(await authed(req, s))) return json({ error: 'auth' }, 401);

    if (path === 'state' && req.method === 'GET') {
      return json((await s.get('state', { type: 'json' })) || { mt: 0, keys: null });
    }
    if (path === 'state' && req.method === 'PUT') {
      const body = await req.json();
      if (!body || typeof body.mt !== 'number' || !body.keys || typeof body.keys !== 'object') return json({ error: 'bad' }, 400);
      const cur = await s.get('state', { type: 'json' });
      if (cur && cur.mt > body.mt) return json({ error: 'newer', mt: cur.mt }, 409);
      if (cur && cur.keys) {
        // copia di sicurezza delle ultime versioni
        const day = new Date().toISOString().slice(0, 13);
        await s.setJSON('bak/' + day, cur);
        const { blobs } = await s.list({ prefix: 'bak/' });
        const old = blobs.map(b => b.key).sort().slice(0, -24);
        await Promise.all(old.map(k => s.delete(k)));
      }
      await s.setJSON('state', { mt: body.mt, keys: body.keys });
      return json({ ok: true });
    }
    return json({ error: 'not_found' }, 404);
  } catch (e) {
    return json({ error: 'server' }, 500);
  }
};

export const config = { path: '/api/*' };
