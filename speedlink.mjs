import { randomUUID } from 'node:crypto';
import { GameError } from './game.mjs';

const reasons = ['UNKNOWN','UNAUTHORIZED','NO_LINK','NO_SPEEDLINK','UNIT_BUSY','CONTROL_REQUIRED','INVALID_INPUT','UNKNOWN_CODE','UNKNOWN_STREAM','LIMIT_REACHED','MISSION_ENDED'];
const kinds = ['UNKNOWN','WALL','PILE','DRONE','TARGET','CENTER','WORKSHOP','TRAILER','AIM'];
const orderCodes = {GO:1, TURN:2, FACE_PILE:3, INSPECT:7, TAKE:8, PUT_CARGO:9, PUT_GROUND:10, HITCH:11, DETACH:12, UNLOAD:13, FIRE:15, REPAIR:16, REARM:17, DROP_CARGO:18, DISASSEMBLE:19,
  LOAD_ID:20, LOAD_RAW:21, HANDOFF:22, PASS_RAW:23, PATCH:24, SWAP_CPU:25, FLARE:26, SERVICE:27, TOUCH:28, RELEASE:29, SALVO:30, PULSE:31, UNLOAD_RAW:32,
  EXTEND:33, INSTALL_RECYCLER:34, RECYCLE:35, FABRICATE:36, ASSEMBLE:37, REFIT:39, BOARD_SWAP:40, DETACH_TRAIN:41};

export function orderPacket(unitId, order) {
  let args = [];
  if (order.type === 'GO' || order.type === 'SALVO') {
    args = [order.target.x, order.target.y];
    if (order.target.z !== undefined) args.push(order.target.z);
    args = args.map(meters => Math.round(meters * 100));
  } else if (order.type === 'TURN') args = [Math.round(order.headingRadians * 1000)];
  else if (order.type === 'REFIT') args = [order.targetUnitId, order.targetPartId ?? null, order.partIds?.[0] ?? null];
  else if (order.type === 'PATCH') {
    args = [order.targetUnitId];
    if (order.points !== undefined || order.partIds || order.targetPartId) args.push(order.points ?? null);
    if (order.partIds || order.targetPartId) args.push(order.partIds?.[0] ?? null);
    if (order.targetPartId) args.push(order.targetPartId);
  }
  else if (order.pileId !== undefined) args = [order.pileId, ...(order.partIds || [])];
  else {
    if (order.targetUnitId !== undefined) args.push(order.targetUnitId);
    if (order.partIds) args.push(...order.partIds);
    if (order.metal !== undefined) args.push(order.metal,order.electronics);
  }
  return [32, 2, unitId, orderCodes[order.type], args];
}

function scanResult(tick, rows) {
  const meters = cm => cm === null ? null : cm / 100;
  return {tick, objects: rows.map(([id, kind, x, y, z, width, depth, height, radius]) => ({
    id, kind:kinds[kind] ?? 'UNKNOWN', position:{x:x/100, y:y/100}, altitudeMeters:z/100,
    widthMeters:meters(width), depthMeters:meters(depth), heightMeters:meters(height), radiusMeters:meters(radius)
  }))};
}


export function weaponReading(groups) {
  const row=groups.find(([group]) => group===128)?.[1]?.[0];
  if (!row) return undefined;
  const [,yaw,pitch,shot]=row;
  return {weaponHeadingRadians:yaw/1e6,weaponElevationRadians:pitch/1e6,lastShotTick:shot<0?null:shot};
}

