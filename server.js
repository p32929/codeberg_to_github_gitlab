// c2gg: mirror every Codeberg repo to a GitHub org and a GitLab group.
// Zero dependencies. Run: npm start  (PORT env, default 8987; HOST env, default 127.0.0.1 = this computer only;
// HOST=0.0.0.0 exposes it to the whole network, and then only the password protects it)

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const PORT = Number(process.env.PORT) || 8987;
const HOST = process.env.HOST || '127.0.0.1';
const MAX_WRONG = 5;
const DATA_DIR = path.join(__dirname, 'data');
const TOKENS_FILE = path.join(DATA_DIR, 'tokens.enc');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const CB = 'https://codeberg.org/api/v1';
const GH = 'https://api.github.com';
const GL = 'https://gitlab.com/api/v4';

// ---------- storage ----------

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    // Older saves only had githubOrg / gitlabGroup.
    if (s.meta) {
      s.meta.githubOwner ??= s.meta.githubOrg;
      s.meta.gitlabNamespace ??= s.meta.gitlabGroup;
    }
    return s;
  }
  catch { return { meta: null, done: {}, lastRun: null }; }
}

function writeState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // Write then rename, so a crash mid-write can't leave a half-written file.
  fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 2));
  fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
}

// Tokens are encrypted with AES-256-GCM, key derived from the password with scrypt.
// The password itself is never stored.
function encrypt(obj, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(password, salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const b64 = (b) => b.toString('base64');
  return JSON.stringify({ salt: b64(salt), iv: b64(iv), tag: b64(cipher.getAuthTag()), data: b64(data) });
}

function decrypt(text, password) {
  const box = JSON.parse(text);
  const buf = (s) => Buffer.from(s, 'base64');
  const key = crypto.scryptSync(password, buf(box.salt), 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf(box.iv));
  decipher.setAuthTag(buf(box.tag));
  return JSON.parse(Buffer.concat([decipher.update(buf(box.data)), decipher.final()]).toString('utf8'));
}

function loadTokens(password) {
  if (!fs.existsSync(TOKENS_FILE)) throw new Error('No saved tokens yet.');
  try { return decrypt(fs.readFileSync(TOKENS_FILE, 'utf8'), password); }
  catch { throw new Error('Wrong password.'); }
}

// ---------- API clients ----------

async function call(base, token, method, urlPath, body, timeout = 90000) {
  const headers = { accept: 'application/json', 'user-agent': 'c2gg' };
  if (base === GL) headers['private-token'] = token;
  else headers.authorization = `token ${token}`;
  if (body) headers['content-type'] = 'application/json';
  const site = base === CB ? 'Codeberg' : base === GH ? 'GitHub' : 'GitLab';
  let res;
  try {
    res = await fetch(base + urlPath, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw new Error(e.name === 'TimeoutError' ? `${site} didn't answer within ${timeout / 60000 >= 1 ? `${timeout / 60000} minutes` : `${timeout / 1000} seconds`}.` : `${site} couldn't be reached (${e.message}).`);
  }
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { ok: res.ok, status: res.status, json, headers: res.headers };
}

function clients(t) {
  return {
    cb: (m, p, b, ms) => call(CB, t.codeberg, m, p, b, ms),
    gh: (m, p, b) => call(GH, t.github, m, p, b),
    gl: (m, p, b) => call(GL, t.gitlab, m, p, b),
  };
}

const rejected = (r) => (r.status === 401 ? 'Token is wrong or expired.' : `Token rejected (${errText(r)})`);

function errText(r) {
  const j = r.json;
  const msg = j && typeof j === 'object' ? (j.message || j.error || j) : j;
  return `${r.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`.slice(0, 300);
}

// Accepts a name or a pasted link and returns just the org / group path.
// "https://github.com/orgs/acme/people" -> "acme"; "gitlab.com/groups/acme/sub/-/edit" -> "acme/sub"
function ownerFrom(input, site) {
  let v = String(input || '').trim().replace(/^@/, '');
  v = v.replace(/^[a-z]+:\/\//i, '').replace(/^www\./i, '');
  v = v.replace(new RegExp(`^${site}\\.com/?`, 'i'), '');
  v = v.split(/[?#]/)[0].replace(/\/-\/.*$/, '').replace(/\.git$/, '');
  const parts = v.split('/').filter(Boolean);
  if (parts[0] === (site === 'github' ? 'orgs' : 'groups')) parts.shift();
  return site === 'github' ? (parts[0] || '') : parts.join('/');
}

const enc = encodeURIComponent;

// GitLab paths: letters, digits, _ - . only; no two special chars in a row;
// must not start or end with a special char or end in .git/.atom.
function gitlabPath(name) {
  return name
    .replace(/[^A-Za-z0-9_.-]/g, '-')
    .replace(/([_.-])[_.-]+/g, '$1')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .replace(/\.(git|atom)$/i, '');
}

// ---------- token check ----------

// Pure checks, so they can be tested. Each returns an error text, or null when fine.
const GH_FIX = 'Fix: github.com/settings/tokens → edit the token → tick "workflow" (and "repo"), or make a new classic token. Then press Edit here, paste it and save.';
// scopes = the x-oauth-scopes header; GitHub sends none for fine-grained tokens, and has no API to read their permissions.
function githubScopeError(scopes, token = '') {
  if (scopes === null || /^github_pat_/.test(token)) return "Use a classic token (ghp_…) with repo + workflow; fine-grained tokens can't be checked.";
  const have = scopes.split(',').map((x) => x.trim());
  const missing = ['repo', 'workflow'].filter((x) => !have.includes(x));
  return missing.length ? `Token is missing the ${missing.map((x) => `"${x}"`).join(' and ')} permission. ${GH_FIX}` : null;
}

// expires = GitLab's expires_at ("2026-12-31") or null. Returns { state, days } when it needs attention.
function expiryState(expires, now = Date.now()) {
  if (!expires) return null;
  const days = Math.ceil((Date.parse(`${expires}T23:59:59Z`) - now) / 864e5);
  return days <= 0 ? { state: 'fail', days } : days <= 30 ? { state: 'warn', days } : null;
}

async function checkTokens(t) {
  const { cb, gh, gl } = clients(t);
  const out = {};

  // Codeberg
  out.codeberg = await (async () => {
    if (!t.codeberg) return { state: 'fail', msg: 'Token is empty.' };
    const u = await cb('GET', '/user');
    if (!u.ok) return { state: 'fail', msg: rejected(u) };
    const repos = await cb('GET', '/user/repos?limit=50');
    const first = Array.isArray(repos.json) && repos.json.find((r) => r.owner.login === u.json.login); // must be one we own
    if (first) {
      // An empty body is refused as invalid (400) only when the token may write; 403 means read-only.
      const probe = await cb('POST', `/repos/${first.full_name}/push_mirrors`, {});
      if (probe.status === 401 || probe.status === 403)
        return { state: 'fail', msg: 'Token can read repos but not change them. Give it "repository: Read and write".' };
    }
    return { state: 'ok', msg: `Signed in as ${u.json.login}`, login: u.json.login };
  })();

  // GitHub
  out.github = await (async () => {
    if (!t.github) return { state: 'fail', msg: 'Token is empty.' };
    const u = await gh('GET', '/user');
    if (!u.ok) return { state: 'fail', msg: rejected(u) };
    const bad = githubScopeError(u.headers.get('x-oauth-scopes'), t.github);
    if (bad) return { state: 'fail', msg: bad };
    if (t.githubOrg) {
      const m = await gh('GET', `/user/memberships/orgs/${enc(t.githubOrg)}`);
      if (!m.ok) return { state: 'fail', msg: `Can't reach organization "${t.githubOrg}" (${errText(m)})` };
      if (m.json.role !== 'admin') return { state: 'fail', msg: `You must be an owner of "${t.githubOrg}".` };
    }
    const owner = t.githubOrg || u.json.login;
    const base = `Signed in as ${u.json.login} · copies go to ${t.githubOrg ? `organization ${owner}` : 'your own profile'}`;
    return { state: 'ok', msg: base, login: u.json.login, owner };
  })();

  // GitLab
  out.gitlab = await (async () => {
    if (!t.gitlab) return { state: 'fail', msg: 'Token is empty.' };
    const s = await gl('GET', '/personal_access_tokens/self');
    if (!s.ok) return { state: 'fail', msg: rejected(s) };
    const missing = ['api', 'write_repository'].filter((x) => !s.json.scopes.includes(x));
    if (missing.length) return { state: 'fail', msg: `Token needs: ${missing.join(', ')}.` };
    const u = await gl('GET', '/user');
    let groupId = null;
    if (t.gitlabGroup) {
      const g = await gl('GET', `/groups/${enc(t.gitlabGroup)}`);
      if (!g.ok) return { state: 'fail', msg: `Can't reach group "${t.gitlabGroup}" (${errText(g)})` };
      const mem = await gl('GET', `/groups/${g.json.id}/members/all/${u.json.id}`);
      if (!mem.ok || mem.json.access_level < 40)
        return { state: 'fail', msg: `You need Maintainer or Owner rights in "${t.gitlabGroup}".` };
      groupId = g.json.id;
    }
    const namespace = t.gitlabGroup || u.json.username;
    const where = t.gitlabGroup ? `group ${namespace}` : 'your own profile';
    const ex = expiryState(s.json.expires_at);
    if (ex?.state === 'fail') return { state: 'fail', msg: `Token expired on ${s.json.expires_at}. Make a new one (GitLab avatar → Edit profile → Access tokens), then press Edit here, paste it and save.` };
    const exp = s.json.expires_at ? ` · token expires ${s.json.expires_at}${ex ? ` (${ex.days} day${ex.days > 1 ? 's' : ''} left, make a new one soon)` : ''}` : '';
    return { state: ex ? 'warn' : 'ok', msg: `Signed in as ${u.json.username} · copies go to ${where}${exp}`, expires: s.json.expires_at, namespace, groupId };
  })();

  return out;
}

// ---------- mirroring ----------

const norm = (url) => url.toLowerCase().replace(/\.git$/, '');
// Codeberg reports 1970 as the last update of a mirror that has never pushed.
const synced = (m) => m && Date.parse(m.last_update) > 0;

async function mirrorRepo(api, t, login, name) {
  const notes = [];
  let warn = false; // something worth a look, even if it worked
  const row = { name, github: 'working', gitlab: 'working' };
  const glPath = gitlabPath(name);
  if (glPath !== name) warn = true;
  if (glPath !== name) notes.push(`GitLab doesn't allow this name, so it's saved there as "${glPath}".`);
  row.glPath = glPath;
  let created = false;

  // GitHub copy
  const ghr = await api.gh('GET', `/repos/${enc(t.githubOwner)}/${enc(name)}`);
  if (ghr.status === 404) {
    const c = await api.gh('POST', t.githubOrg ? `/orgs/${enc(t.githubOrg)}/repos` : '/user/repos', { name, private: true });
    if (!c.ok) throw new Error(`GitHub: couldn't create the repo (${errText(c)})`);
    created = true;
  } else if (!ghr.ok) {
    throw new Error(`GitHub: ${errText(ghr)}`);
  } else if (!ghr.json.private) {
    warn = true;
    const p = await api.gh('PATCH', `/repos/${enc(t.githubOwner)}/${enc(name)}`, { private: true });
    notes.push(p.ok ? 'GitHub copy was public, made it private.' : `GitHub copy is public and couldn't be made private (${errText(p)}).`);
  }

  // GitLab copy
  const fullGl = `${t.gitlabNamespace}/${glPath}`;
  const glr = await api.gl('GET', `/projects/${enc(fullGl)}`);
  let glProjectId = glr.json?.id;
  if (glr.status === 404) {
    const c = await api.gl('POST', '/projects', {
      name, path: glPath, visibility: 'private', ...(t.gitlabGroupId && { namespace_id: t.gitlabGroupId }),
    });
    if (!c.ok) throw new Error(`GitLab: couldn't create the project (${errText(c)})`);
    glProjectId = c.json.id;
    created = true;
  } else if (!glr.ok) {
    throw new Error(`GitLab: ${errText(glr)}`);
  } else if (glr.json.visibility !== 'private') {
    warn = true;
    const p = await api.gl('PUT', `/projects/${glr.json.id}`, { visibility: 'private' });
    notes.push(p.ok ? 'GitLab copy was not private, made it private.' : `GitLab copy is not private and couldn't be changed (${errText(p)}).`);
  }

  // Codeberg push mirrors
  const ghUrl = `https://github.com/${t.githubOwner}/${name}.git`;
  const glUrl = `https://gitlab.com/${fullGl}.git`;
  const listMirrors = async () => {
    const r = await api.cb('GET', `/repos/${enc(login)}/${enc(name)}/push_mirrors`);
    if (!r.ok) throw new Error(`Codeberg: couldn't read mirrors (${errText(r)})`);
    const find = (url) => r.json.find((m) => norm(m.remote_address) === norm(url));
    return { gh: find(ghUrl), gl: find(glUrl) };
  };

  let mirrors = await listMirrors();
  const added = [];
  const renewed = [];
  for (const [key, url, user, pass, label] of [
    ['gh', ghUrl, t.githubUser, t.github, 'GitHub'],
    ['gl', glUrl, 'oauth2', t.gitlab, 'GitLab'],
  ]) {
    const old = mirrors[key];
    if (old && !old.last_error) continue;
    if (old) {
      // Codeberg keeps the token inside the mirror, so a broken one is re-made with the token saved now.
      const d = await api.cb('DELETE', `/repos/${enc(login)}/${enc(name)}/push_mirrors/${enc(old.remote_name)}`);
      if (!d.ok) throw new Error(`Codeberg: couldn't replace the broken ${label} mirror (${errText(d)})`);
    }
    const r = await api.cb('POST', `/repos/${enc(login)}/${enc(name)}/push_mirrors`, {
      remote_address: url, remote_username: user, remote_password: pass,
      interval: '8h0m0s', sync_on_commit: true,
    });
    if (!r.ok) throw new Error(`Codeberg: couldn't add the ${label} mirror (${errText(r)})`);
    (old ? renewed : added).push(label);
  }

  const neverRan = !synced(mirrors.gh) || !synced(mirrors.gl);
  if (!added.length && !renewed.length && !created && !neverRan) {
    return { ...row, github: 'ok', gitlab: 'ok', status: warn ? 'warn' : 'skip', msg: ['Already mirrored.', ...notes].join(' '), done: true };
  }
  if (renewed.length) notes.unshift(`Re-made the ${renewed.join(' and ')} mirror${renewed.length > 1 ? 's' : ''} with the saved token.`);
  if (added.length) notes.unshift(`Added ${added.join(' and ')} mirror${added.length > 1 ? 's' : ''}.`);

  // First copy. Codeberg pushes before it answers, one mirror after the other, and stops at the
  // first one that fails, so the other mirror may not have run at all.
  const started = Date.now();
  const sync = await api.cb('POST', `/repos/${enc(login)}/${enc(name)}/push_mirrors-sync`, undefined, 20 * 60000);
  const fresh = (m) => m && Date.parse(m.last_update) >= started - 15000;
  mirrors = await listMirrors();
  if (!fresh(mirrors.gh) && !fresh(mirrors.gl)) {
    if (!sync.ok) throw new Error(`Codeberg: couldn't run the mirrors (${errText(sync)})`);
    notes.push('First copy is still running. Press Start again later to confirm it.');
    return { ...row, github: 'working', gitlab: 'working', status: 'warn', msg: notes.join(' '), done: false };
  }

  const explain = (err, label) => {
    if (!err) return null;
    if (label === 'GitHub' && /workflow/i.test(err))
      return 'GitHub refused it: the repo has GitHub Actions files (.github/workflows) and the GitHub token has no "workflow" permission. Delete that folder on Codeberg or add the permission, then press Start.';
    return `${label} copy failed: ${err.split('\n').filter(Boolean).slice(0, 3).join(' ').slice(0, 300)}`;
  };
  const skipped = (label) => `${label} copy didn't run: Codeberg stops after the first mirror that fails. Fix the other copy's error, then press Start.`;
  const ghErr = fresh(mirrors.gh) ? explain(mirrors.gh.last_error, 'GitHub') : skipped('GitHub');
  const glErr = fresh(mirrors.gl) ? explain(mirrors.gl.last_error, 'GitLab') : skipped('GitLab');
  if (ghErr) notes.push(ghErr);
  if (glErr) notes.push(glErr);
  if (!glErr && !t.gitlabGroupId) {
    // Personal profile: GitLab protects the default branch on first push; let force pushes through.
    const pb = await api.gl('GET', `/projects/${glProjectId}/protected_branches`);
    for (const b of pb.ok ? pb.json : []) {
      if (b.allow_force_push) continue;
      const r = await api.gl('PATCH', `/projects/${glProjectId}/protected_branches/${enc(b.name)}`, { allow_force_push: true });
      if (!r.ok) notes.push(`Couldn't allow force push on GitLab branch "${b.name}" (${errText(r)}).`);
    }
  }
  const failed = ghErr || glErr;
  if (!failed) notes.push('Copied to both.');
  return {
    ...row,
    github: ghErr ? 'error' : 'ok',
    gitlab: glErr ? 'error' : 'ok',
    status: failed ? 'error' : warn ? 'warn' : 'ok',
    msg: notes.join(' '),
    done: !failed,
  };
}

// Look without changing anything: what would mirrorRepo have to do for this repo?
async function planRepo(api, t, login, name) {
  const glPath = gitlabPath(name);
  const todo = [];
  const notes = [];
  if (glPath !== name) notes.push(`GitLab doesn't allow this name, so it's saved there as "${glPath}".`);

  const ghr = await api.gh('GET', `/repos/${enc(t.githubOwner)}/${enc(name)}`);
  if (ghr.status === 404) todo.push('create the GitHub repo');
  else if (!ghr.ok) throw new Error(`GitHub: ${errText(ghr)}`);
  else if (!ghr.json.private) todo.push('make the GitHub copy private');

  const glr = await api.gl('GET', `/projects/${enc(`${t.gitlabNamespace}/${glPath}`)}`);
  if (glr.status === 404) todo.push('create the GitLab project');
  else if (!glr.ok) throw new Error(`GitLab: ${errText(glr)}`);
  else if (glr.json.visibility !== 'private') todo.push('make the GitLab copy private');

  const m = await api.cb('GET', `/repos/${enc(login)}/${enc(name)}/push_mirrors`);
  if (!m.ok) throw new Error(`Codeberg: couldn't read mirrors (${errText(m)})`);
  const find = (url) => m.json.find((x) => norm(x.remote_address) === norm(url));
  const ghM = find(`https://github.com/${t.githubOwner}/${name}.git`);
  const glM = find(`https://gitlab.com/${t.gitlabNamespace}/${glPath}.git`);
  if (!ghM) todo.push('add the GitHub mirror');
  else if (ghM.last_error) todo.push('re-make the GitHub mirror with the saved token (it had an error)');
  else if (!synced(ghM)) todo.push('run the first GitHub copy');
  if (!glM) todo.push('add the GitLab mirror');
  else if (glM.last_error) todo.push('re-make the GitLab mirror with the saved token (it had an error)');
  else if (!synced(glM)) todo.push('run the first GitLab copy');

  return { glPath, todo, notes };
}

async function listRepos(api) {
  const me = await api.cb('GET', '/user');
  if (!me.ok) throw new Error(`Codeberg: ${errText(me)}`);
  const login = me.json.login;
  const names = [];
  for (let page = 1; ; page++) {
    const r = await api.cb('GET', `/user/repos?limit=50&page=${page}`);
    if (!r.ok) throw new Error(`Codeberg: ${errText(r)}`);
    for (const repo of r.json) if (repo.owner.login === login) names.push(repo.name);
    if (r.json.length < 50) break;
  }
  return { login, names: names.sort((a, b) => a.localeCompare(b)) };
}

const sentence = (list) => list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;

const SITE = { codeberg: 'Codeberg', github: 'GitHub', gitlab: 'GitLab' };
let healthy = null; // { key, at }: last all-pass check, reused for 60 s. Failures are never cached.

// Check the saved tokens. Throws on a wrong password or an unreachable site.
async function checkSaved(password, fresh) {
  const t = loadTokens(password);
  const key = fs.readFileSync(TOKENS_FILE, 'utf8');
  if (!fresh && healthy?.key === key && Date.now() - healthy.at < 60000) return healthy.checks;
  const checks = await checkTokens(t);
  healthy = Object.values(checks).every((c) => c.state !== 'fail') ? { key, at: Date.now(), checks } : null;
  return checks;
}

// plan() and run() start with this, so the API can't skip what the page enforces.
async function requireHealthy(password) {
  const bad = Object.entries(await checkSaved(password)).filter(([, c]) => c.state === 'fail');
  if (bad.length) throw new Error(`Can't start until your tokens are fixed. ${bad.map(([k, c]) => `${SITE[k]}: ${c.msg}`).join(' ')}`);
}

// One job at a time, kept in memory and detached from any HTTP request, so the page can come and go.
// ponytail: all events are kept for replay (one job, a few per repo); fine for hundreds of repos.
let job = null; // { id, kind, names, events, done, subs }
const running = () => !!job && !job.done;

function startJob(kind, names, work) {
  const prev = job;
  const j = job = { id: crypto.randomBytes(6).toString('hex'), kind, names, events: [], done: false, subs: new Set() };
  const send = (ev) => { j.events.push(ev); for (const r of j.subs) r.write(JSON.stringify(ev) + '\n'); };
  work(send).catch((e) => send({ type: 'fatal', error: e.message })).finally(() => {
    j.done = true;
    // Refused before doing anything (e.g. bad tokens): don't leave it behind as "the last job".
    if (job === j && j.events.length === 1 && j.events[0].type === 'fatal') job = prev;
    for (const r of j.subs) r.end();
    j.subs.clear();
  });
  return j;
}

// Replay every event so far, then stream live ones until the job ends.
function attach(res, j) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache', 'x-job': j.id });
  for (const ev of j.events) res.write(JSON.stringify(ev) + '\n');
  if (j.done) return res.end();
  j.subs.add(res);
  res.on('close', () => j.subs.delete(res));
}

// Step 1: find out what needs doing. Changes nothing on any site.
async function plan(password, recheck, send) {
  await requireHealthy(password);
  const t = loadTokens(password);
  const api = clients(t);
  const state = readState();

  send({ type: 'phase', text: 'Listing your Codeberg repos…' });
  const { login, names } = await listRepos(api);

  // Forget repos that no longer exist on Codeberg.
  for (const n of Object.keys(state.done)) if (!names.includes(n)) delete state.done[n];

  const look = recheck ? names : names.filter((n) => !state.done[n]);
  send({ type: 'start', total: names.length, todo: look.length, names });

  const todo = [];
  for (const [i, name] of look.entries()) {
    send({ type: 'phase', text: `Checking ${name} (${i + 1} of ${look.length})…` });
    let row;
    try {
      const p = await planRepo(api, t, login, name);
      if (p.todo.length) {
        todo.push(name);
        row = { name, glPath: p.glPath, github: 'pending', gitlab: 'pending', status: 'planned', msg: `Will ${sentence(p.todo)}.` };
      } else {
        state.done[name] = { glPath: p.glPath, at: new Date().toISOString(), note: p.notes.join(' ') };
        row = { name, glPath: p.glPath, github: 'ok', gitlab: 'ok', status: p.notes.length ? 'warn' : 'skip', msg: ['Already mirrored.', ...p.notes].join(' ') };
      }
    } catch (e) {
      todo.push(name);
      row = { name, github: 'error', gitlab: 'error', status: 'error', msg: `Couldn't check: ${e.message}` };
    }
    send({ type: 'row', row });
  }
  writeState(state);
  send({ type: 'plan', total: names.length, todo, already: names.length - todo.length });
}

// Step 2: after the user confirms, do the work for exactly these repos.
async function run(password, names, send) {
  await requireHealthy(password);
  const t = loadTokens(password);
  const api = clients(t);
  const state = readState();

  const me = await api.cb('GET', '/user');
  if (!me.ok) throw new Error(`Codeberg: ${errText(me)}`);
  const login = me.json.login;

  if (t.gitlabGroup) {
    // Let force pushes on Codeberg reach GitLab's protected default branches.
    // (Personal profiles have no group setting; mirrorRepo handles those per project.)
    const g = await api.gl('GET', `/groups/${enc(t.gitlabGroup)}`);
    if (g.ok && !g.json.default_branch_protection_defaults?.allow_force_push) {
      const p = await api.gl('PUT', `/groups/${g.json.id}`, {
        default_branch_protection_defaults: {
          allowed_to_push: [{ access_level: 40 }], allowed_to_merge: [{ access_level: 40 }], allow_force_push: true,
        },
      });
      send({ type: 'phase', text: p.ok ? 'Allowed force push on GitLab default branches.' : `Couldn't allow force push on GitLab (${errText(p)}).` });
    }
  }

  const counts = { skip: 0, ok: 0, warn: 0, error: 0 };
  for (const [i, name] of names.entries()) {
    send({ type: 'row', row: { name, github: 'working', gitlab: 'working', status: 'working', msg: 'Working…' }, index: i + 1, todo: names.length });
    let row;
    try {
      row = await mirrorRepo(api, t, login, name);
    } catch (e) {
      row = { name, github: 'error', gitlab: 'error', status: 'error', msg: e.message, done: false };
    }
    counts[row.status === 'working' ? 'warn' : row.status]++;
    if (row.done) state.done[name] = { glPath: row.glPath || gitlabPath(name), at: new Date().toISOString(), note: row.status === 'warn' ? row.msg : '' };
    else delete state.done[name];
    writeState(state);
    send({ type: 'row', row });
  }

  state.lastRun = new Date().toISOString();
  writeState(state);
  send({ type: 'done', mirrored: Object.keys(state.done).length, counts, lastRun: state.lastRun });
}

// ---------- HTTP ----------

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) { req.removeAllListeners('data'); req.resume(); reject(new Error('Request too large.')); }
    });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function json(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// ---------- lock ----------
// The page is locked until the password is entered once. Then the server keeps it in memory for
// everyone (every tab, reload) until Lock is pressed or the server restarts. It is never written to disk.
// After MAX_WRONG wrong passwords in a row the whole server refuses everything until it is restarted.

let unlocked = null; // the password, or null while locked
let wrong = 0;
let blocked = false;

function countWrong() {
  wrong++;
  if (wrong >= MAX_WRONG) {
    blocked = true;
    unlocked = null;
    console.log(`Blocked after ${MAX_WRONG} wrong passwords. Restart the server to unlock.`);
  }
}

function checkPassword(password) {
  try { loadTokens(String(password || '')); }
  catch { countWrong(); return false; }
  wrong = 0;
  return true;
}

function wrongMsg() {
  return blocked ? 'Too many wrong passwords. The server is now locked. Restart it to try again.'
    : `Wrong password. ${MAX_WRONG - wrong} attempt${MAX_WRONG - wrong === 1 ? '' : 's'} left.`;
}

const hasTokens = () => fs.existsSync(TOKENS_FILE);

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    }

    if (blocked) {
      if (req.url === '/api/state') return json(res, 200, { blocked: true });
      return json(res, 423, { error: wrongMsg(), blocked: true });
    }

    const password = unlocked;

    if (req.method === 'GET' && req.url === '/api/state') {
      if (!hasTokens()) return json(res, 200, { hasTokens: false });
      if (password === null) return json(res, 200, { hasTokens: true, locked: true });
      const s = readState();
      return json(res, 200, { hasTokens: true, meta: s.meta, done: s.done, lastRun: s.lastRun, running: running(), job: job && { id: job.id, kind: job.kind, names: job.names, done: job.done } });
    }

    if (req.method === 'POST' && req.url === '/api/unlock') {
      const b = await readBody(req);
      if (!hasTokens()) return json(res, 400, { error: 'No saved tokens yet.' });
      if (!checkPassword(b.password)) return json(res, 401, { error: wrongMsg(), blocked });
      unlocked = String(b.password);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && req.url === '/api/lock') {
      unlocked = null;
      return json(res, 200, { ok: true });
    }

    // Import: allowed for first-time setup, or when unlocked.
    if (req.method === 'POST' && req.url === '/api/import') {
      if (hasTokens() && password === null) return json(res, 401, { error: 'Locked.' });
      const b = await readBody(req);
      const cfg = b.config;
      if (!cfg || cfg.format !== 'c2gg-config' || typeof cfg.tokens !== 'string' || !cfg.meta)
        return json(res, 400, { error: 'This is not a c2gg config file.' });
      let t;
      try { t = decrypt(cfg.tokens, String(b.password || '')); }
      catch {
        countWrong();
        return json(res, 401, { error: blocked ? wrongMsg() : `Wrong password for this file. ${MAX_WRONG - wrong} attempt${MAX_WRONG - wrong === 1 ? '' : 's'} left.`, blocked });
      }
      wrong = 0;
      if (!t.codeberg || !t.github || !t.gitlab) return json(res, 400, { error: 'The config file is missing tokens.' });
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(TOKENS_FILE, cfg.tokens, { mode: 0o600 });
      writeState({ meta: cfg.meta, done: cfg.done || {}, lastRun: cfg.lastRun || null });
      unlocked = String(b.password);
      return json(res, 200, { ok: true });
    }

    // Save: allowed for first-time setup, or when unlocked.
    if (req.method === 'POST' && req.url === '/api/save') {
      if (hasTokens() && password === null) return json(res, 401, { error: 'Locked.' });
      const b = await readBody(req);
      // Unlocked: an empty token field keeps the saved token. First setup needs all three and a password.
      const old = hasTokens() ? loadTokens(password) : {};
      const pick = (v, k) => String(v || '').trim() || old[k] || '';
      const t = {
        codeberg: pick(b.codeberg, 'codeberg'),
        github: pick(b.github, 'github'),
        githubOrg: ownerFrom(b.githubOrg, 'github'),
        gitlab: pick(b.gitlab, 'gitlab'),
        gitlabGroup: ownerFrom(b.gitlabGroup, 'gitlab'),
      };
      const pw = hasTokens() ? password : b.password;
      if (!pw) return json(res, 400, { error: 'Choose a password.' });
      const checks = await checkTokens(t);
      const allGood = Object.values(checks).every((c) => c.state !== 'fail');
      if (!allGood) return json(res, 200, { saved: false, checks });

      t.githubUser = checks.github.login;
      t.githubOwner = checks.github.owner;
      t.gitlabNamespace = checks.gitlab.namespace;
      t.gitlabGroupId = checks.gitlab.groupId;
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(TOKENS_FILE, encrypt(t, pw), { mode: 0o600 });

      const s = readState();
      const meta = {
        codebergUser: checks.codeberg.login, githubOrg: t.githubOrg, gitlabGroup: t.gitlabGroup,
        githubOwner: t.githubOwner, gitlabNamespace: t.gitlabNamespace,
        gitlabExpires: checks.gitlab.expires || null, savedAt: new Date().toISOString(),
      };
      const changed = !s.meta || ['codebergUser', 'githubOwner', 'gitlabNamespace'].some((k) => s.meta[k] !== meta[k]);
      writeState({ ...s, meta, done: changed ? {} : s.done });
      unlocked = String(pw);
      return json(res, 200, { saved: true, checks });
    }

    // Everything below needs an unlocked session.
    if (password === null) return json(res, 401, { error: 'Locked.' });

    if (req.method === 'GET' && req.url === '/api/export') {
      const s = readState();
      return json(res, 200, {
        format: 'c2gg-config', version: 1, exportedAt: new Date().toISOString(),
        note: 'Tokens are encrypted with your c2gg password. Import this file in c2gg and enter the same password.',
        tokens: fs.readFileSync(TOKENS_FILE, 'utf8'), meta: s.meta, done: s.done, lastRun: s.lastRun,
      });
    }

    if (req.method === 'GET' && req.url.startsWith('/api/check')) {
      try { return json(res, 200, { checks: await checkSaved(password, req.url.includes('fresh')) }); }
      catch (e) { return json(res, 200, { error: e.message }); }
    }

    if (req.method === 'POST' && (req.url === '/api/plan' || req.url === '/api/start')) {
      const b = await readBody(req);
      if (req.url === '/api/start' && !(Array.isArray(b.names) && b.names.length))
        return json(res, 400, { error: 'Nothing to start.' });

      if (running()) return json(res, 409, { error: 'Something is already running.' });
      const names = req.url === '/api/start' ? b.names.map(String) : null;
      attach(res, startJob(names ? 'run' : 'plan', names, (send) => names ? run(password, names, send) : plan(password, !!b.recheck, send)));
      return;
    }

    // Reattach to the current or last job (events so far, then live).
    if (req.method === 'GET' && req.url === '/api/job') {
      if (!job) return json(res, 404, { error: 'No job.' });
      return attach(res, job);
    }

    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: e.message });
    else res.end();
  }
});

