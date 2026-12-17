import { createClient } from '@supabase/supabase-js';

const supabase = () => {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error('Supabase environment variables are missing.');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
};
const json = (res, status, body) => res.status(status).json(body);
const publicUser = u => u ? ({ id: u.id, email: u.email }) : null;
const userClient = async req => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return { error: 'Please sign in.', status: 401 };
  const client = supabase();
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) return { error: 'Your session expired. Please sign in again.', status: 401 };
  return { client: createClient(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false }
  }), user: data.user };
};
const fail = (res, error, status = 400) => json(res, status, { error: error?.message || String(error) });

export default async function handler(req, res) {
  try {
    const path = (req.query.path || []).join('/');
    const body = req.body || {};
    const root = supabase();
    if (path === 'auth/register' && req.method === 'POST') {
      const { data, error } = await root.auth.signUp({ email: body.email, password: body.password, options: { data: { full_name: body.name || '' } } });
      if (error) return fail(res, error);
      if (!data.session) return json(res, 200, { user: publicUser(data.user), emailVerification: 'Check your email to confirm your account, then sign in.' });
      return json(res, 200, { user: publicUser(data.user), session: data.session });
    }
    if (path === 'auth/login' && req.method === 'POST') {
      const { data, error } = await root.auth.signInWithPassword({ email: body.email, password: body.password });
      if (error) return fail(res, error, 401);
      return json(res, 200, { user: publicUser(data.user), session: data.session });
    }
    if (path === 'auth/refresh' && req.method === 'POST') {
      const { data, error } = await root.auth.refreshSession({ refresh_token: body.refresh_token });
      if (error) return json(res, 401, { sessionExpired: true, error: error.message });
      return json(res, 200, { session: data.session });
    }
    if (path === 'auth/logout' && req.method === 'POST') return json(res, 200, { ok: true });

    const auth = await userClient(req);
    if (auth.error) return json(res, auth.status, { error: auth.error });
    const { client, user } = auth;
    if (path === 'me' && req.method === 'GET') {
      const [profile, saved, applications, documents] = await Promise.all([
        client.from('profiles').select('*').eq('id', user.id).maybeSingle(),
        client.from('saved_schemes').select('scheme_id').eq('user_id', user.id),
        client.from('applications').select('scheme_id,status,notes').eq('user_id', user.id),
        client.from('documents').select('id,name,size_bytes,status,report,extracted,created_at').eq('user_id', user.id)
      ]);
      const err = [profile, saved, applications, documents].find(x => x.error)?.error;
      if (err) return fail(res, err);
      return json(res, 200, { user: publicUser(user), profile: { state:'', district:'', level:'', course:'', category:'', income:'', language:'en', ...(profile.data || {}) }, saved: saved.data.map(x => x.scheme_id), applications: applications.data.map(x => ({ id:x.scheme_id,status:x.status,notes:x.notes })), documents: documents.data.map(x => ({ id:x.id,name:x.name,size:x.size_bytes,status:x.status,report:x.report,extracted:x.extracted,createdAt:x.created_at })) });
    }
    if (path === 'saved' && req.method === 'PUT') {
      const ids = [...new Set((body.ids || []).map(Number).filter(Number.isInteger))];
      const { error: delError } = await client.from('saved_schemes').delete().eq('user_id', user.id);
      if (delError) return fail(res, delError);
      if (ids.length) { const { error } = await client.from('saved_schemes').insert(ids.map(scheme_id => ({ user_id:user.id, scheme_id }))); if (error) return fail(res, error); }
      return json(res, 200, { ok:true });
    }
    if (path === 'profile' && req.method === 'PUT') {
      const row = { id:user.id, full_name:body.name || body.full_name || user.user_metadata?.full_name || '', state:body.state || '', district:body.district || '', study_level:body.level || body.study_level || '', course:body.course || '', category:body.category || '', income_range:body.income || body.income_range || '', language:body.language || 'en', updated_at:new Date().toISOString() };
      const { error } = await client.from('profiles').upsert(row, { onConflict:'id' });
      if (error) return fail(res, error);
      return json(res, 200, { ok:true });
    }
    if (path === 'applications' && req.method === 'PUT') {
      const { error } = await client.from('applications').upsert({ user_id:user.id, scheme_id:Number(body.id), status:body.status || 'Not Started', notes:body.notes || '', updated_at:new Date().toISOString() });
      if (error) return fail(res, error);
      return json(res, 200, { ok:true });
    }
    return json(res, 404, { error:'This feature is not available on the hosted version yet.' });
  } catch (error) { return fail(res, error, 500); }
}
