const json = (res, status, body) => {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));
};
const privilegedHeaders = key => key.startsWith('sb_secret_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }

  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !anonKey || !secret) {
    return json(res, 503, { error: 'Staff account creation requires SUPABASE_URL, SUPABASE_ANON_KEY, and the server-only SUPABASE_SECRET_KEY in Vercel.' });
  }

  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!token) return json(res, 401, { error: 'Please sign in again.' });

  const role = ['admin', 'desk1', 'desk2', 'desk3'].includes(req.body?.role) ? req.body.role : '';
  const deskLabel = role === 'admin' ? null : (typeof req.body?.deskLabel === 'string' ? req.body.deskLabel.trim() : '');
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!role) return json(res, 400, { error: 'Choose a valid staff role.' });
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { error: 'Enter a valid staff email address.' });
  if (password.length < 10 || password.length > 128) return json(res, 400, { error: 'Use an initial password between 10 and 128 characters.' });
  if (role !== 'admin' && !new RegExp(`^Desk ${role.slice(-1)}[A-Z]$`).test(deskLabel)) {
    return json(res, 400, { error: `Choose a Desk ${role.slice(-1)} lane such as Desk ${role.slice(-1)}A.` });
  }
  if (role !== 'admin' && !email.endsWith('@kemlanfinancing.com')) return json(res, 400, { error: 'Use the staff member’s @kemlanfinancing.com email address.' });

  const staffHeaders = { apikey: anonKey, Authorization: `Bearer ${token}` };
  const adminHeaders = privilegedHeaders(secret);
  try {
    const currentResponse = await fetch(`${base}/auth/v1/user`, { headers: staffHeaders });
    if (!currentResponse.ok) return json(res, 401, { error: 'Your session has expired. Please sign in again.' });
    const currentUser = await currentResponse.json();

    const permissionResponse = await fetch(`${base}/rest/v1/admin_users?select=role&user_id=eq.${encodeURIComponent(currentUser.id)}&limit=1`, { headers: staffHeaders });
    if (!permissionResponse.ok) return json(res, 502, { error: 'Could not verify staff permissions.' });
    const permissions = await permissionResponse.json();
    if (permissions[0]?.role !== 'admin') return json(res, 403, { error: 'Only an authorized administrator can create staff accounts.' });

    if (deskLabel) {
      const laneResponse = await fetch(`${base}/rest/v1/admin_users?select=user_id&desk_label=eq.${encodeURIComponent(deskLabel)}&limit=1`, { headers: adminHeaders });
      if (!laneResponse.ok) return json(res, 502, { error: 'Could not check whether this desk lane is already assigned.' });
      if ((await laneResponse.json()).length) return json(res, 409, { error: `${deskLabel} is already assigned. Choose the next available letter.` });
    }

    const createResponse = await fetch(`${base}/auth/v1/admin/users`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { staff_role: role, desk_label: deskLabel } })
    });
    const createResult = await createResponse.json().catch(() => ({}));
    if (!createResponse.ok) {
      const duplicate = /already|registered|exists/i.test(createResult.msg || createResult.message || createResult.error_description || createResult.code || '');
      return json(res, duplicate ? 409 : 400, { error: duplicate ? 'That email already has a Kemlan account.' : (createResult.msg || createResult.message || 'Supabase could not create the account. Check the Auth password policy and try again.') });
    }

    const newUserId = createResult.id || createResult.user?.id;
    if (!newUserId) return json(res, 502, { error: 'Supabase created the account but did not return its account ID.' });

    const grantResponse = await fetch(`${base}/rest/v1/admin_users?on_conflict=user_id`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ user_id: newUserId, role, staff_email: email, desk_label: deskLabel })
    });
    if (!grantResponse.ok) {
      // Avoid leaving behind an Auth account that cannot access the staff app.
      const rollback = await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(newUserId)}`, { method: 'DELETE', headers: adminHeaders });
      if (!rollback.ok) console.error('Staff access grant failed and orphan account cleanup also failed:', newUserId);
      return json(res, 502, { error: 'Could not grant dashboard access to the new account. No staff account was retained; verify the staff table and retry.' });
    }

    return json(res, 200, { ok: true, email, role, deskLabel });
  } catch (error) {
    console.error('Staff account creation failed:', error?.message || error);
    return json(res, 502, { error: 'Could not contact the staff account service. Please try again.' });
  }
}
