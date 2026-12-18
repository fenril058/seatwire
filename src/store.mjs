import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, existsSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { projectPath, automaticName } from './context.mjs';
import { name, alive, pidNamespace, sharedCodexProcess, observeProcess } from './identity.mjs';
import { requireObservedOwnership } from './ownership.mjs';
export function statePath() {
  const base = process.env.XDG_STATE_HOME || join(homedir(), '.local/state');
  if (!isAbsolute(base)) throw Error('XDG_STATE_HOME must be absolute');
  return join(base, 'seatwire');
}
function privatePath(path, directory) {
  const s = lstatSync(path);
  if (s.uid !== process.getuid() || (s.mode & 0o077) || !(directory ? s.isDirectory() : s.isFile())) throw Error(`unsafe state permissions/type: ${path}`);
}
// A sandbox write denial otherwise surfaces as ENOENT from recursive mkdir or a generic SQLite error.
const SANDBOX_HINT = 'seatwire never changes sandbox settings; see README for granting access';
function denied(message, cause) { return Object.assign(Error(message), { cause }); }
// SQLITE_PERM, SQLITE_READONLY and SQLITE_CANTOPEN, including their extended codes.
const sqliteAccessError = e => e?.code === 'ERR_SQLITE_ERROR' && [3, 8, 14].includes(e.errcode & 0xff);
// SQLITE_BUSY, including extended codes, reports a lock held by another connection; a later retry can succeed.
// SQLITE_LOCKED reports a conflict within this connection, which no wait resolves, so it is not included.
export const sqliteBusyError = e => e?.code === 'ERR_SQLITE_ERROR' && (e.errcode & 0xff) === 5;
// A launch record is one JSON object with two writers. spawn owns every key except these,
// which SessionStart registration writes, possibly while spawn is still publishing the launch.
// Each writer changes only its own keys, so a registration key missing here fails loudly
// instead of being dropped by the next spawn update.
const REGISTRATION_LAUNCH_KEYS = ['mailboxSession', 'registrationRevoked'];
export class Store {
  constructor(dir = statePath()) {
    process.umask(0o077);
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) {
      if (existsSync(dir)) throw e;
      throw denied(`cannot create state directory ${dir}: ${e.message}. If this runs in an agent sandbox, create it on the host first (for example with seatwire status) and allow the sandbox to write it; ${SANDBOX_HINT}`, e);
    }
    privatePath(dir, true);
    this.path = join(dir, 'messages.sqlite3');
    for (const suffix of ['', '-wal', '-shm']) {
      try { privatePath(this.path + suffix, false); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    try { this.open(); } catch (e) {
      try { this.db?.close(); } catch { /* The original error explains the failure. */ }
      if (!sqliteAccessError(e)) throw e;
      throw denied(`cannot write state database ${this.path}: ${e.message}. If this runs in an agent sandbox, allow it to write ${dir}; ${SANDBOX_HINT}`, e);
    }
  }
  open() {
    this.db = new DatabaseSync(this.path);
    this.db.exec('PRAGMA busy_timeout=5000');
    this.tx(() => {
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      if (![0, 1, 2].includes(version)) throw Error(`unsupported schema ${version}; restore compatible binary or backup`);
      if (!version) {
        if (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get()) throw Error('unversioned database is not empty');
        this.db.exec(`
          CREATE TABLE agents(team TEXT, name TEXT, kind TEXT NOT NULL, target TEXT, generation TEXT,
            notified INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
            retry_at INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, error TEXT,
            PRIMARY KEY(team,name));
          CREATE TABLE launches(team TEXT, name TEXT, record TEXT NOT NULL, PRIMARY KEY(team,name));
          CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL,
            sender TEXT NOT NULL, recipient TEXT NOT NULL, body TEXT NOT NULL,
            created INTEGER NOT NULL, read_at INTEGER);
          CREATE INDEX inbox ON messages(team,recipient,id);
          PRAGMA user_version=1;
        `);
      }
      if (version < 2) this.db.exec(`
        CREATE TABLE pending_registrations(launch_id TEXT PRIMARY KEY, team TEXT NOT NULL,
          name TEXT NOT NULL, payload TEXT NOT NULL, error TEXT, created INTEGER NOT NULL);
        PRAGMA user_version=2;
      `);
      // Expand step without a version change: schema-2 binaries ignore this table.
      // A binding survives target clearing, so a session keeps its mailbox identity.
      this.db.exec(`CREATE TABLE IF NOT EXISTS session_bindings(session TEXT PRIMARY KEY, kind TEXT NOT NULL,
        team TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL)`);
      // Adopt sessions that binaries without this table registered. This binary never
      // registers a bound UUID elsewhere, so a single target that disagrees with its
      // binding was written later by an older binary, and that newer choice is kept.
      // A UUID found in several targets is left alone for the existing ambiguity checks.
      this.db.prepare(`INSERT INTO session_bindings(session,kind,team,name,created)
        SELECT json_extract(target,'$.session'),kind,team,name,? FROM agents WHERE json_extract(target,'$.session') IN
          (SELECT json_extract(target,'$.session') FROM agents WHERE json_extract(target,'$.session') IS NOT NULL GROUP BY 1 HAVING count(*)=1)
        ON CONFLICT(session) DO UPDATE SET kind=excluded.kind,team=excluded.team,name=excluded.name
          WHERE kind IS NOT excluded.kind OR team IS NOT excluded.team OR name IS NOT excluded.name`)
        .run(Date.now());
      // Expand step without a version change: schema-2 binaries neither read nor write this
      // nullable column, so a request they submit again keeps its earlier ID.
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('pending_registrations') WHERE name='request'").get())
        this.db.exec('ALTER TABLE pending_registrations ADD COLUMN request TEXT');
    });
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  }
  tx(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const v = fn(); this.db.exec('COMMIT'); return v; } catch(e) { this.db.exec('ROLLBACK'); throw e; } }
  // The mailbox a session UUID was registered to, even after its target was cleared.
  // When another mailbox also holds the UUID (legacy duplicates), return null so the
  // existing target checks report ambiguity and an explicit team can still select.
  sessionIdentity(session) {
    const bound = this.db.prepare('SELECT team,name,kind FROM session_bindings WHERE session=?').get(session);
    if (!bound || this.db.prepare("SELECT 1 FROM agents WHERE NOT (team=? AND name=?) AND json_extract(target,'$.session')=?").get(bound.team,bound.name,session)) return null;
    return {...bound};
  }
  // The notification target of one mailbox, or null when the mailbox or its target is missing.
  target(team, who) {
    const row = this.db.prepare('SELECT target FROM agents WHERE team=? AND name=?').get(team,who);
    return row?.target ? JSON.parse(row.target) : null;
  }
  // The stored JSON text of a launch record, for compare-and-set by later writers.
  rawLaunchRecord(team, who) {
    return this.db.prepare('SELECT record FROM launches WHERE team=? AND name=?').get(team,who)?.record ?? null;
  }
  launchRecord(team, who) {
    const record = this.rawLaunchRecord(team, who);
    return record === null ? null : JSON.parse(record);
  }
  launchRecords() {
    return this.db.prepare('SELECT team,name,record FROM launches').all().map(({record, ...row}) => ({...row, record: JSON.parse(record)}));
  }
  // Reserve a managed launch before tmux starts, unless the name has a launch or a live owner.
  reserveLaunch(team, who, kind, reservation) {
    this.tx(() => {
      if (this.launchRecord(team, who)) throw Error('managed launch already exists; despawn it first');
      const existing = this.target(team, who);
      if (existing && requireObservedOwnership(existing)) throw Error('agent name owned by live session');
      this.db.prepare('INSERT INTO agents(team,name,kind,generation) VALUES(?,?,?,?) ON CONFLICT(team,name) DO NOTHING').run(team, who, kind, randomUUID());
      this.db.prepare('INSERT INTO launches(team,name,record) VALUES(?,?,?)').run(team, who, JSON.stringify(reservation));
    });
  }
  // spawn's writer: replace its own keys of the reserved launch and keep the registration keys.
  updateLaunch(team, who, id, record) {
    this.tx(() => {
      const current = this.launchRecord(team, who);
      if (!current || current.id !== id) throw Error('launch reservation changed');
      const next = {...record};
      for (const key of REGISTRATION_LAUNCH_KEYS) if (key in current) next[key] = current[key];
      this.db.prepare('UPDATE launches SET record=? WHERE team=? AND name=?').run(JSON.stringify(next),team,who);
    });
  }
  // Registration's writer, called inside the caller's transaction; it accepts only its own keys.
  setLaunchRegistration(team, who, fields) {
    const foreign = Object.keys(fields).filter(key => !REGISTRATION_LAUNCH_KEYS.includes(key));
    if (foreign.length) throw Error(`launch keys not written by registration: ${foreign.join(', ')}`);
    const current = this.launchRecord(team, who);
    if (!current) throw Error('launch reservation changed');
    this.db.prepare('UPDATE launches SET record=? WHERE team=? AND name=?').run(JSON.stringify({...current, ...fields}),team,who);
  }
  // Remove a launch only while its record is unchanged since the caller read it.
  forgetLaunch(team, who, record) {
    this.db.prepare('DELETE FROM launches WHERE team=? AND name=? AND record=?').run(team, who, JSON.stringify(record));
  }
  // Stop notifying a mailbox's session. The retry state belongs to that target, so it goes too;
  // the new generation fences completions of claims made before. Messages, receipts and the
  // session binding stay, so a later registration resumes notification.
  #clearTarget(team, who, error) {
    this.db.prepare('UPDATE agents SET target=NULL,generation=?,lease=NULL,lease_until=0,retry_at=0,failures=0,error=? WHERE team=? AND name=?')
      .run(randomUUID(),error,team,who);
  }
  // Revoke automatic registration for a launch that observed another session UUID, inside the
  // caller's transaction. The mailbox becomes revoked only while it has no target or this
  // launch's target: a target that another registration wrote, such as an ordinary session that
  // took the name, keeps its generation, lease and notification state (ADR 0005).
  revokeLaunchRegistration(team, who, launchId) {
    this.setLaunchRegistration(team, who, {registrationRevoked: true});
    const current = this.target(team, who);
    if (!current || current.launchId === launchId)
      this.#clearTarget(team, who, 'launch registration revoked after session UUID change; explicitly stop and resume in a new managed launch');
    this.db.prepare('DELETE FROM pending_registrations WHERE launch_id=?').run(launchId);
  }
  // A SessionStart request awaiting host validation; repeating it replaces the payload, clears its
  // error and gives it a new request ID, even when the payload is identical.
  requestRegistration(launchId, team, who, payload) {
    this.db.prepare(`INSERT INTO pending_registrations(launch_id,team,name,payload,created,request) VALUES(?,?,?,?,?,?)
      ON CONFLICT(launch_id) DO UPDATE SET payload=excluded.payload,error=NULL,created=excluded.created,request=excluded.request`)
      .run(launchId,team,who,payload,Date.now(),randomUUID());
  }
  // Record why host validation refused a request, unless the request was submitted again meanwhile.
  // The payload stays in the comparison for requests that schema-2 binaries without request IDs replace.
  failRegistrationRequest({launch_id, payload, request}, error) {
    this.db.prepare('UPDATE pending_registrations SET error=? WHERE launch_id=? AND payload=? AND request IS ?').run(error,launch_id,payload,request ?? null);
  }
  // Mailboxes that have a notification target, optionally within one team, with the target parsed.
  targets(team) {
    return this.db.prepare('SELECT team,name,kind,target FROM agents WHERE target IS NOT NULL AND (? IS NULL OR team=?)').all(team || null,team || null)
      .map(row => ({...row, target: JSON.parse(row.target)}));
  }
  register(team, who, kind, target = null, expected = null) {
    return this.tx(()=>this.#register(team,who,kind,target,expected));
  }
  // Resolve identity and bind under one writer lock, including legacy cross-team duplicates.
  registerSession(kind, target, {team, environmentTeam, who, source, project = {}} = {}) {
    return this.tx(()=>{
      const recognized=['startup','resume','clear','compact','fork'].includes(source);
      const bound=this.sessionIdentity(target.session);
      // Settings that cannot be observed leave unknown whether the worktree is configured, so only
      // a bound session returns, with a source that a configured worktree accepts (ADR 0015).
      if(project.error && !(bound && recognized)) throw project.error;
      const configured=project.team!==undefined;
      if(configured && !recognized) throw Error('configured worktree requires a recognized SessionStart source');
      const matches=bound ? [bound] : this.db.prepare("SELECT team,name,kind FROM agents WHERE json_extract(target,'$.session')=?").all(target.session);
      if(matches.length>1 || (matches.length===1 && matches[0].kind!==kind)) throw Error('ambiguous session identity across teams');
      if(matches.length) {
        const old=matches[0], requested=team || environmentTeam;
        if((requested && requested!==old.team) || (who && who!==old.name)) throw Error('explicit identity conflicts with registered session');
        this.#register(old.team,old.name,kind,target);
        return {team:old.team,name:old.name};
      }
      if(configured && !['startup','clear','fork'].includes(source)) throw Error('cannot restore session identity for resume/compact in configured worktree');
      const automatic=automaticName(kind,target.session);
      if(configured && this.db.prepare('SELECT 1 FROM agents WHERE name=?').get(automatic)) throw Error('released or conflicting session identity; refusing to guess its team');
      if(!team && environmentTeam && project.team && environmentTeam!==project.team) throw Error('Hook environment conflicts with project team');
      const selected=team || environmentTeam || project.team || 'default', selectedName=who || automatic;
      this.#register(selected,selectedName,kind,target);
      return {team:selected,name:selectedName};
    });
  }
  #register(team, who, kind, target = null, expected = null) {
    name(team); name(who);
    if (!['codex','claude-code'].includes(kind)) throw Error('unknown agent kind');
    if (expected) {
      const record = this.rawLaunchRecord(team,who);
      const request = this.db.prepare('SELECT payload FROM pending_registrations WHERE launch_id=?').get(target.launchId);
      if (record !== null && JSON.parse(record).registrationRevoked) throw Error('launch registration revoked');
      if ((record ?? undefined) !== expected.record || request?.payload !== expected.payload) throw Error('registration request changed');
    }
    const old = this.db.prepare('SELECT * FROM agents WHERE team=? AND name=?').get(team,who);
    const previous = old?.target && JSON.parse(old.target);
    const identical=target && old?.kind===kind && old.target===JSON.stringify(target);
    if (previous && !identical && requireObservedOwnership(previous)
        && (!target || old.kind!==kind || previous.pid!==target.pid || previous.pidNamespace!==target.pidNamespace
          || previous.witness!==target.witness || previous.session!==target.session)) throw Error('agent name owned by live session');
    if (target && this.db.prepare('SELECT name FROM agents WHERE NOT (team=? AND name=?) AND json_extract(target,\'$.session\')=?').get(team,who,target.session)) throw Error('session already assigned to another team or name');
    if (typeof target?.session === 'string') {
      const bound = this.db.prepare('SELECT team,name,kind FROM session_bindings WHERE session=?').get(target.session);
      if (bound && (bound.team!==team || bound.name!==who || bound.kind!==kind)) throw Error('session already assigned to another team or name');
      this.db.prepare('INSERT OR IGNORE INTO session_bindings(session,kind,team,name,created) VALUES(?,?,?,?,?)').run(target.session,kind,team,who,Date.now());
    }
    if (identical) {
      if (expected) this.db.prepare('DELETE FROM pending_registrations WHERE launch_id=?').run(target.launchId);
      return;
    }
    this.db.prepare(`INSERT INTO agents(team,name,kind,target,generation) VALUES(?,?,?,?,?)
      ON CONFLICT(team,name) DO UPDATE SET kind=excluded.kind,target=excluded.target,generation=excluded.generation,
      notified=0,lease=NULL,lease_until=0,retry_at=0,failures=0,error=NULL`).run(team,who,kind,target ? JSON.stringify(target) : null,randomUUID());
    if (expected) this.db.prepare('DELETE FROM pending_registrations WHERE launch_id=?').run(target.launchId);
    if (kind === 'claude-code' && target?.socket) this.supersede(team,who,target);
  }
  // A Claude process keeps one messaging socket across /clear, so the latest session owns it.
  // Earlier sessions keep their mailboxes but lose their targets, so no new claim is made for them
  // until they register again; one claimed before this commit can still reach the new conversation.
  supersede(team, who, target) {
    const stale = this.db.prepare(`SELECT team,name FROM agents WHERE kind='claude-code' AND NOT (team=? AND name=?)
      AND json_extract(target,'$.socket')=? AND json_extract(target,'$.socketWitness')=?
      AND json_extract(target,'$.witness')=? AND json_extract(target,'$.session')<>?`)
      .all(team,who,target.socket,target.socketWitness,target.witness,target.session);
    for (const row of stale) this.#clearTarget(row.team, row.name, `session replaced in its Claude process by ${who}@${team}; messages kept until it is resumed`);
  }
  send(team, from, to, body) {
    name(team); name(from); name(to);
    if (!body || Buffer.byteLength(body)>1048576) throw Error('message must be 1..1048576 bytes');
    return this.tx(() => {
      for (const who of [from,to]) if (!this.db.prepare('SELECT 1 FROM agents WHERE team=? AND name=?').get(team,who)) throw Error(`unregistered agent: ${who}`);
      return Number(this.db.prepare('INSERT INTO messages(team,sender,recipient,body,created) VALUES(?,?,?,?,?)').run(team,from,to,body,Date.now()).lastInsertRowid);
    });
  }
  reply(team, who, id, body) {
    name(team); name(who);
    if (!Number.isSafeInteger(id) || id < 1) throw Error('reply requires a received message ID');
    const message = this.db.prepare('SELECT sender FROM messages WHERE team=? AND recipient=? AND id=?').get(team,who,id);
    if (!message) throw Error('message not received by this agent');
    return {id:this.send(team,who,message.sender,body),to:message.sender};
  }
  // What the sender can know is whether the host will try to notify, never that the recipient processed it.
  delivery(team, who) {
    const row = this.db.prepare('SELECT target,error FROM agents WHERE team=? AND name=?').get(team,who);
    if (!row?.target) return {notification:'none',detail:'recipient has no registered session, so no notification is sent; the message stays unread until the recipient checks its inbox'};
    const online = this.targetOnline(team,who,JSON.parse(row.target));
    if (online === false) return {notification:'recipient not running',detail:'the registered session has exited; it is notified only after it registers again, for example when resumed'};
    if (row.error) return {notification:'failing',error:row.error,detail:'recent notifications to this recipient failed; the host notification worker retries with backoff'};
    return {notification:'pending',online,detail:'the host notification worker asks the recipient to check its inbox; only ack shows that it processed the message'};
  }
  peers(team, project, all = false) {
    name(team);
    return this.db.prepare('SELECT team,name,kind,target,error FROM agents WHERE team=? ORDER BY name').all(team)
      .map(({target,...row}) => {
        const t = target && JSON.parse(target);
        // Only the session UUID leaves the target: a Claude Code target also holds its messaging token.
        return {...row, project:t?.project || null, session:t?.session ?? null, online:t ? this.targetOnline(row.team,row.name,t) : false};
      }).filter(row => all || (row.online !== false && row.project && projectPath(row.project) === projectPath(project)));
  }
  inbox(team, who, history=false) {
    name(team); name(who);
    return this.db.prepare(history ? 'SELECT * FROM messages WHERE team=? AND (recipient=? OR sender=?) ORDER BY id' : 'SELECT * FROM messages WHERE team=? AND recipient=? AND read_at IS NULL ORDER BY id').all(...(history ? [team,who,who] : [team,who]));
  }
  ack(team, who, ids) {
    name(team); name(who);
    if (!ids.length || ids.some(x=> !Number.isSafeInteger(x)||x<1)) throw Error('ack requires explicit message IDs');
    return this.tx(() => ids.reduce((n,id)=>n+Number(this.db.prepare('UPDATE messages SET read_at=? WHERE team=? AND recipient=? AND id=? AND read_at IS NULL').run(Date.now(),team,who,id).changes),0));
  }
  claim() {
    return this.tx(() => {
      const row = this.db.prepare(`SELECT a.*, (SELECT max(id) FROM messages m WHERE m.team=a.team AND m.recipient=a.name AND read_at IS NULL) AS upto
        FROM agents a WHERE target IS NOT NULL AND lease_until<? AND retry_at<? AND upto>notified LIMIT 1`).get(Date.now(),Date.now());
      if (!row) return null;
      row.lease = randomUUID();
      this.db.prepare('UPDATE agents SET lease=?,lease_until=? WHERE team=? AND name=?').run(row.lease,Date.now()+30000,row.team,row.name);
      return row;
    });
  }
  finish(row, error) {
    this.db.prepare(`UPDATE agents SET notified=CASE WHEN ? IS NULL THEN ? ELSE notified END,
      failures=CASE WHEN ? IS NULL THEN 0 ELSE failures+1 END,error=?,retry_at=?,lease=NULL,lease_until=0
      WHERE team=? AND name=? AND generation=? AND lease=?`).run(error,row.upto,error,error,error?Date.now()+Math.min(60000,1000*2**Math.min(row.failures,6)):0,row.team,row.name,row.generation,row.lease);
  }
  retry(team, who) {
    name(team); name(who);
    return this.tx(() => {
      const row=this.db.prepare('SELECT * FROM agents WHERE team=? AND name=?').get(team,who);
      if (!row) throw Error('unregistered agent');
      if (!row.target) throw Error('no notification target; register the session first');
      if (row.lease && row.lease_until > Date.now()) throw Error('notification in progress; retry after its lease expires');
      this.db.prepare('UPDATE agents SET notified=0,retry_at=0,failures=0,error=NULL,lease=NULL,lease_until=0,generation=? WHERE team=? AND name=?')
        .run(randomUUID(),team,who);
      return {team,name:who,state:'notification retry scheduled; unread messages unchanged'};
    });
  }
  targetOnline(team, who, target) {
    if (target.pidNamespace && target.pidNamespace !== pidNamespace()) return null;
    // A process this observer cannot see is unknown, not exited. A malformed record never
    // identifies a live process, and a record without a PID namespace keeps the earlier display.
    if (target.pidNamespace) {
      const {state,reason}=observeProcess(target);
      if (state==='unknown' && reason!=='invalid-process-record') return null;
    }
    if (!this.targetAlive(team,who,target)) return false;
    return sharedCodexProcess(target.pid) === false ? true : null;
  }
  targetAlive(team, who, target) {
    if (!alive(target)) return false;
    if (!target.launchId) return true;
    const launch = this.launchRecord(team,who);
    if (!launch) return false;
    return !launch.registrationRevoked && launch.id === target.launchId && launch.phase === 'running' && alive(launch)
      && launch.agent?.witness === target.witness && launch.agent?.pid === target.pid;
  }
  status() {
    return this.db.prepare('SELECT team,name,kind,target,error,notified,failures,retry_at,lease_until,(SELECT count(*) FROM messages m WHERE m.team=agents.team AND m.recipient=agents.name AND read_at IS NULL) AS unread,(SELECT count(*) FROM messages m WHERE m.team=agents.team AND m.recipient=agents.name AND read_at IS NULL AND id<=agents.notified) AS acceptedUnread FROM agents').all().map(({target,acceptedUnread,...r})=>{
      const t=target && JSON.parse(target), online=t?this.targetOnline(r.team,r.name,t):false;
      const pendingUnread=r.unread-acceptedUnread;
      const state=!r.unread?'idle':!target?'no-target':online===false?'offline':!pendingUnread?'accepted-unacknowledged':r.lease_until>Date.now()?'in-flight':r.error?'failed':'pending';
      return {...r,session:t?.session ?? null,online,notification:{state,acceptedUnread,pendingUnread}};
    });
  }
  close(){ this.db.close(); }
}
