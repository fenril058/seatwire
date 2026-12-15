import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, symlinkSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { currentIdentity } from '../src/context.mjs';
import { currentProcess, exitedProcess } from './fixtures/process.mjs';
// A release before session bindings existed left no association behind.
const releaseWithoutBinding=(store,where='')=>{
  store.db.prepare(`UPDATE agents SET target=NULL ${where}`).run();
  store.db.prepare('DELETE FROM session_bindings').run();
};

const cli=resolve('src/cli.mjs');
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'sw-project-team-'));
  const config=join(dir,'config'); mkdirSync(join(config,'seatwire'),{recursive:true});
  const repo=join(dir,'main'),worktree=join(dir,'trial');
  const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'};
  const git=(...args)=>{
    const r=spawnSync('git',args,{env,encoding:'utf8',timeout:10000});
    assert.equal(r.status,0,r.stderr);return r.stdout.trim();
  };
  git('init','--quiet',repo);
  git('-C',repo,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','--quiet','-m','fixture');
  git('-C',repo,'worktree','add','--quiet','-b','trial',worktree);
  const state=join(dir,'state'),store=new Store(join(state,'seatwire'));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const map=projects=>writeFileSync(join(config,'seatwire/projects.json'),JSON.stringify({version:1,projects}),{mode:0o600});
  const hook=(session,{cwd=worktree,source='startup',args=[],extraEnv={},input={}}={})=>{
    // A Node stand-in supplies process ancestry; no agent binary or production state is used.
    const script=`import {spawnSync} from 'node:child_process';
      const r=spawnSync(process.execPath,${JSON.stringify([cli,'hook','--kind','codex',...args])},{input:${JSON.stringify(JSON.stringify({session_id:session,cwd,source,...input}))},encoding:'utf8',timeout:5000});
      process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exitCode=r.status;`;
    return spawnSync(process.execPath,['--input-type=module','-e',script],{cwd:repo,argv0:'codex',encoding:'utf8',timeout:10000,env:{...process.env,XDG_STATE_HOME:state,XDG_CONFIG_HOME:config,SEATWIRE_TEAM:'',SEATWIRE_NAME:'',SEATWIRE_LAUNCH_ID:'',CODEX_THREAD_ID:session,CLAUDE_SESSION_ID:'',CLAUDE_CODE_SESSION_ID:'',...extraEnv}});
  };
  const rows=()=>store.db.prepare('SELECT * FROM agents ORDER BY team,name').all();
  const target=session=>({session,...currentProcess(),project:worktree});
  return {dir,config,repo,worktree,state,store,map,hook,rows,target,git};
}

test('project Hook registers in the configured worktree team, not the parent checkout',t=>{
  const f=fixture(t),session=randomUUID();f.map({[f.worktree]:'trial'});
  const r=f.hook(session);assert.equal(r.status,0,r.stderr);
  assert.deepEqual(f.rows().map(x=>[x.team,x.name]),[['trial',`codex-${session}`]]);
  assert.equal(JSON.parse(f.rows()[0].target).project,f.worktree);
  const normal=randomUUID();assert.equal(f.hook(normal,{cwd:f.repo}).status,0);
  assert.equal(f.rows().find(x=>x.name===`codex-${normal}`).team,'default');
});

test('resume retains the existing custom identity after project settings change',t=>{
  const f=fixture(t),session=randomUUID();f.map({[f.worktree]:'new-team'});
  f.store.register('original','reviewer','codex',{...f.target(session),...exitedProcess(t)});
  const r=f.hook(session,{source:'resume'});assert.equal(r.status,0,r.stderr);
  assert.deepEqual(f.rows().map(x=>[x.team,x.name]),[['original','reviewer']]);
});

test('released resume is refused without creating a guessed mailbox',t=>{
  const f=fixture(t),session=randomUUID();f.map({[f.worktree]:'trial'});
  f.store.register('original','custom-role','codex',f.target(session));
  releaseWithoutBinding(f.store);
  const before=f.rows();const r=f.hook(session,{source:'resume'});
  assert.deepEqual(f.rows(),before);
  assert.equal(r.status,1);assert.match(r.stderr,/resume|identity/);
});

test('registration refuses the same UUID in another team',t=>{
  const f=fixture(t),session=randomUUID();f.store.register('original','reviewer','codex',f.target(session));
  try {f.store.register('other','reviewer','codex',f.target(session));} catch {}
  assert.deepEqual(f.rows().map(x=>x.team),['original']);
});

