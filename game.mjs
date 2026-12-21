import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export class GameError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function serverOrigin(input) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Expected the HTTP(S) origin of the game server, such as http://127.0.0.1:18080');
  }
  return url.origin;
}

export class GameClient {
  constructor(origin, directory, credentials) {
    this.origin = serverOrigin(origin);
    this.folder = join(directory, createHash('sha256').update(this.origin).digest('hex'));
    this.credentials = credentials;
    this.sessions = new Map();
    this.presence = new Map();
    this.joinRequests = new Map();
    this.roomCodes = new Map();
  }

  async token(id) {
    if (this.sessions.has(id)) return this.sessions.get(id);
    for (const file of [this.credentials, join(this.folder, id + '.json')].filter(Boolean)) {
      let data;
      try { data = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        throw new GameError('CREDENTIALS_FILE', 'Проверьте доступ и формат JSON файла с полномочиями.');
      }
      if (data?.server === this.origin && data.gameId === id && typeof data.token === 'string' && data.token.length) return data.token;
    }
    throw new GameError('CREDENTIALS_MISSING', 'Передайте путь к файлу игрока через --credentials. Проверьте server и gameId.');
  }

  async request(path, method = 'GET', body, token, signal, gameId, retries=2) {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (gameId) headers['X-Game-Id'] = gameId;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const timeout = AbortSignal.timeout(8000);
    try {
      const result = await fetch(this.origin + '/api/v2/' + path, {
        method, headers, body: JSON.stringify(body), redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
      if (result.status === 204) return {};
      if (!result.ok) {
        const detail = await result.json().catch(() => null);
        const code = /^[A-Z_]{1,48}$/.test(detail?.error || '') ? detail.error : 'HTTP_' + result.status;
        if (result.status===429 && code==='ORDER_RATE_LIMIT' && retries>0 && Number.isFinite(detail.retryAfterMs)) {
          await new Promise(resolve=>setTimeout(resolve,Math.min(1100,Math.max(1,detail.retryAfterMs))+5));
          return this.request(path,method,body,token,signal,gameId,retries-1);
        }
        throw new GameError(code, 'Игровой сервер вернул HTTP ' + result.status + '.', result.status);
      }
      return await result.json();
    } catch (error) {
      if (error instanceof GameError) throw error;
      throw new GameError('GAME_UNAVAILABLE', method === 'GET' ? 'Проверьте адрес и доступность игры.' :
        'Ответ игры не получен. Перед повтором проверьте состояние: запрос мог выполниться.');
    }
  }

  // A stored credential alone never holds a seat. Connect opens presence only
  // for this process and this exact credential, including while planning.
  stopPresence(id) {
    clearInterval(this.presence.get(id));
    this.presence.delete(id);
  }

  keepConnected(id, token) {
    this.stopPresence(id);
    let busy = false;
    const stop = () => { if (this.presence.get(id) === timer) this.stopPresence(id); };
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const session = await this.request('session','GET',undefined,token,undefined,id);
        if (!['WAITING','RUNNING'].includes(session.phase)) stop();
      } catch (error) {
        if ([401,403,404,410].includes(error.status)) stop();
      } finally { busy = false; }
    }, 3500);
    timer.unref();
    this.presence.set(id, timer);
  }

  async connect(id, signal) {
    const token = await this.token(id);
    const session = await this.request('session','GET',undefined,token,signal,id);
    if (session.team && ['WAITING','RUNNING'].includes(session.phase)) {
      const room = await this.request('rooms/slots','GET',undefined,token,signal,id);
      if (room.crew?.commanders.some(member => member.self)) this.keepConnected(id, token);
    }
    return session;
  }

  async decide(gameId, agree, signal, legacy = false) {
    const reply = legacy
      ? await this.player(gameId,'/center/link','DELETE',undefined,signal)
      : await this.player(gameId,'/rooms/surrender','POST',{agree},signal);
    if (reply.surrender === 'PENDING') return legacy ? {disconnected:false,...reply} : reply;
    if (agree) this.stopPresence(gameId);
    return legacy ? {disconnected:true} : {surrender:agree ? 'APPROVED' : 'WITHDRAWN'};
  }

  async create(mission, signal, names={}) {
    return this.save(await this.request('games', 'POST', {mode:'campaign', campaign:{mission},...names}, undefined, signal));
  }

  async createMatch(mode, publicRoom, signal, names={}) {
    return this.save(await this.request('games','POST',{mode,publicRoom,...names},undefined,signal));
  }

  async joinMatch(gameId, signal, playerName) {
    try { await this.token(gameId); throw new GameError('ALREADY_JOINED','Для этой игры уже сохранён токен участника. Вызовите connect_game.'); }
    catch (error) { if (error.code !== 'CREDENTIALS_MISSING') throw error; }
    if (!this.joinRequests.has(gameId)) this.joinRequests.set(gameId,randomUUID());
    return this.save(await this.request(`games/${gameId}/join`,'POST',{requestId:this.joinRequests.get(gameId),playerName},undefined,signal));
  }

  async joinCode(roomCode, signal, playerName) {
    const knownGame = this.roomCodes.get(roomCode);
    if (knownGame) throw new GameError("ALREADY_JOINED", "Комната уже подключена. Используйте её gameId.", 409);
    if (!this.joinRequests.has(roomCode)) this.joinRequests.set(roomCode, randomUUID());
    return this.save(await this.request("rooms/join", "POST", {roomCode, playerName, requestId:this.joinRequests.get(roomCode)}, undefined, signal));
  }

  async releaseSlot(gameId, signal) {
    const observer = await this.player(gameId, "/rooms/handoff", "POST", undefined, signal);
    for (const [code,id] of this.roomCodes) if (id === gameId) this.roomCodes.delete(code);
    return this.save(observer);
  }

  async changeTeam(gameId, team, signal) {
    return this.save(await this.player(gameId, "/rooms/team", "POST", {team}, signal));
  }

  async leaveRoom(gameId, signal) {
    const room = await this.player(gameId,'/rooms/slots','GET',undefined,signal);
    if (room.players.some(person => person.self)) {
      await this.player(gameId,'/rooms/membership','DELETE',undefined,signal);
    }
    this.stopPresence(gameId);
    this.sessions.delete(gameId);
    this.joinRequests.delete(gameId);
    for (const [code,id] of this.roomCodes) {
      if (id !== gameId) continue;
      this.roomCodes.delete(code);
      this.joinRequests.delete(code);
    }
    await rm(join(this.folder, gameId + '.json'), {force:true}).catch(() => {});
    return {left:true};
  }

  async save({gameId,token,team,controlCode,roomCode,observationCode,mission,role}) {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(gameId) || typeof token !== 'string' || !token) {
      throw new GameError('GAME_RESPONSE', 'Ответ создания игры не содержит действительной пары gameId и token.');
    }
    const room = {...(controlCode ? {controlCode} : {}), ...(team ? {team} : {}), ...(roomCode ? {roomCode} : {}), ...(mission ? {mission} : {}), ...(observationCode ? {observationCode} : {}), ...(role ? {role} : {})};
    this.sessions.set(gameId, token);
    if (team && role === 'PLAYER') this.keepConnected(gameId, token);
    else this.stopPresence(gameId);
    if (roomCode) this.roomCodes.set(roomCode, gameId);
    const temporary = join(this.folder, randomUUID() + '.tmp');
    try {
      await mkdir(this.folder, { recursive:true, mode:0o700 });
      await writeFile(temporary, JSON.stringify({server:this.origin, gameId, token}), {mode:0o600, flag:'wx'});
      await rename(temporary, join(this.folder, gameId + '.json'));
      return {gameId, persisted:true, ...room};
    } catch {
      await rm(temporary, {force:true}).catch(() => {});
      return {gameId, persisted:false, ...room, warning:'Полномочия доступны до завершения этого процесса. Проверьте права на каталог сессий.'};
    }
  }

  async player(id, path, method, body, signal) {
    return this.request(path.slice(1), method, body, await this.token(id), signal, id);
  }
}
