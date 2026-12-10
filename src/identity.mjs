import { readFileSync, lstatSync, readlinkSync } from 'node:fs';
export function name(value) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value ?? '')) throw Error('invalid team/agent name');
  return value;
}
export function witness(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) throw Error('invalid pid');
  const st = lstatSync(`/proc/${pid}`);
  if (st.uid !== process.getuid()) throw Error('process owner mismatch');
  const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ');
  if (fields[0] === 'Z') throw Error('process is zombie');
  return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${pid}:${fields[19]}`;
}
// Every process liveness decision starts here. present and absent need positive evidence;
// anything less stays unknown, and each caller decides what unknown means for it.
export function observeProcess(record, {readFile=readFileSync,lstat=lstatSync,readlink=readlinkSync,signal=(pid)=>process.kill(pid,0)} = {}) {
  const unknown=reason=>({state:'unknown',reason});
  if (!record || !Number.isSafeInteger(record.pid) || record.pid<2
      || typeof record.witness!=='string'
      || !new RegExp(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:${record.pid}:\\d+$`).test(record.witness)) return unknown('invalid-process-record');
  try {
    // State and the real boot_id belong to one Linux host. A different boot
    // proves exit without interpreting a PID in the observer's namespace.
    const boot=readFile('/proc/sys/kernel/random/boot_id','utf8').trim();
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(boot)) return unknown('boot-unavailable');
    if (record.witness.split(':')[0]!==boot) return {state:'absent',reason:'boot-changed'};
    const namespace=readlink('/proc/self/ns/pid');
    if (!record.pidNamespace || record.pidNamespace!==namespace) return unknown('pid-namespace-unavailable');
    // NSpid starts in the procfs mount's namespace. More than one value means
    // this view uses an ancestor's PIDs, even if numeric PIDs happen to coincide.
    const pids=readFile('/proc/self/status','utf8').match(/^NSpid:\s*(.+)$/m)?.[1].trim().split(/\s+/);
    if (readlink('/proc/self')!==String(process.pid) || pids?.length!==1 || pids[0]!==String(process.pid)) return unknown('proc-namespace-unavailable');
    try {
      if(lstat(`/proc/${record.pid}`).uid!==process.getuid()) return unknown('process-owner-unavailable');
      const fields=readFile(`/proc/${record.pid}/stat`,'utf8').split(') ').at(-1).split(' ');
      if (!/^\d+$/.test(fields[19]||'')) return unknown('invalid-process-stat');
      if (fields[0]==='Z'||fields[0]==='X') return {state:'absent',reason:'process-exited'};
      return `${boot}:${record.pid}:${fields[19]}`===record.witness
        ? {state:'present',reason:'process-verified'} : {state:'absent',reason:'witness-mismatch'};
    } catch(e) {
      if(e.code==='ENOENT') {
        // A sandbox can hide proc entries. Missing proc data alone is not exit
        // evidence; confirm absence in the already verified PID namespace.
        try {signal(record.pid);}
        catch(error) {if(error.code==='ESRCH') return {state:'absent',reason:'process-exited'};}
      }
      return unknown('process-unobservable');
    }
  } catch {return unknown('process-unobservable');}
}
// Delivery, display and launch checks count only a verified process as alive. Records made
// before PID namespaces were recorded keep comparing the PID in the observer's namespace;
// ownership decisions never accept that comparison.
export function alive(record, probes) {
  if (record && !record.pidNamespace) { try { return witness(record.pid) === record.witness; } catch { return false; } }
  return observeProcess(record, probes).state === 'present';
}
export function ancestor(kind) {
  let pid = process.ppid;
  for (let i = 0; i < 20 && pid > 1; i++) {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0];
    if ((kind === 'codex' && /(^|\/)codex$/.test(cmd)) || (kind === 'claude-code' && /(^|\/)claude$/.test(cmd))) return pid;
    const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ');
    pid = Number(fields[1]);
  }
  throw Error('cannot identify agent ancestor; register from the agent lifecycle hook');
}
export function socketWitness(path) {
  const s = lstatSync(path);
  if (!s.isSocket() || s.uid !== process.getuid()) throw Error('socket ownership/type mismatch');
  return `${s.dev}:${s.ino}`;
}

export function pidNamespace() {
  try { return readlinkSync('/proc/self/ns/pid'); } catch { return null; }
}

// A shared server's lifetime is not evidence that one of its sessions is active.
export function sharedCodexProcess(pid) {
  try {
    const [executable, command] = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return /(^|\/)codex$/.test(executable) && command === 'app-server';
  } catch { return null; }
}