test('conflicting Hook environment and project team leave registration unchanged',t=>{
  const f=fixture(t);f.map({[f.worktree]:'trial'});const r=f.hook(randomUUID(),{extraEnv:{SEATWIRE_TEAM:'ambient'}});
  assert.equal(f.rows().length,0);assert.equal(r.status,1);assert.match(r.stderr,/conflict/);
});

test('an explicit initial team and name retain precedence over environment and mapping',t=>{
  const f=fixture(t);f.map({[f.worktree]:'trial'});
  const r=f.hook(randomUUID(),{args:['--team','manual','--name','reviewer'],extraEnv:{SEATWIRE_TEAM:'ambient'}});
  assert.equal(r.status,0,r.stderr);assert.deepEqual(f.rows().map(x=>[x.team,x.name]),[['manual','reviewer']]);
});

test('an explicit team cannot move a registered UUID',t=>{
  const f=fixture(t),session=randomUUID();f.map({[f.worktree]:'trial'});f.store.register('original','reviewer','codex',{...f.target(session),witness:'expired'});
  const before=f.rows(),r=f.hook(session,{source:'resume',args:['--team','other']});
  assert.deepEqual(f.rows(),before);assert.equal(r.status,1);assert.match(r.stderr,/conflict/);
});

test('legacy UUID duplicates are refused even with an explicit team',t=>{
  const f=fixture(t),session=randomUUID();f.store.register('original','reviewer','codex',f.target(session));
  f.store.db.prepare("INSERT INTO agents SELECT 'other',name,kind,target,generation,notified,lease,lease_until,retry_at,failures,error FROM agents").run();
  const before=f.rows(),r=f.hook(session,{source:'resume',args:['--team','original']});
  assert.deepEqual(f.rows(),before);assert.equal(r.status,1);assert.match(r.stderr,/ambiguous/);
});

test('Git root lookup uses the Hook worktree subdirectory and ignores inherited GIT_DIR',t=>{
  const f=fixture(t),sub=join(f.worktree,'sub');mkdirSync(sub);f.map({[f.worktree]:'trial'});
  const r=f.hook(randomUUID(),{cwd:sub,extraEnv:{GIT_DIR:join(f.repo,'.git'),GIT_WORK_TREE:f.repo}});
  assert.equal(r.status,0,r.stderr);assert.equal(f.rows()[0].team,'trial');
  assert.equal(JSON.parse(f.rows()[0].target).project,sub);
});

test('a released automatic mailbox is not rebound even with startup metadata',t=>{
  const f=fixture(t),session=randomUUID();f.map({[f.worktree]:'trial'});f.store.register('original',`codex-${session}`,'codex');
  const before=f.rows(),r=f.hook(session);assert.deepEqual(f.rows(),before);assert.equal(r.status,1);
});

test('an identical resumed target preserves generation, progress, lease and unread data',t=>{
  const f=fixture(t),session=randomUUID(),target=f.target(session);
  f.store.register('original','reviewer','codex',target);f.store.register('original','sender','claude-code');
  f.store.send('original','sender','reviewer','retained');f.store.claim();
  const before=f.rows(),messages=f.store.inbox('original','reviewer',true);
  const identity=f.store.registerSession('codex',target,{source:'resume',project:{team:'new-team'}});
  assert.deepEqual(identity,{team:'original',name:'reviewer'});assert.deepEqual(f.rows(),before);
  assert.deepEqual(f.store.inbox('original','reviewer',true),messages);
});

test('unconfigured worktrees retain source-free and resume compatibility even with another project configured',t=>{
  const f=fixture(t);f.map({[f.worktree]:'trial'});
  for(const source of [undefined,'resume','compact','legacy-source']) {
    const session=randomUUID(),r=f.hook(session,{cwd:f.repo,input:{source}});
    assert.equal(r.status,0,r.stderr);
    assert.equal(f.rows().find(x=>x.name===`codex-${session}`).team,'default');
  }
});

test('configured worktrees reject unknown sources, including explicit identities and existing UUIDs',t=>{
  const f=fixture(t);f.map({[f.worktree]:'trial'});
  const registered=randomUUID();f.store.register('original','reviewer','codex',f.target(registered));
  const before=f.rows();
  for(const session of [registered,randomUUID()]) for(const source of [undefined,'legacy-source']) {
    const r=f.hook(session,{input:{source},args:['--team','original','--name','reviewer']});
    assert.deepEqual(f.rows(),before);assert.equal(r.status,1);assert.match(r.stderr,/source/);
  }
});

