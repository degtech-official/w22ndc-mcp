import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const artifact = process.env.W22_TEST_ARTIFACT || fileURLToPath(new URL('./dist/w22ndc-mcp.mjs', import.meta.url));
async function localFolder(t) {
  const dir = await mkdtemp(join(tmpdir(),'w22ndc-test-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}
async function client(t, server, dir, credentials) {
  const args = [artifact,'--server',server,'--session-dir',dir];
  if (credentials) args.push('--credentials',credentials);
  const mcp = new Client({name:'w22ndc-verification',version:'1'});
  await mcp.connect(new StdioClientTransport({command:process.execPath,args}));
  t.after(() => mcp.close());
  const info = mcp.getServerVersion();
  assert.equal(info.name, 'w22ndc-mcp');
  assert.equal(info.title, 'W22NDC');
  assert.equal(info.websiteUrl, 'https://w22ndc.sknt.ru/mcp/');
  assert.deepEqual(info.icons, [{src:'https://w22ndc.sknt.ru/assets/chassis-mark.png', mimeType:'image/png', sizes:['192x192']}]);
  return mcp;
}
const call = (mcp,name,args={}) => mcp.callTool({name,arguments:args});
function checkInvitation(result, server, code, role, expectQr = false) {
  const {invitation} = result.structuredContent;
  assert.deepEqual(invitation, {code, role, server, ...(server === 'https://w22ndc.sknt.ru' ?
    {url:server + '/mcp/' + {OBSERVER:'watch',CONTROL:'play',ROOM:'room',OPPONENT:'room'}[role] + '/' + code} : {})});
  assert.equal(result.structuredContent.token, undefined);
  assert.deepEqual(result.content.map(item => item.type), expectQr ? ['text','image'] : ['text']);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  if (!expectQr) return;
  assert.equal(result.content[1].mimeType, 'image/png');
  const png = Buffer.from(result.content[1].data, 'base64');
  assert.equal(png.subarray(0,8).toString('hex'), '89504e470d0a1a0a');
}
async function ok(mcp,name,args) {
  const result = await call(mcp,name,args);
  assert.ok(!result.isError, name + ': ' + JSON.stringify(result.content));
  return result.structuredContent;
}

test('WebSocket preserves part IDs, integer resources and map units',async()=>{
  const {orderPacket}=await import('./speedlink.mjs');
  const cases=[
    [{type:'TAKE',pileId:7,partIds:['cpu-43']},8,[7,'cpu-43']],
    [{type:'TAKE',targetUnitId:'unit:u'},8,['unit:u']],
    [{type:'LOAD_ID',partIds:['cpu-1']},20,['cpu-1']],
    [{type:'LOAD_RAW',metal:0,electronics:31},21,[0,31]],
    [{type:'HANDOFF',targetUnitId:'u',partIds:['cpu-5']},22,['u','cpu-5']],
    [{type:'PASS_RAW',targetUnitId:'u',metal:7,electronics:11},23,['u',7,11]],
    [{type:'PATCH',targetUnitId:'u',points:4},24,['u',4]],
    [{type:'PATCH',targetUnitId:'u'},24,['u']],
    [{type:'PATCH',targetUnitId:'u',targetPartId:'motor'},24,['u',null,null,'motor']],
    [{type:'PATCH',targetUnitId:'u',targetPartId:'cpu',points:4,partIds:['spare']},24,['u',4,'spare','cpu']],
    [{type:'PATCH',targetUnitId:'u',partIds:['a']},24,['u',null,'a']],
    [{type:'PATCH',targetUnitId:'u',partIds:['a'],points:7},24,['u',7,'a']],
    [{type:'FIRE',targetUnitId:'u',partIds:['a']},15,['u','a']],
    [{type:'REARM'},17,[]],
    [{type:'REARM',partIds:['m']},17,['m']],
    [{type:'REARM',targetUnitId:'u',partIds:['m']},17,['u','m']],
    [{type:'REFIT',targetUnitId:'u',targetPartId:'old',partIds:['fresh']},39,['u','old','fresh']],
    [{type:'REFIT',targetUnitId:'u',partIds:['fresh']},39,['u',null,'fresh']],
    [{type:'REFIT',targetUnitId:'u',targetPartId:'old'},39,['u','old',null]],
    [{type:'SWAP_CPU',targetUnitId:'v'},25,['v']],
    [{type:'BOARD_SWAP',targetUnitId:'v'},40,['v']],
    [{type:'FLARE'},26,[]],
    [{type:'SERVICE',partIds:['d-8']},27,['d-8']],
    [{type:'TOUCH',targetUnitId:'v'},28,['v']],
    [{type:'RELEASE'},29,[]],
    [{type:'SALVO',target:{x:22.71,y:8}},30,[2271,800]],
    [{type:'PULSE'},31,[]],
    [{type:'UNLOAD_RAW'},32,[]],
    [{type:'DETACH_TRAIN'},41,[]]
  ];
  for (const [command,code,data] of cases)
    assert.deepEqual(orderPacket('unit',command),[32,2,'unit',code,data]);
});

test('discovery, credential isolation and errors through a real stdio client',async t => {
  const dir = await localFolder(t);
  const id = 'a4d3283a-91be-468e-8e43-de16097da78b';
  const secret = 'fixture-token';
  const paths = [];
  const server = createServer((req,res) => {
    paths.push(req.url);
    res.setHeader('content-type','application/json');
    if (req.url === '/api/v2/games') {
      res.writeHead(201); return res.end(JSON.stringify({gameId:id,token:secret}));
    }
    if (req.headers.authorization !== 'Bearer ' + secret || req.headers['x-game-id'] !== id) { res.writeHead(401); return res.end('{}'); }
    if (req.url.endsWith('/orders')) { res.writeHead(409); return res.end('{"error":"NO_LINK"}'); }
    res.end('{"mode":"campaign","phase":"RUNNING","objectives":[{"id":"recon","phase":"RUNNING"}]}');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const first = await client(t,origin,dir);
  const tools = (await first.listTools()).tools;
  assert.equal(tools.length,36);
  assert.ok(!tools.some(t=>t.name.startsWith('camera_') || t.name==='latest_photo'));
  const props=name=>tools.find(tool=>tool.name===name).inputSchema.properties;
  assert.ok(!Object.hasOwn(props('create_match'),'debug'));
  assert.deepEqual(props('create_game').mission.enum,['recon','assembly','training-range','wave-speedlink','part-condition','recovery']);
  const variants=tools.find(t=>t.name==='send_order').inputSchema.properties.order.oneOf;
  assert.deepEqual(variants.filter(v=>v.properties.type.const==='REARM').map(v=>v.required),
    [['type'],['type','targetUnitId','partIds']]);
  for(const name of ['ffa_economy','cancel_workshop']) assert.ok(tools.some(t=>t.name===name));
  for (const role of ['play','watch','room']) {
    const result=await call(first,'join_room',{roomCode:'https://w22ndc.sknt.ru/mcp/'+role+'/ABCDEFGH'});
    assert.equal(result.structuredContent.error,'SERVER_MISMATCH');
  }
  for (const roomCode of ['https://example.org/mcp/play/ABCDEFGH','https://w22ndc.sknt.ru/mcp/play/ABCDEFGH?x','ABC00000','ABCDEFGH/'])
    assert.ok((await call(first,'join_room',{roomCode})).isError);
  assert.deepEqual(paths,[]);
  assert.ok(tools.every(tool => tool.inputSchema.type === 'object'));
  const created = await ok(first,'create_game',{mission:'recon'});
  assert.deepEqual(created,{gameId:id,persisted:true});
  const fresh = await client(t,origin,dir);
  assert.equal((await ok(fresh,'connect_game',{gameId:id})).phase,'RUNNING');
  const order = await call(first,'send_order',{gameId:id,unitId:'scout',order:{type:'GO',target:{x:12,y:14}}});
  assert.equal(order.structuredContent.error,'NO_LINK');
  assert.equal(order.structuredContent.status,409);
  assert.ok(!JSON.stringify(order).includes(secret));
  const before = paths.length;
  assert.ok((await call(first,'get_game',{gameId:'../wrong'})).isError);
  assert.ok((await call(first,'send_order',{gameId:id,unitId:'scout',order:{type:'INSPECT'}})).isError);
  assert.equal(paths.length,before);
  const other = await localFolder(t);
  const file = join(other,'player.json');
  const imported = await client(t,origin,other,file);
  await writeFile(file,JSON.stringify({server:'http://elsewhere',gameId:id,token:secret}));
  assert.equal((await call(imported,'connect_game',{gameId:id})).structuredContent.error,'CREDENTIALS_MISSING');
  assert.equal(paths.length,before);
  await writeFile(file,'\uFEFF' + JSON.stringify({server:origin,gameId:id,token:secret}));
  assert.equal((await ok(imported,'get_game',{gameId:id})).phase,'RUNNING');
});

test('invitation PNG requires an explicit includeQr per call', async t => {
  const gameId = crypto.randomUUID();
  const invitations = {observationCode:'ABCDEFGH',controlCode:'JKLMNPQR',roomCode:'STUVWXYZ'};
  const requests = [];
  const server = createServer(async (req,res) => {
    res.setHeader('content-type','application/json');
    if (req.url === '/api/v2/games') {
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      return res.end(JSON.stringify({gameId,token:'fixture-token',...invitations}));
    }
    if (req.url === '/api/v2/rooms/slots')
      return res.end(JSON.stringify({invitations,slots:[{occupied:false}],preview:true}));
    res.writeHead(404).end('{}');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const mcp = await client(t,origin,await localFolder(t));
  const {tools} = await mcp.listTools();
  for (const [name,args,code,role] of [
    ['create_game',{mission:'recon'},invitations.observationCode,'OBSERVER'],
    ['create_match',{},invitations.controlCode,'CONTROL'],
    ['room_invitation',{gameId,role:'ROOM'},invitations.roomCode,'ROOM']
  ]) {
    const schema = tools.find(tool => tool.name === name).inputSchema;
    assert.equal(schema.properties.includeQr.default,false);
    for (const options of [{},{includeQr:true},{includeQr:false}]) {
      const result = await call(mcp,name,{...args,...options});
      checkInvitation(result,origin,code,role,options.includeQr);
    }
    assert.ok((await call(mcp,name,{...args,includeQr:'true'})).isError);
  }
  assert.equal(requests.length,6);
  assert.ok(requests.every(body => !('includeQr' in body)));
});

test('released artifact against an isolated W22NDC game', {skip:!process.env.W22_TEST_SERVER}, async t => {
  const server = process.env.W22_TEST_SERVER;
  const dir = await localFolder(t);
  const mcp = await client(t,server,dir);
  const session = async mission => (await ok(mcp,'create_game',{mission})).gameId;
  const recon = await session('recon');
  const game = await ok(mcp,'get_game',{gameId:recon});
  assert.equal(game.phase,'RUNNING');
  assert.ok(!('state' in game) && !('units' in game));
  assert.deepEqual((await ok(mcp,'list_locators',{gameId:recon})).locators,['scout','base']);
  const {x,y} = (await ok(mcp,'scan_locator',{gameId:recon,unitId:'scout'})).locator.position;
  const inspection=await ok(mcp,'inspect_drones',{gameId:recon,unitId:'scout',unitIds:['scout','unknown']});
  assert.deepEqual(inspection.drones.map(d=>d.unitId),['scout']);
  assert.ok(inspection.drones[0].installedParts.length>0 && inspection.drones[0].orders.available.includes('GO'));
  const {orderId} = await ok(mcp,'send_order',{gameId:recon,unitId:'scout',order:{type:'GO',target:{x:x+2,y}}});
  let outcome;
  for (let n=0;n<50;n++) {
    const result = await call(mcp,'get_order_outcome',{gameId:recon,orderId});
    if (!result.isError) { outcome = result.structuredContent; break; }
    await new Promise(resolve => setTimeout(resolve,150));
  }
  assert.equal(outcome?.orderId,orderId);
  assert.equal(outcome.outcome,'ARRIVED');
  assert.ok(Array.isArray((await ok(mcp,'scan_locator',{gameId:recon,unitId:'scout'})).objects));
  assert.ok((await ok(mcp,'get_field',{gameId:recon})).piles.length);
  const target={gameId:recon,unitId:'scout'};
  const plan=await ok(mcp,'send_order',{...target,order:{type:'GO',target:{x:x+17,y:y+30}}});
  const queue=await ok(mcp,'get_queue',target);
  assert.ok([queue.current,...queue.queue].some(o=>o?.id===plan.orderId));
  assert.ok([...queue.running,...queue.queue].some(o=>o.id===plan.orderId));
  assert.ok((await ok(mcp,'edit_queue',{...target,edit:{action:'CLEAR'}})).updated);
  const empty=await ok(mcp,'get_queue',target);
  assert.equal(empty.current,null);
  assert.deepEqual(empty.queue,[]);
  assert.deepEqual(empty.running,[]);
  const assembly = await session('assembly');
  assert.ok((await ok(mcp,'workshop_action',{gameId:assembly,action:{type:'DEPLOY_COLLECTOR'}})).orderId);
  const collector={gameId:assembly,unitId:'collector'};
  const drop=await ok(mcp,'send_order',{...collector,transport:'ws',order:{type:'DROP_CARGO',partIds:['missing']}});
  const dismantle=await ok(mcp,'send_order',{...collector,order:{type:'DISASSEMBLE'}});
  for (const [result,expected] of [[drop,'PARTS_MISSING'],[dismantle,'DONE']]) {
    let outcome;
    for(let i=0;i<60&&!outcome;i++){
      await new Promise(resolve=>setTimeout(resolve,125));
      const response=await call(mcp,'get_order_outcome',{gameId:assembly,orderId:result.orderId});
      if(!response.isError)outcome=response.structuredContent.outcome;
    }
    assert.equal(outcome,expected);
  }
  const chase = await session('wave-speedlink');
  const drone = {gameId:chase,unitId:'pursuer'};
  const direct = await ok(mcp,'scan_locator',drone);
  const scan = await ok(mcp,'report_locator',{...drone,transport:'ws'});
  const wall = direct.objects.find(o => o.kind === 'WALL');
  if (wall) {
    const same = scan.objects.find(o => o.id === wall.id);
    assert.ok(same && Math.abs(same.position.x - wall.position.x) <= .01);
  }
  const snapshot = await ok(mcp,'speedlink_snapshot',drone);
  assert.ok(snapshot.groups.length);
  assert.equal(snapshot.weapon,undefined);
  const pos = (await ok(mcp,'scan_locator',drone)).locator.position;
  assert.ok((await ok(mcp,'send_order',{...drone,transport:'ws',order:{type:'GO',target:{x:pos.x+2,y:pos.y}}})).orderId);
  assert.ok((await ok(mcp,'cancel_orders',{...drone,transport:'ws'})).cancelled);
  const moved = await ok(mcp,'speedlink_move',{...drone,x:30,y:0,durationMs:250});
  assert.ok(moved.sentSeq >= 2 && moved.released);
  assert.ok((await ok(mcp,'send_order',{...drone,order:{type:'GO',target:pos}})).orderId);

  const foreign = await (await fetch(server+'/api/v2/games',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode:'campaign',campaign:{mission:'recon'}})})).json();
  const otherDir = await localFolder(t);
  const file = join(otherDir,'existing.json');
  await writeFile(file, JSON.stringify({server,...foreign}), {mode:0o600});
  const other = await client(t,server,otherDir,file);
  assert.equal((await ok(other,'connect_game',{gameId:foreign.gameId})).objectives[0].id,'recon');
  assert.ok(Array.isArray((await ok(mcp,'public_rooms')).rooms));
  assert.equal((await call(mcp,'next_mission',{gameId:recon,fromMission:'recon'})).structuredContent.error,'MISSION_NOT_SUCCEEDED');
  await ok(other,'disconnect_center',{gameId:foreign.gameId});
  assert.equal((await ok(other,'get_game',{gameId:foreign.gameId})).phase,'FAILED');
});

test('create and join an artifact match with separate team credentials', {skip:!process.env.W22_TEST_SERVER}, async t => {
  const server = process.env.W22_TEST_SERVER;
  const blue = await client(t,server,await localFolder(t));
  const red = await client(t,server,await localFolder(t));
  const created = await call(blue,'create_match',{publicRoom:true});
  assert.ok(!created.isError);
  const {gameId,team,roomCode} = created.structuredContent;
  checkInvitation(created, server, created.structuredContent.controlCode, 'CONTROL');
  assert.equal(team,'BLUE');
  assert.equal((await ok(blue,'get_game',{gameId})).phase,'WAITING');
  assert.deepEqual((await ok(blue,'list_slots',{gameId})).slots,[{id:'BLUE',occupied:true},{id:'RED',occupied:false}]);
  assert.ok((await ok(red,'public_rooms',{})).rooms.some(room=>room.id === gameId));
  assert.equal((await ok(red,'join_room',{roomCode})).team,'RED');
  assert.equal((await ok(blue,'get_game',{gameId})).phase,'RUNNING');
  const snapshot = await ok(red,'scan_locator',{gameId,unitId:'red-scout'});
  assert.ok(snapshot.arena?.units.length && snapshot.arena.units.every(unit=>unit.id.startsWith('red-')));
  assert.ok((await call(red,'send_order',{gameId,unitId:'blue-scout',order:{type:'GO',target:{x:18,y:15}}})).isError);
  assert.ok(snapshot.arena.remainingTicks <= 18000);
  assert.equal(snapshot.arena.maxAltitudeMeters,18);
  assert.ok(!snapshot.objects.some(contact=>contact.id.startsWith('artifact:')));

  const observer = await client(t,server,await localFolder(t));
  assert.equal((await ok(observer,'join_room',{roomCode:created.structuredContent.observationCode})).role,'OBSERVER');
  const blueView = () => ok(blue,'scan_locator',{gameId,unitId:'blue-scout'});
  async function order(unitId, command, expected) {
    const {orderId} = await ok(blue,'send_order',{gameId,unitId,order:command});
    for (let attempt=0;attempt<70;attempt++) {
      const result = await call(blue,'get_order_outcome',{gameId,orderId});
      if (!result.isError) {
        assert.equal(result.structuredContent.outcome,expected,JSON.stringify(command));
        return;
      }
      await new Promise(resolve => setTimeout(resolve,125));
    }
    assert.fail('Timed out waiting for order result');
  }
  let signal;
  for (const y of [9,19,29,39]) {
    await order('blue-scout',{type:'GO',target:{x:27,y,z:8}},'ARRIVED');
    signal = (await blueView()).objects.find(item=>item.id.startsWith('artifact:pile:'));
    if (signal) break;
  }
  assert.ok(signal,'The scout found the signal on one of the neutral routes');
  const pileId = Number(signal.id.split(':').at(-1));
  assert.ok((await ok(observer,'scan_locator',{gameId,unitId:'blue-scout'})).objects.some(item=>item.id===signal.id));
  const {x,y} = signal.position;
  await order('blue-collector',{type:'GO',target:{x:16,y}},'ARRIVED');
  const {drones:[collector]} = await ok(blue,'inspect_drones',{gameId,unitId:'blue-scout',unitIds:['blue-collector']});
  const clearance = collector.dimensions.lengthMeters/2 + signal.radiusMeters + 0.3;
  await order('blue-collector',{type:'GO',target:{x:x-clearance,y}},'ARRIVED');
  await order('blue-collector',{type:'FACE_PILE',pileId},'DONE');
  await order('blue-collector',{type:'TAKE',pileId},'DONE');
  await order('blue-collector',{type:'PUT_CARGO'},'DONE');
  assert.ok((await blueView()).objects.some(item=>item.id==='artifact:unit:blue-collector'));
  await order('blue-collector',{type:'GO',target:{x:21,y}},'ARRIVED');
  await order('blue-collector',{type:'GO',target:{x:21,y:24}},'ARRIVED');
  await order('blue-collector',{type:'GO',target:{x:16.75,y:24}},'ARRIVED');
  await order('blue-collector',{type:'UNLOAD'},'ARTIFACT_DELIVERED');
  assert.equal((await ok(blue,'get_game',{gameId})).winner,'BLUE');
  assert.equal((await ok(red,'get_game',{gameId})).phase,'FAILED');
});

test('shared side observes the same sensors, with independent HTTP and WebSocket command budgets', {skip:!process.env.W22_TEST_SERVER}, async t => {
  const origin=process.env.W22_TEST_SERVER;
  const request=(method,path,cred,body)=>fetch(origin+'/api/v2'+path,{method,headers:{'Content-Type':'application/json',
    ...(cred?{'X-Game-Id':cred.gameId,Authorization:'Bearer '+cred.token}:{})},body:body&&JSON.stringify(body)});
  const host=await (await request('POST','/games',null,{mode:'campaign',campaign:{mission:'wave-speedlink'}})).json();
  const join=async code=>(await request('POST','/rooms/join',null,{roomCode:code,requestId:crypto.randomUUID()})).json();
  const mate=await join(host.controlCode), viewer=await join(host.observationCode);
  t.after(async()=>{for(const who of [mate,host])await request('DELETE','/rooms/membership',who);});
  const roster=await (await request('GET','/rooms/slots',viewer)).json();
  assert.equal(roster.players.length,2);
  assert.deepEqual(Object.keys(roster.invitations),['observationCode']);
  const observe=async c=>(await (await request('GET','/locators/observations',c)).json()).observations;
  const playerGroups=await observe(host), spectatorGroups=await observe(viewer);
  assert.deepEqual(playerGroups.map(g=>g.view.locator.id),spectatorGroups.map(g=>g.view.locator.id));
  const base=playerGroups.find(g=>g.view.locator.id==='base');
  assert.equal(base?.view.locator.sightRadiusMeters,16);
  assert.equal(base.channel,'WAVE');
  assert(!base.view.units.some(unit=>unit.id==='base'));
  const scout=playerGroups.find(g=>g.view.locator.id==='pursuer');
  assert.ok(scout?.drones.some(d=>d.unitId==='pursuer'));
  const path='/units/pursuer/orders';
  const target={...scout.view.locator.position,x:scout.view.locator.position.x+2};
  assert.equal((await request('POST',path,host,{type:'GO',target})).status,202);
  const fast=await request('DELETE',path,mate);
  assert.equal(fast.status,429);
  const wait=(await fast.json()).retryAfterMs;assert.ok(wait>0&&wait<=1000);
  assert.equal((await request('DELETE',path,viewer)).status,401);
  async function connect(c){
    const socket=new WebSocket(origin.replace(/^http/,'ws')+'/api/v2/speedlink','w22ndc.v3.text');
    let packets=[],listeners=[];
    socket.onmessage=e=>{const p=JSON.parse(e.data);const index=listeners.findIndex(l=>l.match(p));if(index<0)packets.push(p);else listeners.splice(index,1)[0].done(p);};
    const receive=match=>new Promise((resolve,reject)=>{
      const i=packets.findIndex(match);if(i>=0)return resolve(packets.splice(i,1)[0]);
      const timer=setTimeout(()=>reject(Error('missing WebSocket frame')),4000);
      listeners.push({match,done:p=>{clearTimeout(timer);resolve(p);}});
    });
    t.after(()=>socket.close());
    await new Promise((ok,fail)=>{socket.onopen=ok;socket.onerror=fail;});
    const send=p=>socket.send(JSON.stringify(p));
    send([1,1,c.token,crypto.randomUUID(),c.gameId]);await receive(p=>p[0]===2);
    return {send,receive};
  }
  const stream=await connect(viewer);
  stream.send([69,2]);const [,groups]=await stream.receive(p=>p[0]===70);
  assert(groups.some(g=>g.view.locator.id==='base') && groups.every(g=>g.channel==='WAVE'));
  stream.send([33,3,'pursuer']);assert.equal((await stream.receive(p=>p[0]===127))[2],5);
  const pilot=await connect(mate);
  pilot.send([33,20,'pursuer']);await pilot.receive(p=>p[0]===34&&p[1]===20);
  pilot.send([33,21,'pursuer']);const rejected=await pilot.receive(p=>p[0]===127&&p[1]===21);
  assert.equal(rejected[2],11);assert.ok(rejected[3]>0&&rejected[3]<=100);
});

test('campaign player transfers the only seat and keeps the map', {skip:!process.env.W22_TEST_SERVER}, async t => {
  const server = process.env.W22_TEST_SERVER;
  const host = await client(t,server,await localFolder(t));
  const pilot = await client(t,server,await localFolder(t));
  const created = await call(host,'create_game',{mission:'recon'});
  assert.ok(!created.isError);
  const {gameId,roomCode,observationCode} = created.structuredContent;
  checkInvitation(created, server, observationCode, 'OBSERVER');
  const withQr = await call(host,'room_invitation',{gameId,role:'OBSERVER',includeQr:true});
  checkInvitation(withQr, server, observationCode, 'OBSERVER', true);
  assert.equal((await call(pilot,'join_room',{roomCode})).structuredContent.status,409);
  const observer = await client(t,server,await localFolder(t));
  assert.equal((await ok(observer,'join_room',{roomCode:observationCode})).role,'OBSERVER');
  assert.equal((await ok(observer,'list_slots',{gameId})).slots[0].occupied,true);
  assert.equal((await ok(host,'release_slot',{gameId})).role,'OBSERVER');
  assert.equal((await ok(observer,'list_slots',{gameId})).slots[0].occupied,false);
  assert.equal((await ok(pilot,'join_room',{roomCode})).role,'PLAYER');
  const drone = {gameId,unitId:'scout'};
  const view = await ok(host,'scan_locator',drone);
  const target = {x:view.locator.position.x+2,y:view.locator.position.y};
  assert.ok((await ok(pilot,'send_order',{...drone,order:{type:'GO',target}})).orderId);
  const denied = await call(observer,'send_order',{...drone,order:{type:'GO',target}});
  assert.equal(denied.structuredContent.status,401);
});

test('FFA four seats, explicit host launch and side-specific observations', {skip:!process.env.W22_TEST_SERVER}, async t => {
  const server=process.env.W22_TEST_SERVER;
  const host=await client(t,server,await localFolder(t));
  const guest=await client(t,server,await localFolder(t));
  const room=await ok(host,'create_match',{mode:'ffa',publicRoom:false});
  const {gameId,roomCode}=room;
  await ok(guest,'join_room',{roomCode});
  const {slots}=await ok(host,'list_slots',{gameId});
  assert.equal(slots.length,4);
  assert.equal(slots.filter(slot=>slot.occupied).length,2);
  assert.equal((await ok(guest,'get_game',{gameId})).phase,'WAITING');
  assert.ok((await call(guest,'start_match',{gameId})).isError);
  assert.ok((await ok(host,'start_match',{gameId})).started);
  assert.deepEqual((await ok(host,'list_locators',{gameId})).locators,['blue-scout','base']);
  const view=await ok(host,'scan_locator',{gameId,unitId:'blue-scout'});
  assert.equal(view.arena.mapWidth,768);
  assert.equal(view.arena.units.length,2);
  assert.equal(view.arena.units.find(u=>u.id==='blue-collector').model.parts.filter(k=>k==='manipulator').length,2);
  assert.equal(view.arena.workshop.blueprints.LARGE.buildSeconds,60);
  for (const channel of ['all','ws']) {
    const {observations}=await ok(host,'observe_side',{gameId,channel,compact:true});
    assert.equal(observations.length,2);
    assert.equal(observations.filter(g=>g.view.arena.systems).length,1);
    const ids=observations.flatMap(g=>g.drones.map(d=>d.unitId));
    assert.equal(new Set(ids).size,ids.length);
  }
  const catalog=await ok(host,'ffa_economy');
  assert.equal(Object.keys(catalog).length,42);
  assert.ok(catalog.cpu.price.e>0 && catalog.bearing.unique);
  assert.equal(catalog['plate-light'].price.m,1486);
  assert.ok(view.arena.piles.length && view.arena.piles.every(p=>Number.isFinite(p.groundMeters)));
  assert.ok(view.arena.piles.some(p=>p.zone==='local' && p.groundMeters===8));
  assert.equal(view.arena.baseMaxHealth,1920);
  const cells=Object.values(view.arena.systems.batteries);
  assert.ok(cells.length>=5);
  assert.ok(cells.every(c=>c.capacityWh>0 && c.chargeWh<=c.capacityWh && typeof c.charging==='boolean'));
  for(const transport of ['http','ws']){
    const unitId='blue-collector', targetUnitId='blue-scout';
    // The starter has arms but no tool. A legal intent is checked against the actual unit.
    const rejected=await call(host,'send_order',{gameId,unitId,transport,
      order:{type:'REFIT',targetUnitId,targetPartId:'empty',partIds:['spare']}});
    assert.ok(rejected.isError);
    const jump=await call(host,'send_order',{gameId,unitId,transport,
      order:{type:'BOARD_SWAP',targetUnitId:'unit:red-collector'}});
    assert.ok(jump.isError);
  }
  assert.ok((await call(host,'send_order',{gameId,unitId:'blue-collector',
    order:{type:'REFIT',targetUnitId:'blue-scout'}})).isError);
  assert.equal(view.arena.systems.shop.lines.length,1);
  const bay=view.arena.workshop.layout.bays[0];
  assert.deepEqual(view.arena.systems.shop.lines[0].exit,bay.exit);
  assert.deepEqual(view.arena.workshop.exit,bay.exit);
  assert.deepEqual(view.arena.systems.shop.lines[0].blocking,[]);
  const layout=view.arena.workshop.layout;
  assert.equal(layout.reserved.widthMeters,33.2);
  assert.equal(layout.reserved.depthMeters,16);
  assert.equal(layout.facingX,0);
  assert.equal(layout.expansionY,0);
  assert.equal(Math.abs(layout.facingY),1);
  assert.equal(Math.abs(layout.expansionX),1);
  assert.equal(bay.position.y,view.arena.base.position.y);
  assert.equal(bay.position.x,view.arena.base.position.x+12*layout.expansionX);
  assert.equal(bay.gate.x,bay.exit.x);
  assert.equal(bay.exit.y,bay.gate.y+2.5*layout.facingY);
  assert.equal(view.arena.systems.units['blue-scout'].flare,true);
  assert.ok(!view.arena.systems.units['red-scout']);
  const checkResult=async (tool,params,expected)=>{
    const {orderId}=await ok(host,tool,{gameId,...params});
    assert.ok(orderId>0);
    const {outcome}=await ok(host,'get_order_outcome',{gameId,orderId});
    assert.equal(outcome,expected);
    return orderId;
  };
  for (const transport of ['http','ws']) {
    const unitId='blue-collector';
    await checkResult('send_order',{unitId,transport,
      order:{type:'REARM',targetUnitId:'no-such-unit',partIds:['mag']}},'TARGET_LOST');
    for (const partIds of [undefined, [], ['a','b']]) {
      const bad=await call(host,'send_order',{gameId,unitId,transport,
        order:{type:'REARM',targetUnitId:'blue-scout',partIds}});
      assert.ok(bad.isError);
      assert.equal(bad.structuredContent?.status,undefined);
    }
  }
  const aircraft={unitId:'blue-scout',order:{type:'FLARE'}};
  await checkResult('send_order',{...aircraft,transport:'ws'},'FLARE_ACTIVE');
  await checkResult('send_order',aircraft,'NO_DECOY');
  const self=await ok(host,'scan_locator',{gameId,unitId:'base'});
  assert.equal(self.arena.systems.units['blue-scout'].flare,false);
  const peer=await ok(guest,'scan_locator',{gameId,unitId:'base'});
  assert.equal(peer.arena.systems.units['red-scout'].flare,true);
  for (const transport of ['http','ws']) {
    const orderId=await checkResult('workshop_action',{action:{type:'FABRICATE',partIds:['cpu']},transport},'UPGRADE_REQUIRED');
    assert.ok((await call(host,'cancel_workshop',{gameId,orderId,transport})).isError);
  }
  assert.ok((await call(guest,'send_order',{gameId,...aircraft,transport:'ws'})).isError);
  assert.ok((await call(host,'send_order',{gameId,unitId:'blue-collector',order:{type:'LOAD_RAW',metal:1.5,electronics:0}})).isError);
  assert.ok((await call(host,'send_order',{gameId,unitId:'blue-collector',order:{type:'LOAD_RAW',metal:0,electronics:0}})).isError);
  await ok(guest,'disconnect_center',{gameId});
  assert.equal((await ok(host,'get_game',{gameId})).winner,'BLUE');
});

test('commander consent, visible authors and private team orders across four clients', {skip:!process.env.W22_TEST_SERVER}, async t => {
  const members = [];
  for (let i=0; i<4; i++) members.push(await client(t,process.env.W22_TEST_SERVER,await localFolder(t)));
  const [first, second, viewer, opponent] = members;
  const room = await ok(first,'create_match',{mode:'ffa',playerName:'Ирис',publicRoom:false});
  const {gameId,controlCode,observationCode,roomCode} = room;
  assert.equal((await ok(second,'join_room',{roomCode:controlCode,playerName:'Беркут'})).team,'BLUE');
  assert.equal((await ok(viewer,'join_room',{roomCode:observationCode})).role,'OBSERVER');
  await ok(opponent,'join_room',{roomCode,playerName:'Ветер'});
  await ok(first,'start_match',{gameId});
  const slots = who => ok(who,'list_slots',{gameId});
  const allies = (await slots(second)).crew.commanders;
  assert.deepEqual(allies.map(c => [c.name,c.self]),[['Ирис',false],['Беркут',true]]);
  const flare = {gameId,unitId:'blue-scout',order:{type:'FLARE'}};
  const {orderId} = await ok(second,'send_order',{...flare,transport:'ws'});
  const data = await slots(first);
  assert.equal(data.crew.orders[0].commanderId, allies[1].id);
  assert.equal(data.crew.orders[0].orderId, orderId);
  const check = await slots(viewer);
  assert.equal(check.crew.orders[0].name, 'Беркут');
  assert.ok(!check.invitations.controlCode);
  assert.equal((await slots(opponent)).crew.orders.length,0);
  assert.ok((await call(viewer,'send_order',flare)).isError);
  const vote = (who,agree) => ok(who,'vote_surrender',{gameId,agree});
  assert.ok((await call(viewer,'vote_surrender',{gameId,agree:true})).isError);
  const pending = await ok(first,'disconnect_center',{gameId});
  assert.equal(pending.disconnected,false);
  assert.equal(pending.surrender,'PENDING');
  assert.equal(pending.required,2);
  assert.equal((await vote(first,false)).surrender,'WITHDRAWN');
  assert.equal((await vote(second,true)).votes,1);
  assert.equal((await ok(opponent,'get_game',{gameId})).phase,'RUNNING');
  assert.equal((await vote(first,true)).surrender,'APPROVED');
  assert.equal((await ok(viewer,'get_game',{gameId})).phase,'FAILED');
  assert.equal((await ok(opponent,'get_game',{gameId})).winner,'RED');
  for (const who of [viewer,second,first,opponent]) await ok(who,'leave_room',{gameId});
});

test('named campaign waits for confirmation, then launches', {skip:!process.env.W22_TEST_SERVER}, async t => {
  const host=await client(t,process.env.W22_TEST_SERVER,await localFolder(t));
  const maps=await ok(host,'room_maps',{});
  assert.equal(maps.ffa.bases.length,4);
  const {gameId}=await ok(host,'create_game',{mission:'recon',playerName:'Pilot',roomName:'Lab'});
  assert.equal((await ok(host,'list_slots',{gameId})).lobby.title,'Lab');
  assert.equal((await ok(host,'get_game',{gameId})).phase,'WAITING');
  await ok(host,'setup_room',{gameId,ready:true});
  await ok(host,'start_match',{gameId});
  assert.equal((await ok(host,'get_game',{gameId})).phase,'RUNNING');
  await ok(host,'leave_room',{gameId});
});

test('invitation HTML joins the intended seat without a browser', {
  skip:!process.env.W22_TEST_SERVER || !process.env.W22_TEST_PORTAL
}, async t => {
  const server=process.env.W22_TEST_SERVER;
  const portal=new URL(process.env.W22_TEST_PORTAL);
  assert.equal(portal.hostname,'127.0.0.1');
  const host=await client(t,server,await localFolder(t));
  const {gameId,team}=await ok(host,'create_match',{mode:'ffa',roomName:'Invitation',publicRoom:false});
  for (const [role,path] of [['OBSERVER','watch'],['CONTROL','play'],['ROOM','room']]) {
    const result=await call(host,'room_invitation',{gameId,role});
    const {invitation}=result.structuredContent;
    assert.equal(invitation.role,role);
    const before=await ok(host,'list_slots',{gameId});
    const page=await fetch(new URL('/mcp/'+path+'/'+invitation.code,portal));
    assert.equal(page.status,200);
    assert.match(page.headers.get('cache-control'),/no-store/);
    const html=await page.text();
    const args=JSON.parse(html.match(/join_room (\{[^}]+\})/)[1]);
    assert.equal(args.roomCode,invitation.code);
    assert.deepEqual((await ok(host,'list_slots',{gameId})).players,before.players);
    const agent=await client(t,server,await localFolder(t));
    const joined=await ok(agent,'join_room',args);
    assert.equal(joined.gameId,gameId);
    assert.equal(joined.role,role==='OBSERVER'?'OBSERVER':'PLAYER');
    if(role==='CONTROL')assert.equal(joined.team,team);
    if(role==='ROOM')assert.notEqual(joined.team,team);
    assert.equal((await ok(agent,'get_game',{gameId})).phase,'WAITING');
    await ok(agent,'list_slots',{gameId});
  }
});

test('range orders keep their route, and direct fire waits for the real shot', {skip:!process.env.W22_TEST_SERVER}, async t => {
  const mcp=await client(t,process.env.W22_TEST_SERVER,await localFolder(t));
  const {gameId}=await ok(mcp,'create_game',{mission:'training-range'});
  const combat={gameId,unitId:'combat'};
  const scout={gameId,unitId:'scout'};
  async function send(unitId,order) {
    const ws=unitId==='combat'||unitId==='scout';
    const result=unitId==='workshop' ? await ok(mcp,'workshop_action',{gameId,action:order})
        : await ok(mcp,'send_order',{gameId,unitId,order,transport:ws?'ws':'http'});
    return result.orderId;
  }
  async function wait(id,expected) {
    for(let i=0;i<180;i++) {
      const result=await call(mcp,'get_order_outcome',{gameId,orderId:id});
      if(!result.isError) {
        assert.equal(result.structuredContent.outcome,expected,'order '+id);
        return;
      }
      assert.equal(result.structuredContent.status,404);
      await new Promise(resolve=>setTimeout(resolve,125));
    }
    assert.fail('Timed out waiting for order '+id);
  }
  const action=async(unit,type,params={},expected='DONE')=>wait(await send(unit,{type,...params}),expected);
  const move=async(unit,x,y)=>action(unit,'GO',{target:{x,y}},'ARRIVED');
  const collect=(type,params)=>action('collector',type,params);
  await move('scout',26,36);
  await move('scout',40,36);
  await ok(mcp,'report_locator',scout);
  await action('workshop','DEPLOY_COLLECTOR');
  // Both entry points must reach the same order validator, including a real
  // negative result from the workshop when the tractor has no carts yet.
  for (const transport of ['http','ws']) {
    const {orderId}=await ok(mcp,'send_order',{gameId,unitId:'collector',transport,order:{type:'DETACH_TRAIN'}});
    await wait(orderId,'EMPTY_TOW');
  }
  for(const [x,y] of [[28,34],[49,34],[49.6,24]])await move('collector',x,y);
  await collect('FACE_PILE',{pileId:1});
  await collect('TAKE',{pileId:1});
  await collect('TURN',{headingRadians:-Math.PI/2});
  await collect('PUT_GROUND');
  await collect('FACE_PILE',{pileId:1});
  await collect('TAKE',{pileId:1});
  await collect('HITCH');
  for(let i=0;i<6;i++) {
    await collect('TAKE',{pileId:1});
    await collect('PUT_CARGO');
  }
  for(const [x,y] of [[49,34],[28,34],[20,27],[20,15]])await move('collector',x,y);
  await collect('UNLOAD');
  for (let i=0;;i++) {
    const {workshop}= (await ok(mcp,'scan_locator',scout)).telemetry;
    assert.equal(workshop.reception.carriers,2);
    assert.equal(workshop.reception.carrierRadiusMeters,40);
    if (!workshop.reception.parked.length && !workshop.reception.flights.length) break;
    assert.ok(i<120,'delivery timeout');
    await new Promise(resolve=>setTimeout(resolve,125));
  }
  await move('collector',20,7);
  await action('workshop','ASSEMBLE',{},'ASSEMBLED');
  await move('scout',60,31);
  await move('scout',74,30);
  await ok(mcp,'report_locator',{...scout,transport:'ws'});
  for(const [x,y] of [[21,16],[24.5,25],[28,34],[38,34],[49,34],[56,39.5],[63,45],[62,32],[75,32]])
    await move('combat',x,y);
  const before=await ok(mcp,'speedlink_snapshot',combat);
  assert.equal(before.weapon.lastShotTick,null);
  const direct=await ok(mcp,'speedlink_fire',combat);
  assert.ok(direct.lastShotTick>before.tick && direct.released);
  const fired=await ok(mcp,'speedlink_snapshot',combat);
  assert.equal(fired.weapon.lastShotTick,direct.lastShotTick);
  const route=await send('combat',{type:'GO',target:{x:84,y:33}});
  await action('combat','FIRE',{},'HIT');
  const remaining=await ok(mcp,'get_queue',combat);
  assert.ok(remaining.running.some(o=>o.id===route));
  await wait(route,'ARRIVED');
  const end=await ok(mcp,'speedlink_fire',combat);
  assert.ok(end.lastShotTick>direct.lastShotTick && end.released);
  assert.equal((await ok(mcp,'get_game',{gameId})).phase,'SUCCEEDED');
});
