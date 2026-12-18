import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const BUCKET = 'scholarbridge-documents';
const MAX_FILE = 10 * 1024 * 1024;
const MIME_EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
const STATUS = ['Not Started','Documents Pending','Ready to Apply','Application Submitted','Under Review','Approved','Rejected','Renewal Required'];
const SUPPORTED_FIELDS = [
  ['email', 'email'], ['name', 'name'], ['full_name', 'name'], ['course', 'course'],
  ['state', 'state'], ['district', 'district'], ['certificate', 'certificate number'],
  ['income', 'income'], ['percentage', 'marks percentage'], ['cgpa', 'CGPA'],
];

function config() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error('Supabase URL or publishable key is missing in Vercel Production environment variables.');
  return { url, key };
}
function client(token) {
  const { url, key } = config();
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false }, ...(token ? { global: { headers: { Authorization: `Bearer ${token}` } } } : {}) });
}
function noCache(res) { res.setHeader('Cache-Control', 'no-store, max-age=0'); }
function send(res, status, body) { noCache(res); return res.status(status).json(body); }
function safeError(error) {
  const msg = String(error?.message || error || 'Request could not be completed.');
  return msg.slice(0, 240);
}
function cookieSecure(req) {
  return (req.headers['x-forwarded-proto'] || '').toString().split(',')[0].trim() === 'https';
}
function sessionCookie(session, req) {
  const value = Buffer.from(JSON.stringify({ access_token: session.access_token, refresh_token: session.refresh_token, expires_at: session.expires_at || Math.floor(Date.now()/1000) + (session.expires_in || 3600) })).toString('base64url');
  const secure = cookieSecure(req) ? '; Secure' : '';
  return `sb_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=1209600${secure}`;
}
function clearCookie(req) {
  return `sb_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecure(req) ? '; Secure' : ''}`;
}
function readCookie(req) {
  const raw = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('sb_session='))?.slice(11);
  if (!raw) return null;
  try { return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); } catch { return null; }
}
function bearer(req) { return (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1] || null; }
function sessionFor(req) {
  const token = bearer(req);
  if (token) return { access_token: token, refresh_token: null };
  return readCookie(req);
}
async function authContext(req, res) {
  const stored = sessionFor(req);
  if (!stored?.access_token) return { error: 'Please sign in.', status: 401 };
  const auth = client();
  let { data, error } = await auth.auth.getUser(stored.access_token);
  let session = stored;
  if ((error || !data?.user) && stored.refresh_token) {
    const refreshed = await auth.auth.refreshSession({ refresh_token: stored.refresh_token });
    if (!refreshed.error && refreshed.data.session) {
      session = refreshed.data.session;
      res.setHeader('Set-Cookie', sessionCookie(session, req));
      data = { user: refreshed.data.user };
      error = null;
    }
  }
  if (error || !data?.user) return { error: 'Your sign-in session expired. Please sign in again.', status: 401 };
  return { user: data.user, session, db: client(session.access_token) };
}
function validName(name) {
  const base = String(name || 'document').split(/[\\/]/).pop().replace(/[\u0000-\u001f<>:"|?*]+/g, '_').slice(0, 120);
  return base || 'document';
}
function fileExt(name, mime) { return MIME_EXT[mime] || String(name).toLowerCase().split('.').pop(); }
function detectMagic(buffer, mime) {
  if (mime === 'application/pdf') return buffer.subarray(0,5).toString() === '%PDF-';
  if (mime === 'image/png') return buffer.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  if (mime === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  return false;
}
function extractFields(text) {
  const out = [];
  const clean = String(text || '').slice(0, 12000);
  for (const [key,label] of SUPPORTED_FIELDS) {
    const re = new RegExp(`(?:^|\\n|\\b)${key.replace('_','[ _-]?')}\\s*[:#-]\\s*([^\\n]{2,100})`, 'i');
    const m = clean.match(re);
    if (m && !out.some(x => x.label === label)) out.push({ label, value: m[1].trim().replace(/\s+/g,' ').slice(0,100) });
  }
  return out;
}
function normalize(s) { return String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim(); }
function compareFields(fields, profile) {
  const checks = [];
  const profileMap = { name: profile?.full_name, course: profile?.course, state: profile?.state, district: profile?.district };
  for (const f of fields) {
    const k = f.label === 'name' ? 'name' : f.label;
    const expected = profileMap[k];
    if (!expected) checks.push({ field:f.label, result:'not_in_profile' });
    else checks.push({ field:f.label, result: normalize(expected) === normalize(f.value) ? 'match' : 'needs_review' });
  }
  return checks;
}
async function documentList(db, uid) {
  return db.from('documents').select('id,name,mime_type,size_bytes,sha256,status,report,extracted,object_key,created_at').eq('user_id', uid).order('created_at', { ascending:false });
}

export default async function handler(req, res) {
  const path = (Array.isArray(req.query.path) ? req.query.path : [req.query.path || '']).join('/');
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  try {
    const { url, key } = config();
    if (path === 'config' && req.method === 'GET') return send(res, 200, { url, publishableKey:key });
    const anon = client();

    if (path === 'auth/register' && req.method === 'POST') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!email || String(body.password || '').length < 10) return send(res, 400, { error:'Enter a valid email and a password with at least 10 characters.' });
      const { data, error } = await anon.auth.signUp({ email, password:body.password, options:{ data:{ full_name:String(body.name || '').trim().slice(0,120) } } });
      if (error) return send(res, 400, { error:safeError(error) });
      if (!data.session) return send(res, 200, { user:{id:data.user?.id,email:data.user?.email}, emailVerification:'Check your email for the confirmation link, then sign in.' });
      res.setHeader('Set-Cookie', sessionCookie(data.session, req));
      return send(res, 200, { user:{id:data.user.id,email:data.user.email}, session:data.session });
    }
    if (path === 'auth/login' && req.method === 'POST') {
      const { data, error } = await anon.auth.signInWithPassword({ email:String(body.email || '').trim().toLowerCase(), password:String(body.password || '') });
      if (error) return send(res, 401, { error:safeError(error) });
      res.setHeader('Set-Cookie', sessionCookie(data.session, req));
      return send(res, 200, { user:{id:data.user.id,email:data.user.email}, session:data.session });
    }
    if (path === 'auth/refresh' && req.method === 'POST') {
      const old = readCookie(req);
      const refreshToken = body.refresh_token || old?.refresh_token;
      if (!refreshToken) return send(res, 401, { sessionExpired:true, error:'Session expired. Sign in again.' });
      const { data, error } = await anon.auth.refreshSession({ refresh_token:refreshToken });
      if (error || !data.session) { res.setHeader('Set-Cookie', clearCookie(req)); return send(res, 401, { sessionExpired:true, error:safeError(error) }); }
      res.setHeader('Set-Cookie', sessionCookie(data.session, req));
      return send(res, 200, { session:data.session });
    }
    if (path === 'auth/logout' && req.method === 'POST') {
      const s = sessionFor(req);
      if (s?.access_token) await client(s.access_token).auth.signOut({ scope:'local' }).catch(()=>{});
      res.setHeader('Set-Cookie', clearCookie(req));
      return send(res, 200, { ok:true });
    }

    const ctx = await authContext(req, res);
    if (ctx.error) return send(res, ctx.status, { error:ctx.error });
    const { user, session, db } = ctx;
    if (path === 'me' && req.method === 'GET') {
      const [profile, saved, apps, docs] = await Promise.all([
        db.from('profiles').select('*').eq('id',user.id).maybeSingle(),
        db.from('saved_schemes').select('scheme_id').eq('user_id',user.id),
        db.from('applications').select('scheme_id,status,notes').eq('user_id',user.id),
        documentList(db,user.id),
      ]);
      const err = [profile,saved,apps,docs].find(r=>r.error)?.error;
      if (err) return send(res, 400, { error:safeError(err) });
      return send(res, 200, { user:{id:user.id,email:user.email}, session, profile:{state:'',district:'',level:'',course:'',category:'',income:'',language:'en',...(profile.data || {})}, saved:(saved.data||[]).map(x=>x.scheme_id), applications:(apps.data||[]).map(x=>({id:x.scheme_id,status:x.status,notes:x.notes})), documents:(docs.data||[]).map(x=>({id:x.id,name:x.name,size:x.size_bytes,status:x.status,report:x.report,extracted:x.extracted,createdAt:x.created_at})) });
    }
    if (path === 'saved' && req.method === 'PUT') {
      const ids = [...new Set((Array.isArray(body.ids)?body.ids:[]).map(Number).filter(x=>Number.isInteger(x)&&x>=0))];
      const {error:delErr}=await db.from('saved_schemes').delete().eq('user_id',user.id);
      if(delErr) return send(res,400,{error:safeError(delErr)});
      if(ids.length){const {error}=await db.from('saved_schemes').insert(ids.map(scheme_id=>({user_id:user.id,scheme_id})));if(error)return send(res,400,{error:safeError(error)});}
      return send(res,200,{ok:true});
    }
    if (path === 'profile' && req.method === 'PUT') {
      const values={id:user.id,full_name:String(body.name||body.full_name||user.user_metadata?.full_name||'').trim().slice(0,120),state:String(body.state||'').slice(0,100),district:String(body.district||'').slice(0,100),study_level:String(body.level||body.study_level||'').slice(0,80),course:String(body.course||'').slice(0,120),category:String(body.category||'').slice(0,80),income_range:String(body.income||body.income_range||'').slice(0,80),language:String(body.language||'en').slice(0,8),updated_at:new Date().toISOString()};
      const {error}=await db.from('profiles').upsert(values,{onConflict:'id'});if(error)return send(res,400,{error:safeError(error)});return send(res,200,{ok:true});
    }
    if (path === 'applications' && req.method === 'PUT') {
      const row={user_id:user.id,scheme_id:Number(body.id),status:STATUS.includes(body.status)?body.status:'Not Started',notes:String(body.notes||'').slice(0,500),updated_at:new Date().toISOString()};
      if(!Number.isInteger(row.scheme_id)||row.scheme_id<0)return send(res,400,{error:'Invalid scholarship listing.'});
      const {error}=await db.from('applications').upsert(row,{onConflict:'user_id,scheme_id'});if(error)return send(res,400,{error:safeError(error)});return send(res,200,{ok:true});
    }
    if (path === 'documents/upload-url' && req.method === 'POST') {
      const name=validName(body.name), mime=String(body.mime_type||''), size=Number(body.size_bytes);
      if(!MIME_EXT[mime]||!Number.isInteger(size)||size<1||size>MAX_FILE)return send(res,400,{error:'Use a PDF, PNG, or JPG file up to 10 MB.'});
      if(body.consent!==true)return send(res,400,{error:'Confirm the document processing consent before upload.'});
      const id=crypto.randomUUID(), objectKey=`${user.id}/${id}.${MIME_EXT[mime]}`;
      const {data,error}=await db.storage.from(BUCKET).createSignedUploadUrl(objectKey,{upsert:false});
      if(error)return send(res,400,{error:safeError(error)});
      return send(res,200,{id,object_key:objectKey,path:data.path,token:data.token});
    }
    if (path === 'documents' && req.method === 'POST') {
      const objectKey=String(body.object_key||'');
      if(!objectKey.startsWith(`${user.id}/`)||objectKey.includes('..'))return send(res,403,{error:'The uploaded file does not belong to this account.'});
      const name=validName(body.name),mime=String(body.mime_type||''),size=Number(body.size_bytes),sha=String(body.sha256||'');
      if(!MIME_EXT[mime]||!Number.isInteger(size)||size<1||size>MAX_FILE||!/^[a-f0-9]{64}$/i.test(sha))return send(res,400,{error:'Document details are invalid or the file is too large.'});
      if(body.consent!==true)return send(res,400,{error:'Consent is required to store and check this document.'});
      const {data:file,error:readError}=await db.storage.from(BUCKET).download(objectKey);
      if(readError||!file)return send(res,400,{error:'Could not read the uploaded file. Try uploading it again.'});
      const buffer=Buffer.from(await file.arrayBuffer());
      if(buffer.length!==size||!detectMagic(buffer,mime)||crypto.createHash('sha256').update(buffer).digest('hex')!==sha.toLowerCase()){
        await db.storage.from(BUCKET).remove([objectKey]);
        return send(res,400,{error:'File integrity check failed. Please reselect the original PDF or image.'});
      }
      const text=String(body.ocr_text||'').slice(0,12000), fields=extractFields(text);
      const {data:profile}=await db.from('profiles').select('full_name,state,district,course').eq('id',user.id).maybeSingle();
      const comparisons=compareFields(fields,profile);
      const mismatchCount=comparisons.filter(x=>x.result==='needs_review').length;
      const status=text.trim()?'Preliminary checks complete · issuer not verified':'Uploaded · OCR needs review · issuer not verified';
      const report={findings:[...(text.trim()?[]:[{message:'No readable text was extracted; review the file manually.'}]),...(mismatchCount?[{message:`${mismatchCount} extracted field(s) differ from the saved profile. Review them manually.`}]:[])],checks:{file_integrity:'passed',profile_comparison:mismatchCount?'needs_review':'completed',issuer_verification:'not_configured'},comparisons,issuerNote:'ScholarBridge does not have an authorized issuer connection. This document has not been verified as genuine.'};
      const extracted={text,method:String(body.ocr_method||'on-device OCR').slice(0,80),fields};
      const {data,error}=await db.from('documents').insert({id:body.id||crypto.randomUUID(),user_id:user.id,object_key:objectKey,name,mime_type:mime,size_bytes:size,sha256:sha.toLowerCase(),status,report,extracted}).select('id').single();
      if(error){await db.storage.from(BUCKET).remove([objectKey]);return send(res,400,{error:safeError(error)});}
      return send(res,200,{ok:true,id:data.id,status,report,extracted});
    }
    const docMatch=path.match(/^documents\/([0-9a-f-]{36})(?:\/(signed-url|file))?$/i);
    if(docMatch&&req.method==='DELETE'&&!docMatch[2]){
      const {data:doc,error}=await db.from('documents').select('object_key').eq('id',docMatch[1]).eq('user_id',user.id).maybeSingle();
      if(error)return send(res,400,{error:safeError(error)});if(!doc)return send(res,404,{error:'Document not found.'});
      const {error:storageError}=await db.storage.from(BUCKET).remove([doc.object_key]);if(storageError)return send(res,400,{error:safeError(storageError)});
      const {error:deleteError}=await db.from('documents').delete().eq('id',docMatch[1]).eq('user_id',user.id);if(deleteError)return send(res,400,{error:safeError(deleteError)});return send(res,200,{ok:true});
    }
    if(docMatch&&req.method==='GET'&&docMatch[2]==='signed-url'){
      const {data:doc,error}=await db.from('documents').select('object_key,name').eq('id',docMatch[1]).eq('user_id',user.id).maybeSingle();
      if(error)return send(res,400,{error:safeError(error)});if(!doc)return send(res,404,{error:'Document not found.'});
      const {data,error:signError}=await db.storage.from(BUCKET).createSignedUrl(doc.object_key,60,{download:doc.name});if(signError)return send(res,400,{error:safeError(signError)});return send(res,200,{url:data.signedUrl});
    }
    return send(res,404,{error:'This backend route is not available.'});
  } catch (error) {
    console.error('ScholarBridge API failure:', path, safeError(error));
    return send(res,500,{error:safeError(error)});
  }
}