test('startup, clear and fork can create fresh configured identities',t=>{
  const f=fixture(t);f.map({[f.worktree]:'trial'});
  for(const source of ['startup','clear','fork']) {
    const session=randomUUID(),r=f.hook(session,{source});assert.equal(r.status,0,r.stderr);
    assert.equal(f.rows().find(x=>x.name===`codex-${session}`).team,'trial');
  }
});

test('resume and compact require an existing UUID in configured worktrees',t=>{
  const f=fixture(t);f.map({[f.worktree]:'trial'});
  for(const source of ['resume','compact']) {
    const session=randomUUID();f.store.register('original',`custom-${source}`,'codex',f.target(session));
    releaseWithoutBinding(f.store,`WHERE name='custom-${source}'`);
    const before=f.rows(),r=f.hook(session,{source,args:['--team','original','--name',`custom-${source}`]});
    assert.deepEqual(f.rows(),before);assert.equal(r.status,1);assert.match(r.stderr,/restore/);
  }
});

test('compact preserves identity even when the worktree now selects another team',t=>{
  const f=fixture(t),session=randomUUID();f.map({[f.worktree]:'new-team'});
  f.store.register('original','reviewer','codex',{...f.target(session),...exitedProcess(t)});
  const r=f.hook(session,{source:'compact'});assert.equal(r.status,0,r.stderr);
  assert.deepEqual(f.rows().map(x=>[x.team,x.name]),[['original','reviewer']]);
});

test('legacy unconfigured path cannot recover a cleared custom UUID association',t=>{
  const f=fixture(t),session=randomUUID();f.map({[f.worktree]:'trial'});
  f.store.register('original','custom','codex',f.target(session));
  releaseWithoutBinding(f.store);
  const old=f.rows()[0],r=f.hook(session,{cwd:f.repo,input:{source:undefined}});
  assert.equal(r.status,0,r.stderr);
  assert.deepEqual(f.rows().find(x=>x.name==='custom'),old);
  assert.equal(f.rows().find(x=>x.name===`codex-${session}`).team,'default');
});

test('invalid project settings are diagnosed without changing the database',t=>{
  const f=fixture(t),file=join(f.config,'seatwire/projects.json');
  for(const contents of ['{',JSON.stringify({version:1,projects:{[f.worktree]:['trial']}}),' '.repeat(65537)]) {
    writeFileSync(file,contents,{mode:0o600});const r=f.hook(randomUUID());
    assert.equal(r.status,1);assert.equal(f.rows().length,0);
  }
  f.map({[f.worktree]:'trial'});chmodSync(file,0o666);
  const r=f.hook(randomUUID());assert.equal(r.status,1);assert.equal(f.rows().length,0);assert.match(r.stderr,/permissions/);
});

test('canonical root aliases are rejected and non-Git directories stay unconfigured',t=>{
  const f=fixture(t),alias=join(f.dir,'alias');symlinkSync(f.worktree,alias);
  f.map({[f.worktree]:'trial',[alias]:'other'});
  assert.equal(f.hook(randomUUID()).status,1);assert.equal(f.rows().length,0);
  f.map({[f.worktree]:'trial'});const outside=join(f.dir,'outside');mkdirSync(outside);
  const session=randomUUID(),r=f.hook(session,{cwd:outside,input:{source:undefined}});
  assert.equal(r.status,0,r.stderr);assert.equal(f.rows()[0].team,'default');
});

test('Git is not required without settings, but failed observation never chooses default',t=>{
  const f=fixture(t),session=randomUUID();
  const legacy=f.hook(session,{input:{source:undefined},extraEnv:{PATH:'/nonexistent'}});
  assert.equal(legacy.status,0,legacy.stderr);assert.equal(f.rows()[0].team,'default');
  f.map({[f.worktree]:'trial'});const before=f.rows();
  const failed=f.hook(randomUUID(),{extraEnv:{PATH:'/nonexistent'}});
  assert.equal(failed.status,1);assert.match(failed.stderr,/observe/);assert.deepEqual(f.rows(),before);
});

test('worktree root observation preserves spaces in directory names',t=>{
  const f=fixture(t),spaced=join(f.dir,'trial space ');
  f.git('-C',f.repo,'worktree','add','--quiet','-b','spaced',spaced);f.map({[spaced]:'trial'});
  const r=f.hook(randomUUID(),{cwd:spaced});assert.equal(r.status,0,r.stderr);
  assert.equal(f.rows()[0].team,'trial');assert.equal(JSON.parse(f.rows()[0].target).project,spaced);
});

