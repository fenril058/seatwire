import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { ancestor, witness } from './identity.mjs';

export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
// An absolute path without control characters, as accepted from hook input, environment and settings.
export function isAbsolutePath(value) { return typeof value === 'string' && isAbsolute(value) && !/[\x00-\x1f]/.test(value); }
export function absolutePath(value) {
  if (!isAbsolutePath(value)) throw Error('invalid absolute path');
  return value;
}
// Claude Code sets CLAUDE_CODE_SESSION_ID; CLAUDE_SESSION_ID is accepted for compatibility.
const SESSION_ENV = {codex: ['CODEX_THREAD_ID'], 'claude-code': ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID']};
function suppliedSessions(names, env) { return [...new Set(names.map(name => env[name]).filter(Boolean))]; }
export function sessionId(kind, input = {}, env = process.env) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('expected hook object');
  if (input.hook_event_name && input.hook_event_name !== 'SessionStart') throw Error('expected SessionStart');
  if (!['codex', 'claude-code'].includes(kind)) throw Error('unknown agent kind');
  const supplied = suppliedSessions(SESSION_ENV[kind], env);
  const session = input.session_id || supplied[0];
  if (typeof session !== 'string' || !UUID.test(session)) throw Error('missing authoritative session UUID');
  if (supplied.some(id => id !== session)) throw Error('conflicting session IDs');
  return session;
}
export function automaticName(kind, session) {
  sessionId(kind, {session_id: session}, {});
  return `${kind}-${session}`;
}
export function projectPath(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}
// Resolve only authoritative session metadata, never a recent transcript or cwd alone.
export function currentIdentity(store, {team, who, env = process.env, required = true} = {}) {
  if (who) return {team: team || 'default', name: who};
  const sessions = suppliedSessions(Object.values(SESSION_ENV).flat(), env);
  if (sessions.some(id => !UUID.test(id))) throw Error('invalid session UUID in environment');
  // A nested agent can inherit its parent's variable, so several sessions never select one.
  if (sessions.length > 1) throw Error('ambiguous session identity: several agent session UUIDs in environment; select --team and --name');
  const inherited = env.SEATWIRE_NAME;
  if (inherited) {
    const bound = sessions.length ? store.sessionIdentity(sessions[0]) : null;
    // Without a selected team, the session's binding to the inherited name supplies the team
    // that its SessionStart chose, such as a configured worktree's team.
    const identity = {team: team || (bound?.name === inherited ? bound.team : 'default'), name: inherited};
    if (!sessions.length) return identity; // Preserve explicit offline environment roles.
    const target = store.target(identity.team, inherited);
    if (!target) {
      // The target may be cleared while the session is still bound to this mailbox.
      if (bound?.team === identity.team && bound.name === inherited) return identity;
      throw Error('session is not registered for SEATWIRE_NAME; wait for host registration or select --team and --name explicitly');
    }
    if (target.session !== sessions[0]) throw Error('session UUID does not match inherited SEATWIRE_NAME; select --team and --name explicitly');
    return identity;
  }
  // A binding identifies the mailbox even after its notification target was cleared.
  if (sessions.length) {
    const bound = store.sessionIdentity(sessions[0]);
    if (bound && (!team || bound.team === team)) return {team: bound.team, name: bound.name};
  }
  let candidates = store.targets(team);
  if (sessions.length) candidates = candidates.filter(row => sessions.includes(row.target.session));
  else {
    const witnesses = new Map();
    for (const kind of ['codex', 'claude-code']) {
      try { witnesses.set(kind, witness(ancestor(kind))); } catch { /* No recognizable ancestor. */ }
    }
    candidates = candidates.filter(row => witnesses.get(row.kind) === row.target.witness);
  }
  // Mailbox access uses the authoritative UUID even when host PIDs are hidden.
  // Delivery liveness remains the host notification worker's responsibility.
  if (!sessions.length) candidates = candidates.filter(row => store.targetAlive(row.team, row.name, row.target));
  if (!candidates.length && !required) return null;
  if (candidates.length !== 1) throw Error(candidates.length
    ? 'ambiguous session identity; select --team and --name'
    : 'session is not registered; enable the SessionStart hook or run actas --kind KIND; offline use requires --name');
  return {team: candidates[0].team, name: candidates[0].name};
}