// Each operation owns its socket, client ID and request IDs. Closing it releases its control lease.
export async function wave(game, operation, input, signal) {
  const {gameId, unitId} = input;
  const token = await game.token(gameId);
  const url = new URL('/api/v2/speedlink', game.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, 'w22ndc.v3.text');
    let stream, interval, stop, sequence = 0, appliedSeq = 0, done = false;
    const timeout = setTimeout(() => fail('WS_TIMEOUT'), 8000 + (input.durationMs ?? 0));
    const abort = () => fail('CANCELLED');
    function finish(callback, result) {
      if (done) return;
      done = true;
      clearInterval(interval);
      clearTimeout(stop);
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      socket.close();
      callback(result);
    }
    function fail(code) {
      finish(reject, new GameError(code, 'WebSocket: ' + code + '. Проверьте свежую телеметрию перед повтором.'));
    }
    const send = packet => socket.send(JSON.stringify(packet));
    let rateRetries=0;
    function request() {
      if (operation==='side') send(input.compact?[69,2,1]:[69,2]);
      if (operation === 'scan') send([67, 2, unitId]);
      if (operation === 'order') send(orderPacket(unitId, input.order));
      if (operation === 'workshop') send(orderPacket('workshop', input.action));
      if (operation === 'cancelWorkshop') send([32, 2, 'workshop', 38, [input.orderId]]);
      if (operation === 'cancel') send([33, 2, unitId]);
      if (operation === 'snapshot') send([3, 2, unitId, 0, input.mask, 1]);
      if (operation === 'move') send([3, 2, unitId, 1, 1, 20]);
      if (operation === 'fire') send([3, 2, unitId, 1, 129, 20]);
    }
    // RESULT acknowledges a request. Keep the lease until this gun reports a new discharge.
    let hasWeapon=false, first, fired, acknowledged=false, releasing=false;
    function releaseAfterShot() {
      if (releasing || !acknowledged || hasWeapon && !fired) return;
      releasing=true;
      send([6,4,stream]);
    }
    function observeGun(groups) {
      if (operation!=='fire' || !hasWeapon || releasing) return;
      const reading=weaponReading(groups);
      if (!reading) return;
      if (!first) {
        first=reading;
        send([17,3,stream,1,[]]);
      } else if (reading.lastShotTick!=null && reading.lastShotTick>(first.lastShotTick??-1)) {
        fired=reading;
        releaseAfterShot();
      }
    }
    function startMove() {
      const move = () => send([16, stream, ++sequence, input.x, input.y, input.climb]);
      move();
      interval = setInterval(move, 50);
      stop = setTimeout(() => {
        clearInterval(interval);
        send([16, stream, ++sequence, 0, 0, 0]);
        send([6, 3, stream]);
      }, input.durationMs);
    }
    socket.addEventListener('error', () => fail('WS_CONNECTION'));
    socket.addEventListener('close', () => fail('WS_CLOSED'));
    socket.addEventListener('open', () => {
      if (!done) send([1, 1, token, randomUUID(), gameId]);
    });
    socket.addEventListener('message', event => {
      if (done) return;
      try {
        const [code, id, ...args] = JSON.parse(event.data);
        if (code===70 && operation==='side') return finish(resolve,{observations:id});
        if (code===127 && args[0]===11 && id===2 && rateRetries++<2) {
          stop=setTimeout(()=>{if(!done)request();},Math.min(150,Math.max(1,args[1]))+5);
          return;
        }
        if (code===127 && args[0]===11) return fail('ORDER_RATE_LIMIT');
        if (code === 127) return fail(reasons[args[0]] || 'WS_ERROR');
        if (code === 2 && id === 1) return request();
        if (code === 68 && id === 2 && operation === 'scan') return finish(resolve, scanResult(...args));
        if (code === 34 && id === 2) return finish(resolve, operation === 'cancel' || operation === 'cancelWorkshop' ? {cancelled:true} : {orderId:args[0]});
        if (code === 34 && id === 3 && operation === 'fire') {
          acknowledged=true;
          releaseAfterShot();
        }
        if (code === 4 && id === 2) {
          stream = args[0];
          if (operation === 'move') startMove();
          if (operation === 'fire') {
            hasWeapon=!!(args[2]&128);
            if (!hasWeapon) send([17, 3, stream, 1, []]);
          }
        }
        if (stream !== undefined && id === stream && code === 64) {
          const [revision,tick,seq,groups] = args;
          if (operation === 'snapshot') return finish(resolve, {revision,tick,appliedSeq:seq,groups,weapon:weaponReading(groups)});
          observeGun(groups);
          appliedSeq = seq;
        }
        if (code === 65 && id === stream) {
          appliedSeq = args[3];
          observeGun(args[4]);
        }
        if (code === 96 && args[0] === 1 && args[1] === stream) return fail('NO_LINK');
        if (code === 96 && args[0] === 4 && args[2]?.[0] !== 1 && !fired) return fail('MISSION_ENDED');
        if (code === 7 && id === 3) finish(resolve, {sentSeq:sequence, appliedSeq, released:true});
        if (code === 7 && id === 4 && operation === 'fire') finish(resolve, {accepted:true, released:true, ...fired});
      } catch { fail('WS_FRAME'); }
    });
    signal?.addEventListener('abort', abort, {once:true});
    if (signal?.aborted) abort();
  });
}