test('missing Git metadata in a configured root never falls back to legacy registration',t=>{
  const f=fixture(t);f.map({[f.worktree]:'trial'});
  renameSync(join(f.worktree,'.git'),join(f.worktree,'.git-disabled'));
  const r=f.hook(randomUUID(),{input:{source:undefined}});
  assert.equal(f.rows().length,0);assert.equal(r.status,1);assert.match(r.stderr,/observe/);
});

test('metadata loss cannot select an enclosing checkout instead of the configured worktree',t=>{
  const f=fixture(t),nested=join(f.repo,'trial');
  f.git('-C',f.repo,'worktree','add','--quiet','-b','nested',nested);f.map({[nested]:'trial'});
  renameSync(join(nested,'.git'),join(nested,'.git-disabled'));
  const r=f.hook(randomUUID(),{cwd:nested,input:{source:undefined}});
  assert.equal(f.rows().length,0);assert.equal(r.status,1);assert.match(r.stderr,/observe/);
});

test('a valid nested unconfigured repository does not inherit its enclosing worktree team',t=>{
  const f=fixture(t),nested=join(f.worktree,'nested');f.git('init','--quiet',nested);f.map({[f.worktree]:'trial'});
  const r=f.hook(randomUUID(),{cwd:nested,input:{source:undefined}});
  assert.equal(r.status,0,r.stderr);assert.equal(f.rows()[0].team,'default');
});

test('a missing configured root names its settings entry and refuses new registrations in every directory',t=>{
  const f=fixture(t),gone=join(f.dir,'removed-worktree'),file=join(f.config,'seatwire/projects.json');
  mkdirSync(gone);f.map({[f.worktree]:'trial',[gone]:'other'});rmSync(gone,{recursive:true});
  const registered=randomUUID();f.store.register('original','reviewer','codex',{...f.target(registered),...exitedProcess(t)});
  const before=f.rows();
  // New sessions stay fail-closed, in unrelated and configured directories alike.
  for(const [session,source,cwd] of [[randomUUID(),'startup',f.repo],[randomUUID(),'startup',f.worktree],[randomUUID(),'resume',f.repo]]) {
    const r=f.hook(session,{cwd,source});
    assert.equal(r.status,1);assert.deepEqual(f.rows(),before);
    assert.ok(r.stderr.includes(file),r.stderr);assert.ok(r.stderr.includes(gone),r.stderr);assert.match(r.stderr,/remove/);
  }
});

test('unobservable settings still return a bound session that reports a recognized source',t=>{
  const f=fixture(t),gone=join(f.dir,'removed-worktree'),file=join(f.config,'seatwire/projects.json');
  const [bound,cleared,duplicated]=[randomUUID(),randomUUID(),randomUUID()];
  f.store.register('original','reviewer','codex',{...f.target(bound),...exitedProcess(t)});
  f.store.register('original','cleared','codex',{...f.target(cleared),...exitedProcess(t)});
  f.store.register('original','first','codex',{...f.target(duplicated),...exitedProcess(t)});
  // An older binary can leave a UUID in several targets; its binding then selects nothing.
  f.store.db.prepare("INSERT INTO agents SELECT 'other',name,kind,target,generation,notified,lease,lease_until,retry_at,failures,error FROM agents WHERE name='first'").run();
  const session=name=>JSON.parse(f.rows().find(x=>x.team==='original' && x.name===name).target ?? 'null')?.session ?? null;
  const refused=(id,options,error=file)=>{
    const before=f.rows(),r=f.hook(id,options);
    assert.equal(r.status,1);assert.ok(r.stderr.includes(error),r.stderr);assert.deepEqual(f.rows(),before);
  };
  for(const settings of ['root-unavailable','invalid']) {
    if(settings==='root-unavailable') {mkdirSync(gone);f.map({[f.worktree]:'trial',[gone]:'other'});rmSync(gone,{recursive:true});}
    else writeFileSync(file,'{',{mode:0o600});
    // The settings cannot say whether a worktree is configured, so new sessions and a bound
    // session without a source a configured worktree accepts are refused with the settings error.
    refused(randomUUID(),{cwd:f.repo});
    refused(randomUUID(),{cwd:f.worktree,source:'clear'});
    refused(bound,{cwd:f.repo,input:{source:undefined}});
    refused(bound,{cwd:f.worktree,source:'unknown'});
    refused(duplicated,{cwd:f.repo,source:'resume'});
    refused(bound,{cwd:f.repo,source:'resume',args:['--team','other']},'explicit identity conflicts');
    f.store.db.prepare("UPDATE agents SET target=NULL WHERE name='cleared'").run();
    for(const [id,name,source,cwd] of [[bound,'reviewer','resume',f.repo],[bound,'reviewer','compact',f.worktree],[cleared,'cleared','startup',f.worktree]]) {
      const r=f.hook(id,{cwd,source});assert.equal(r.status,0,r.stderr);
      assert.match(r.stdout,new RegExp(`seatwire: ${name}@original;`));assert.equal(session(name),id);
    }
    assert.ok(!f.rows().some(x=>x.name.startsWith('codex-')));
  }
});

