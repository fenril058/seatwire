import { openSync, closeSync, fstatSync, readSync, realpathSync, constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { name } from './identity.mjs';
import { isAbsolutePath } from './context.mjs';

// Unlike absolutePath(), this resolves symlinks and requires the path to exist.
function canonicalPath(path) {
  if (!isAbsolutePath(path)) throw Error('invalid project path');
  return realpathSync(path);
}
function settingsFile(env) {
  const base=env.XDG_CONFIG_HOME || join(homedir(),'.config');
  if (!isAbsolute(base)) throw Error('XDG_CONFIG_HOME must be absolute');
  return join(base,'seatwire/projects.json');
}
// User-owned data only: never load a repository's executable configuration.
// Opening and validation errors name the settings file, because they stop new registrations in every directory.
function readSettings(file) {
  let fd;
  try { fd=openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch(e) { if(e.code==='ENOENT') return; throw Error(`cannot read user project-team settings ${file}`, {cause:e}); }
  let config;
  try {
    const stat=fstatSync(fd);
    if (!stat.isFile() || stat.uid!==process.getuid() || (stat.mode&0o022)) throw Error(`unsafe project-team settings ownership/type/permissions: ${file}`);
    const bytes=Buffer.alloc(65537);let length=0,n;
    while(length<bytes.length && (n=readSync(fd,bytes,length,bytes.length-length,null))) length+=n;
    if(length>65536) throw Error(`project-team settings exceed 64 KiB: ${file}`);
    try { config=JSON.parse(bytes.subarray(0,length).toString('utf8')); }
    catch(e) { throw Error(`invalid project-team settings ${file}: ${e.message}`, {cause:e}); }
  } finally { closeSync(fd); }
  if (!config || config.version!==1 || !config.projects || typeof config.projects!=='object' || Array.isArray(config.projects)
      || Object.keys(config).some(k=>!['version','projects'].includes(k))) throw Error(`invalid project-team settings ${file}; expected version 1 and projects object`);
  return Object.entries(config.projects);
}
function configuredProjects(file, entries) {
  const projects=new Map();
  for(const [path,team] of entries) {
    if (!isAbsolutePath(path)) throw Error(`invalid project path in ${file}; keys must be absolute worktree roots`);
    let root;
    // A removed worktree is still configuration: refuse instead of routing its sessions to default.
    try { root=realpathSync(path); }
    catch(e) {
      throw Object.assign(Error(`configured project root ${JSON.stringify(path)} in ${file} is unavailable (${e.code || 'error'}); `
        +'ordinary SessionStart registration of new sessions is refused in every directory until the entry is corrected or removed',{cause:e}),{rootUnavailable:true});
    }
    if(typeof team!=='string') throw Error(`project team must be a string in ${file}`);
    try { name(team); } catch { throw Error(`invalid project team name in ${file}`); }
    if(projects.has(root)) throw Error(`duplicate canonical project root in ${file}`);
    projects.set(root,team);
  }
  return projects;
}
// Report what SessionStart routing reads, without Git, Hook input or the database.
export function projectSettings(env = process.env) {
  let file, roots;
  try {
    file=settingsFile(env);
    const entries=readSettings(file);
    if(!entries) return {settings:file,state:'missing'};
    roots=entries.map(([root,team])=>{
      if (!isAbsolutePath(root)) return {root,team,available:false,reason:'invalid-path'};
      try { realpathSync(root); return {root,team,available:true}; }
      catch(e) { return {root,team,available:false,reason:e.code || 'error'}; }
    });
    configuredProjects(file,entries);
    return {settings:file,state:'ok',roots};
  } catch(error) {
    return {settings:file ?? null,state:error.rootUnavailable ? 'root-unavailable' : 'invalid',error:error.message,...(roots && {roots})};
  }
}
export function projectTeam(cwd, env = process.env) {
  const file=settingsFile(env), entries=readSettings(file);
  if(!entries) return;
  const projects=configuredProjects(file,entries);
  if(!projects.size) return;
  const directory=canonicalPath(cwd);
  const within=(child,parent)=>child===parent || child.startsWith(parent.endsWith('/') ? parent : parent+'/');
  const enclosing=[...projects.keys()].filter(root=>within(directory,root));
  // Inherited GIT_DIR/GIT_WORK_TREE must not select a different worktree.
  const gitEnv=Object.fromEntries(Object.entries(env).filter(([key])=>!key.startsWith('GIT_')));
  const result=spawnSync('git',['-c','core.fsmonitor=false','-C',directory,'rev-parse','--show-toplevel'],{
    env:{...gitEnv,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},encoding:'utf8',timeout:2000,maxBuffer:65536,
  });
  if(result.error) throw Error('cannot observe Git worktree root',{cause:result.error});
  if(result.status!==0) {
    if(result.status===128 && /^fatal: not a git repository \(/.test(result.stderr) && !enclosing.length) return;
    throw Error('cannot observe Git worktree root');
  }
  const root=canonicalPath(result.stdout.replace(/\r?\n$/,''));
  if(enclosing.some(configured=>!within(root,configured))) throw Error('cannot observe configured Git worktree root');
  return projects.get(root);
}
