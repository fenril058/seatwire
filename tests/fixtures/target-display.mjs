import { readFileSync, lstatSync } from 'node:fs';
import { Store } from '../../src/store.mjs';
import { pidNamespace } from '../../src/identity.mjs';
const data=JSON.parse(readFileSync(process.argv[2],'utf8'));
const store=new Store(data.base+'/seatwire');
let denied=null;try{lstatSync('/proc/'+data.old.pid);}catch(e){denied=e.code;}
const status=store.status().find(row=>row.name==='owner');
console.log(JSON.stringify({denied,namespaceSame:pidNamespace()===data.old.pidNamespace,
  status:{online:status.online,state:status.notification.state},
  peers:store.peers('test',data.base).map(row=>[row.name,row.online]),
  delivery:store.delivery('test','owner').notification}));
store.close();