test('unobservable Git roots and cwds also return only bound sessions, under the ownership rules',t=>{
  const f=fixture(t),bin=join(f.dir,'empty-bin'),[bound,owner,successor]=[randomUUID(),randomUUID(),randomUUID()];
  mkdirSync(bin);f.map({[f.worktree]:'trial'});
  f.store.register('original','reviewer','codex',{...f.target(bound),...exitedProcess(t)});
  const refused=(id,options,error)=>{
    const before=f.rows(),r=f.hook(id,options);
    assert.equal(r.status,1);assert.match(r.stderr,error);assert.deepEqual(f.rows(),before);
  };
  // PATH without Git makes the worktree root unobservable; a missing cwd cannot be resolved.
  const observations=[[{extraEnv:{PATH:bin}},/cannot observe Git worktree root/],[{cwd:join(f.dir,'missing')},/ENOENT/]];
  for(const [options,error] of observations) {
    refused(randomUUID(),{...options,source:'startup'},error);
    refused(bound,{...options,input:{source:undefined}},error);
    const r=f.hook(bound,{...options,source:'clear'});assert.equal(r.status,0,r.stderr);
    assert.match(r.stdout,/seatwire: reviewer@original;/);
  }
  // A live successor keeps the name: the exception does not bypass ownership.
  f.store.register('original','lead','codex',{...f.target(owner),...exitedProcess(t)});
  f.store.register('original','lead','codex',f.target(successor));
  writeFileSync(join(f.config,'seatwire/projects.json'),'{',{mode:0o600});
  refused(owner,{cwd:f.repo,source:'resume'},/agent name owned by live session/);
});

test('an inherited SEATWIRE_NAME resolves in the configured team its SessionStart chose',t=>{
  const f=fixture(t),session=randomUUID();f.map({[f.worktree]:'trial'});
  const r=f.hook(session,{extraEnv:{SEATWIRE_NAME:'impl'}});assert.equal(r.status,0,r.stderr);
  assert.deepEqual(f.rows().map(x=>[x.team,x.name]),[['trial','impl']]);
  const whoami=spawnSync(process.execPath,[cli,'whoami'],{cwd:f.worktree,encoding:'utf8',timeout:10000,env:{...process.env,
    XDG_STATE_HOME:f.state,XDG_CONFIG_HOME:f.config,SEATWIRE_TEAM:'',SEATWIRE_NAME:'impl',SEATWIRE_LAUNCH_ID:'',CODEX_THREAD_ID:session,CLAUDE_SESSION_ID:'',CLAUDE_CODE_SESSION_ID:''}});
  assert.equal(whoami.status,0,whoami.stderr);assert.deepEqual(JSON.parse(whoami.stdout),{team:'trial',name:'impl'});
});

test('doctor reports project-team settings and root availability without Git or mailbox changes',t=>{
  const f=fixture(t),gone=join(f.dir,'removed-worktree'),file=join(f.config,'seatwire/projects.json'),bin=join(f.dir,'bin');
  mkdirSync(bin);for(const cmd of ['codex','claude']) writeFileSync(join(bin,cmd),`#!${process.execPath}\nconsole.log('fixture');\n`,{mode:0o700});
  // PATH holds only these stubs, so a Git call would fail instead of passing unnoticed.
  const env={...process.env,XDG_CONFIG_HOME:f.config,PATH:bin,SEATWIRE_CODEX:join(bin,'codex'),SEATWIRE_TEAM:'',SEATWIRE_NAME:'',CODEX_THREAD_ID:'',CLAUDE_SESSION_ID:'',CLAUDE_CODE_SESSION_ID:''};
  const doctor=()=>{
    const r=spawnSync(process.execPath,[cli,'--state-home',f.state,'doctor'],{env,encoding:'utf8',timeout:10000});
    assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout).projects;
  };
  const before=f.rows();
  assert.deepEqual(doctor(),{settings:file,state:'missing'});
  mkdirSync(gone);f.map({[f.worktree]:'trial',[gone]:'other'});
  assert.deepEqual(doctor(),{settings:file,state:'ok',roots:[{root:f.worktree,team:'trial',available:true},{root:gone,team:'other',available:true}]});
  rmSync(gone,{recursive:true});
  const unavailable=doctor();
  assert.equal(unavailable.state,'root-unavailable');assert.ok(unavailable.error.includes(gone),unavailable.error);
  assert.deepEqual(unavailable.roots,[{root:f.worktree,team:'trial',available:true},{root:gone,team:'other',available:false,reason:'ENOENT'}]);
  writeFileSync(file,'{',{mode:0o600});
  const invalid=doctor();assert.equal(invalid.state,'invalid');assert.ok(invalid.error.includes(file),invalid.error);
  assert.deepEqual(f.rows(),before);
});