if (process.argv[2] === 'test') {
  const cases = [
    ['github', 'acme', 'acme'], ['github', 'https://github.com/acme', 'acme'], ['github', 'https://github.com/orgs/acme/people', 'acme'],
    ['github', 'github.com/acme/', 'acme'],
    ['github', 'https://github.com/orgs/acme-backup', 'acme-backup'], ['github', 'https://github.com/orgs/acme-backup/dashboard', 'acme-backup'],
    ['gitlab', 'https://gitlab.com/groups/acme-backup', 'acme-backup'], ['gitlab', 'https://gitlab.com/groups/acme-backup/-/group_members', 'acme-backup'],
    ['gitlab', 'https://gitlab.com/acme-backup/-/settings', 'acme-backup'], ['github', '@acme', 'acme'], ['github', '', ''],
    ['gitlab', 'acme', 'acme'], ['gitlab', 'https://gitlab.com/acme', 'acme'], ['gitlab', 'https://gitlab.com/groups/acme/sub/-/edit', 'acme/sub'],
    ['gitlab', 'gitlab.com/acme/sub?x=1', 'acme/sub'], ['gitlab', 'https://www.gitlab.com/acme-backup/', 'acme-backup'],
  ];
  const same = (label, got, want) => console.log(got === want ? 'ok  ' : 'FAIL', label, '->', got);
  const gh = (scopes, token = 'ghp_x') => githubScopeError(scopes, token);
  same('github classic repo+workflow', gh('repo, workflow'), null);
  same('github classic extra scopes', gh('read:org, repo, workflow'), null);
  same('github classic no workflow', /"workflow".*github\.com\/settings\/tokens/.test(gh('repo')), true);
  same('github classic no repo', /missing the "repo"/.test(gh('workflow')), true);
  same('github classic empty scopes', /"repo" and "workflow"/.test(gh('')), true);
  same('github fine-grained (no header)', /classic token/.test(gh(null, 'github_pat_x')), true);
  same('github_pat_ prefix even with scopes', /classic token/.test(gh('repo, workflow', 'github_pat_x')), true);
  const day = 864e5, now = Date.parse('2026-06-01T12:00:00Z');
  same('gitlab no expiry', expiryState(null, now), null);
  same('gitlab far expiry', expiryState('2027-01-01', now), null);
  same('gitlab expires in 10 days', expiryState('2026-06-11', now)?.state, 'warn');
  same('gitlab expired yesterday', expiryState('2026-05-31', now)?.state, 'fail');
  for (const [site, input, want] of cases) {
    const got = ownerFrom(input, site);
    console.log(got === want ? 'ok  ' : 'FAIL', site, JSON.stringify(input), '->', JSON.stringify(got));
  }
  // mirrorRepo against a fake Codeberg that, like the real one, runs the mirrors in order and stops at the first failure.
  const t = { githubOwner: 'o', githubUser: 'o', github: 'new', gitlab: 'new', gitlabNamespace: 'o', gitlabGroupId: 1 };
  const NEVER = '1970-01-01T00:00:00Z';
  const fake = ({ ghFails = false, ghError = '', glUpdate = '2000-01-01T00:00:00Z' }) => {
    let m = [
      { remote_name: 'a', remote_address: 'https://github.com/o/r.git', last_update: '2000-01-01T00:00:00Z', last_error: ghError, token: 'old' },
      { remote_name: 'b', remote_address: 'https://gitlab.com/o/r.git', last_update: glUpdate, last_error: '', token: 'old' },
    ];
    const ok = (json) => ({ ok: true, status: 200, json });
    const api = {
      calls: [],
      gh: async () => ok({ private: true }),
      gl: async () => ok({ id: 1, visibility: 'private' }),
      cb: async (method, p, body) => {
        api.calls.push(`${method} ${p.split('/').pop()}`);
        if (method === 'GET') return ok(m);
        if (method === 'DELETE') { m = m.filter((x) => x.remote_name !== p.split('/').pop()); return ok({}); }
        if (p.endsWith('/push_mirrors')) {
          // New mirrors go to the end, like on Codeberg.
          m.push({ remote_name: 'n', remote_address: body.remote_address, last_update: NEVER, last_error: '', token: body.remote_password });
          return ok({});
        }
        for (const x of m) {
          x.last_update = new Date().toISOString();
          x.last_error = ghFails && x.remote_address.includes('github') ? 'remote: file too large' : '';
          if (x.last_error) return { ok: false, status: 500, json: { message: 'error' } };
        }
        return ok({});
      },
    };
    api.mirrors = () => m;
    return api;
  };
  const check = async (label, opts, want, more = () => true) => {
    const api = fake(opts);
    const r = await mirrorRepo(api, t, 'o', 'r');
    const got = `${r.github}/${r.gitlab}/${r.done}`;
    console.log(got === want && more(api, r) ? 'ok  ' : 'FAIL', 'mirror:', label, '->', got, '|', r.msg);
  };
  (async () => {
    await check('both fine', {}, 'ok/ok/true', (api) => !api.calls.includes('POST push_mirrors-sync'));
    await check('GitLab never copied', { glUpdate: NEVER }, 'ok/ok/true', (api) => api.calls.includes('POST push_mirrors-sync'));
    await check('GitHub broken, token renewed', { ghError: 'auth failed' }, 'ok/ok/true',
      (api) => api.calls.includes('DELETE a') && api.mirrors().every((x) => x.token === (x.remote_name === 'n' ? 'new' : 'old')));
    // A re-made mirror moves to the end, so GitLab runs first here.
    await check('GitHub refuses the push again', { ghError: 'old', ghFails: true }, 'error/ok/false',
      (api, r) => r.msg.includes('file too large'));
    await check('GitHub refuses, GitLab after it', { glUpdate: NEVER, ghFails: true }, 'error/error/false',
      (api, r) => r.msg.includes('file too large') && r.msg.includes("GitLab copy didn't run"));
    process.exit(0);
  })();
} else {

server.listen(PORT, HOST, () => {
  console.log(`c2gg running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}${HOST === '127.0.0.1' ? ' (this computer only; HOST=0.0.0.0 to expose it on your network)' : ''}`);
  if (HOST === '0.0.0.0') {
    console.log('  Exposed to your whole network: once unlocked, anyone who can reach it can use it. Only the password protects it.');
    for (const list of Object.values(os.networkInterfaces()))
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`  on your network: http://${a.address}:${PORT}`);
  }
});
}
