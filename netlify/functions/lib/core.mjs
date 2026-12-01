import pg from 'pg';
import bcrypt from 'bcryptjs';
import { SignJWT, jwtVerify } from 'jose';
import { randomBytes, createCipheriv, createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';

const { Pool } = pg;
let pool;
export function env(key) {
  try { return globalThis.Netlify?.env?.get?.(key) || process.env[key]; }
  catch { return process.env[key]; }
}
export function db() {
  if (!pool) {
    const connectionString = env('DATABASE_URL');
    if (!connectionString) throw new Error('DATABASE_URL is not configured.');
    pool = new Pool({ connectionString, ssl: { rejectUnauthorized: true }, max: 4, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
  }
  return pool;
}
export const json = (data, status=200, headers={}) => Response.json(data, { status, headers });
export const fail = (message, status=400) => json({ error: message }, status);
export const sha256 = value => createHash('sha256').update(value).digest('hex');
const sessionKey = () => {
  const secret = env('SESSION_SECRET');
  if (!secret || secret.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters.');
  return new TextEncoder().encode(secret);
};
export async function createSession(user) {
  return new SignJWT({ email: user.email, name: user.full_name || '' }).setProtectedHeader({ alg: 'HS256' }).setSubject(user.id).setIssuedAt().setExpirationTime('7d').sign(sessionKey());
}
export async function getUser(req) {
  const token = (req.headers.get('cookie') || '').split(';').map(x=>x.trim()).find(x=>x.startsWith('if_session='))?.slice(11);
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionKey());
    const r = await db().query('SELECT id,email,full_name FROM app_users WHERE id=$1', [payload.sub]);
    return r.rows[0] || null;
  } catch { return null; }
}
export function sessionCookie(token, secure=true) { return `if_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secure?'; Secure':''}`; }
export function clearSessionCookie(secure=true) { return `if_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure?'; Secure':''}`; }
export function assertSameOrigin(req) {
  const origin = req.headers.get('origin');
  const expected = env('PUBLIC_APP_URL');
  if (origin && expected && new URL(origin).origin !== new URL(expected).origin) throw Object.assign(new Error('Origin not allowed.'), { status: 403 });
}
export function encryptToken(value) {
  const keyHex = env('TOKEN_ENCRYPTION_KEY') || '';
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) throw new Error('TOKEN_ENCRYPTION_KEY must be 64 hex characters.');
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyHex,'hex'), iv);
  const encrypted = Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
  return [iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),encrypted.toString('base64url')].join('.');
}
export function decryptToken(value) {
  const keyHex = env('TOKEN_ENCRYPTION_KEY') || '';
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) throw new Error('TOKEN_ENCRYPTION_KEY is invalid.');
  const [iv,tag,data] = value.split('.'); const decipher = createDecipheriv('aes-256-gcm',Buffer.from(keyHex,'hex'),Buffer.from(iv,'base64url'));
  decipher.setAuthTag(Buffer.from(tag,'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data,'base64url')),decipher.final()]).toString('utf8');
}
export async function passwordHash(password) { return bcrypt.hash(password, 12); }
export async function passwordMatches(password, hash) { return bcrypt.compare(password, hash); }
export function randomState() { return randomBytes(32).toString('base64url'); }
export function secureEqual(a,b) { const x=Buffer.from(a||''); const y=Buffer.from(b||''); return x.length===y.length && timingSafeEqual(x,y); }
export async function metaFetch(path, token, options={}) {
  const base=(env('META_GRAPH_BASE_URL')||'https://graph.instagram.com').replace(/\/$/,'');
  const version=env('META_GRAPH_API_VERSION');
  if (!version || !/^v\d+\.\d+$/.test(version)) throw new Error('Set META_GRAPH_API_VERSION to a currently supported Meta Graph API version.');
  const url=new URL(`${base}/${version}/${path.replace(/^\//,'')}`);
  const headers={ ...(options.headers||{}), Authorization:`Bearer ${token}` };
  const response=await fetch(url,{...options,headers});
  const body=await response.json().catch(()=>({}));
  if(!response.ok) throw Object.assign(new Error(body?.error?.message || `Meta API returned ${response.status}.`),{status:502,metaCode:body?.error?.code});
  return body;
}
export async function accountForUser(userId) {
  const r=await db().query("SELECT * FROM instagram_accounts WHERE user_id=$1 AND status='connected' ORDER BY created_at DESC LIMIT 1",[userId]);
  if(!r.rows[0]) throw Object.assign(new Error('Connect an Instagram professional account first.'),{status:409});
  return {...r.rows[0],access_token:decryptToken(r.rows[0].encrypted_access_token)};
}
export async function audit(userId, action, metadata={}) {
  await db().query('INSERT INTO audit_logs(user_id,action,metadata) VALUES($1,$2,$3)',[userId,action,JSON.stringify(metadata)]);
}