test('a bound session returns to its custom mailbox after its target was cleared',t=>{
  const f=fixture(t);f.map({[f.worktree]:'trial'});
  for(const [cwd,source] of [[f.repo,undefined],[f.worktree,'resume'],[f.worktree,'compact']]) {
    const session=randomUUID(),role=`custom-${source ?? 'legacy'}`;
    f.store.register('original',role,'codex',f.target(session));
    // Clearing a target, as supersede and managed revocation do, keeps the binding.
    f.store.db.prepare('UPDATE agents SET target=NULL WHERE name=?').run(role);
    assert.deepEqual(currentIdentity(f.store,{env:{CODEX_THREAD_ID:session}}),{team:'original',name:role});
    const r=f.hook(session,{cwd,input:{source}});assert.equal(r.status,0,r.stderr);
    assert.equal(JSON.parse(f.rows().find(x=>x.name===role).target).session,session);
    assert.ok(!f.rows().some(x=>x.name===`codex-${session}`));
  }
});

test('a bound session cannot move to another mailbox after its target was cleared',t=>{
  const f=fixture(t),session=randomUUID();
  f.store.register('original','reviewer','codex',f.target(session));
  f.store.db.prepare('UPDATE agents SET target=NULL').run();
  const before=f.rows();
  assert.throws(()=>f.store.register('other','reviewer','codex',f.target(session)),/already assigned/);
  assert.throws(()=>f.store.register('original','renamed','codex',f.target(session)),/already assigned/);
  assert.deepEqual(f.rows(),before);
});

test('opening the store adopts sessions registered without bindings and leaves duplicates ambiguous',t=>{
  const f=fixture(t),[single,duplicated,moved]=[randomUUID(),randomUUID(),randomUUID()];
  f.store.register('original','single','codex',f.target(single));
  f.store.register('original','first','codex',f.target(duplicated));
  f.store.register('original','old-home','codex',f.target(moved));
  f.store.db.prepare('DELETE FROM session_bindings').run();
  // An older binary can leave a duplicated UUID, or register a released UUID elsewhere.
  f.store.db.prepare("INSERT INTO agents SELECT 'other',name,kind,target,generation,notified,lease,lease_until,retry_at,failures,error FROM agents WHERE name='first'").run();
  f.store.db.prepare("INSERT INTO agents(team,name,kind,target,generation) SELECT 'other','new-home',kind,target,generation FROM agents WHERE name='old-home'").run();
  f.store.db.prepare("UPDATE agents SET target=NULL WHERE name='old-home'").run();
  f.store.db.prepare("INSERT INTO session_bindings VALUES(?,'codex','original','old-home',0)").run(moved);
  const bindings=()=>{
    const reopened=new Store(join(f.state,'seatwire'));
    try { return reopened.db.prepare('SELECT session,team,name FROM session_bindings ORDER BY session').all(); } finally { reopened.close(); }
  };
  const adopted=bindings(),of=session=>adopted.filter(b=>b.session===session).map(b=>[b.team,b.name]);
  assert.deepEqual(of(single),[['original','single']]);
  assert.deepEqual(of(duplicated),[]);
  assert.deepEqual(of(moved),[['other','new-home']]);
  assert.deepEqual(bindings(),adopted);
  assert.throws(()=>currentIdentity(f.store,{env:{CODEX_THREAD_ID:duplicated}}),/ambiguous/);
  assert.equal(currentIdentity(f.store,{env:{CODEX_THREAD_ID:duplicated},team:'other'}).team,'other');
});
