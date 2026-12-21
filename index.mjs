import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import QRCode from 'qrcode';
import { GameClient, GameError } from './game.mjs';
import { wave } from './speedlink.mjs';
import pkg from './package.json' with {type:'json'};

const release = /^(\d+\.\d+\.\d+)-r\.(0|[1-9]\d*)$/.exec(pkg.version);
if (!release) throw new Error('Expected npm version MAJOR.MINOR.PATCH-r.REVISION.');
const version = release[1] + '-' + release[2].padStart(2,'0');
const publicOrigin = 'https://w22ndc.sknt.ru';
const {values} = parseArgs({options:{
  server:{type:'string', default:publicOrigin},
  'session-dir':{type:'string', default:join(homedir(), '.w22ndc', 'sessions')},
  credentials:{type:'string'}, version:{type:'boolean'}, help:{type:'boolean'}, 'list-tools':{type:'boolean'}
}});
if (values.help || values.version) {
  console.log(values.help ? 'w22ndc-mcp [--server URL] [--session-dir DIR] [--credentials FILE] [--list-tools] [--version]' : version);
  process.exit(0);
}
if (values['list-tools']) {
  const {Client} = await import('@modelcontextprotocol/sdk/client/index.js');
  const {StdioClientTransport} = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const probe = new Client({name:'w22ndc-discovery',version});
  try {
    await probe.connect(new StdioClientTransport({command:process.execPath,args:process.argv.slice(1).filter(arg => arg !== '--list-tools')}));
    console.log(JSON.stringify({serverInfo:probe.getServerVersion(), ...(await probe.listTools())}, null, 2));
  } finally { await probe.close(); }
  process.exit(0);
}
const game = new GameClient(values.server, resolve(values['session-dir']), values.credentials && resolve(values.credentials));
const mcp = new McpServer({
  name:pkg.name, version, title:'W22NDC',
  websiteUrl:publicOrigin + '/mcp/',
  icons:[{src:publicOrigin + '/assets/chassis-mark.png', mimeType:'image/png', sizes:['192x192']}]
}, {
  instructions:'Управление игровой симуляцией W22NDC по API v2. Откройте список локаторов и запросите их наблюдения. Сопоставляйте принятый orderId с фактическим результатом. После создания комнаты покажите человеку invitation.code, invitation.role и invitation.url, если есть. Для отдельного сервера сообщите invitation.server. Только по просьбе пользователя передайте includeQr=true и приложите полученный PNG. Для существующей комнаты используйте room_invitation с нужной ролью. В PvP все командующие одной стороны равноправны. Перед сменой задачи проверьте crew в list_slots. Сдача стороны и личный выход требуют прямого указания игрока.'
});
const id = z.uuid().describe('UUID игры из create_game или от игрока.');
const unit = z.string().min(1).max(64).describe('Адрес локатора из list_locators или идентификатор дрона из наблюдения локатора.');
const missions = ['recon','assembly','training-range','wave-speedlink','part-condition','recovery'];
const mission = z.enum(missions);
const channel = z.enum(['http','ws']).default('http').describe('Для WebSocket выберите ws. У дрона должен работать модуль связи.');
const drone = {gameId:id, unitId:unit};
const pile = z.number().int().positive();
const partIds = z.array(z.string().trim().min(1).max(96)).min(1).max(32);
const target = z.strictObject({x:z.number(), y:z.number(), z:z.number().min(0).max(120).optional()}).describe('Метры. +X на восток, +Y вниз. Без z сохраняется текущая высота.');
const material=z.number().int().min(0).max(1_000_000);
const partId=z.string().trim().min(1).max(96);
const onePart=z.array(partId).length(1);
// Two strict REARM shapes keep target-only packets from becoming self-reloads on the wire.
const order = z.xor([
  z.strictObject({type:z.literal('GO'), target}),
  z.strictObject({type:z.literal('TURN'), headingRadians:z.number()}),
  z.strictObject({type:z.literal('FACE_PILE'), pileId:pile.optional()}),
  z.strictObject({type:z.literal('INSPECT'), pileId:pile}),
  z.strictObject({type:z.literal('TAKE'), pileId:pile.optional(), partIds:onePart.optional()})
    .refine(o => o.pileId != null || /^unit:.{1,59}$/u.test(o.partIds?.[0] ?? '')),
  ...['LOAD_ID','DROP_CARGO'].map(type => z.strictObject({type:z.literal(type),partIds:onePart})),
  ...['DISASSEMBLE','PUT_CARGO','PUT_GROUND','HITCH','DETACH','DETACH_TRAIN','UNLOAD','UNLOAD_RAW','FLARE','RELEASE','PULSE']
    .map(type => z.strictObject({type:z.literal(type)})),
  z.strictObject({type:z.literal('REARM'), partIds:onePart.optional()})
    .describe('Собственное оружие. Без ID используется склад.'),
  z.strictObject({type:z.literal('REARM'),targetUnitId:unit.trim().min(1),partIds:onePart})
    .describe('Снабженцу с манипулятором. Укажите остановившегося союзника с пустым или сломанным магазином и один запасной из груза снабженца.'),
  z.strictObject({type:z.literal('FIRE'), targetUnitId:unit.optional(),partIds:onePart.optional()}),
  z.strictObject({type:z.literal('REPAIR'), targetUnitId:unit, partIds:partIds.max(2)}),
  z.strictObject({type:z.literal('LOAD_RAW'),metal:material,electronics:material}),
  z.strictObject({type:z.literal('HANDOFF'),targetUnitId:unit,partIds:onePart}),
  z.strictObject({type:z.literal('PASS_RAW'),targetUnitId:unit,metal:material,electronics:material}),
  z.strictObject({type:z.literal('PATCH'),targetUnitId:unit,targetPartId:partId.optional(),partIds:onePart.optional(),points:z.number().int().positive().max(1_000_000).optional()}),
  z.strictObject({type:z.literal('REFIT'),targetUnitId:unit,targetPartId:partId.optional(),partIds:onePart.optional()})
    .refine(v=>v.targetPartId !== undefined || v.partIds !== undefined,'Укажите снимаемую деталь, запчасть или обе.'),
  ...['TOUCH','SWAP_CPU','BOARD_SWAP'].map(type=>z.strictObject({type:z.literal(type),targetUnitId:unit})),
  z.strictObject({type:z.literal('SERVICE'),partIds:onePart.optional()}),
  z.strictObject({type:z.literal('SALVO'),target:z.strictObject({x:z.number(),y:z.number()})})
]).refine(o=>o.metal===undefined||o.metal+o.electronics>0,'Нужен хотя бы один компонент.')
  .transform(o => o.type === 'TAKE' && o.pileId == null ? {type:o.type, targetUnitId:o.partIds[0]} : o);
function register(name, description, fields, run, readOnly = false) {
  mcp.registerTool(name, {description, inputSchema:z.strictObject(fields), annotations:{readOnlyHint:readOnly}}, async (args, {signal}) => {
    try {
      const {png, ...value} = await run(args, signal);
      const content = [{type:'text', text:JSON.stringify(value)}];
      if (png) content.push({type:'image', mimeType:'image/png', data:png.toString('base64')});
      return {structuredContent:value, content};
    } catch (error) {
      const known = error instanceof GameError;
      const value = {error:known ? error.code : 'ADAPTER_ERROR', message:known ? error.message : 'Не удалось обработать ответ игры.'};
      if (known && error.status) value.status = error.status;
      return {isError:true, structuredContent:value, content:[{type:'text', text:JSON.stringify(value)}]};
    }
  });
}
const includeQr = z.boolean().default(false).describe('Приложить PNG с QR-кодом только по явной просьбе пользователя.');
async function invite(room, role, includeQr) {
  const code = role === 'OBSERVER' ? room.observationCode : role === 'CONTROL' ? room.controlCode : room.roomCode;
  if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/.test(code ?? '')) return room;
  const path = {OBSERVER:'watch', CONTROL:'play', ROOM:'room', OPPONENT:'room'}[role];
  const url = game.origin === publicOrigin ? publicOrigin + '/mcp/' + path + '/' + code : undefined;
  const invitation = {code, role, server:game.origin, ...(url ? {url} : {})};
  if (!includeQr) return {...room, invitation};
  try {
    const png = await QRCode.toBuffer(url ?? code, {width:320, margin:4, errorCorrectionLevel:'M'});
    return {...room, invitation, png};
  } catch {
    return {...room, invitation};
  }
}
const route = (u, suffix) => '/units/' + encodeURIComponent(u) + suffix;
register('server_version','Версия, номер сборки и SHA выбранного игрового сервера.',{}, (_,s) => game.request('version','GET',undefined,undefined,s), true);
const lobbyNames={roomName:z.string().trim().min(1).max(48).optional(),playerName:z.string().trim().max(32).optional()};
register('room_maps','Схемы карт для выбора сценария. Ключи соответствуют mission.',{},(_,s)=>game.request('public/maps','GET',undefined,undefined,s),true);
register('setup_room','В комнате с lobby каждый командующий подтверждает ready. Владелец меняет roomName, любой командующий стороны выбирает position от 1 до числа баз, 0 для случайной. Меняйте одно поле за вызов.',
  {gameId:id,roomName:lobbyNames.roomName,ready:z.boolean().optional(),position:z.number().int().min(0).max(4).optional()},
  async ({gameId,...action},s)=>{await game.player(gameId,'/rooms/setup','POST',action,s);return {updated:true};});
register('public_rooms','Список опубликованных открытых комнат выбранного сервера.',{}, (_,s) => game.request('public/rooms','GET',undefined,undefined,s), true);
register('create_game','Создать учебную игру. С roomName начнётся ожидание готовности, без него миссия запустится сразу. Покажите человеку код наблюдателя.',
  {mission,...lobbyNames,includeQr}, async ({mission,includeQr,...names},s) => invite(await game.create(mission,s,names),'OBSERVER',includeQr));
register('create_match','Создать «Поиск артефакта» (pvp) или «Полное уничтожение» (ffa). С roomName нужны готовность и ручной старт. Покажите игроку код своей стороны. Для входа на свободное место используйте room_invitation с ROOM.',
  {...lobbyNames,mode:z.enum(['pvp','ffa']).default('pvp'),publicRoom:z.boolean().default(true),includeQr},
  async ({mode,publicRoom,includeQr,...names},s)=>invite(await game.createMatch(mode,publicRoom,s,names),'CONTROL',includeQr));
register('room_invitation','Показать 8-символьный код приглашения. CONTROL присоединяет к вашей стороне, OBSERVER открывает её обзор, ROOM даёт вход на свободное место в комнате. Наблюдателю доступен только OBSERVER.',
  {gameId:id,role:z.enum(['CONTROL','OBSERVER','ROOM','OPPONENT']),includeQr},async ({gameId,role,includeQr},s)=>{
    const {invitations,slots,preview}=await game.player(gameId,'/rooms/slots','GET',undefined,s);
    if ((role==='ROOM'||role==='OPPONENT') && (!preview || !slots.some(slot=>!slot.occupied))) throw new GameError('INVITATION_UNAVAILABLE','В комнате нет свободного места.');
    const field={CONTROL:'controlCode',OBSERVER:'observationCode',ROOM:'roomCode',OPPONENT:'roomCode'}[role];
    const code=invitations?.[field];
    if (!code) throw new GameError('INVITATION_UNAVAILABLE','Для этой роли приглашение недоступно.');
    return invite({gameId,[field]:code},role,includeQr);
  },true);
register('start_match','Владелец запускает именованную комнату после готовности всех командующих. Для PvP нужны две стороны. Прежний FFA запускается при 2–4 занятых местах. Сверьте list_slots, запросите старт по команде игрока и проверьте фазу через get_game.',
  {gameId:id},async ({gameId},s)=>{await game.player(gameId,'/rooms/start','POST',undefined,s);return {started:true};});
register('join_match','Занять свободное место в матче по ID. Берите ID из public_rooms или от создателя комнаты. Возвращает team и сохраняет токен локально.',
  {gameId:id,playerName:lobbyNames.playerName},({gameId,playerName},s)=>game.joinMatch(gameId,s,playerName));
register('join_room','Войти по ключу или ссылке W22NDC. CONTROL даёт равные права на стороне, OBSERVER открывает обзор. Укажите своё playerName. Проверьте role, затем get_game и list_slots.',
  {playerName:lobbyNames.playerName,roomCode:z.string().trim().regex(/^(?:[23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjklmnpqrstuvwxyz]{8}|https:\/\/w22ndc\.sknt\.ru\/(?:mcp\/(?:(?:watch|play|room)\/)?|join\/#)[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}\/?)$/)},
  ({roomCode,playerName},s) => {
    if (roomCode.startsWith('https:') && game.origin !== publicOrigin)
      throw new GameError('SERVER_MISMATCH','Ссылка ведёт на публичный сервер W22NDC. Проверьте адрес адаптера.');
    const code=roomCode.replace(/\/$/,'').slice(-8).toUpperCase();
    return game.joinCode(code,s,playerName);
  });
const view = ({gameId},s) => game.player(gameId,'/session','GET',undefined,s);
register('connect_game','Вернуться с сохранённым доступом и узнать фазу и задачи. Командующий восстанавливает связь в течение 60 секунд после обрыва.',{gameId:id},
  ({gameId},s)=>game.connect(gameId,s));
register('get_game','Получить фазу и цели сессии. Обзор и связь запрашиваются через локаторы.',{gameId:id}, view, true);
register('list_slots','Места, владелец, схема арены и crew своей стороны. Показывает командующих, связь, авторов последних приказов и согласие на сдачу.',{gameId:id},
  ({gameId},s) => game.player(gameId,'/rooms/slots','GET',undefined,s), true);
register('change_team','Перейти на свободную команду до старта PvP. Возвращает новый код наблюдения.',
  {gameId:id,team:z.enum(['BLUE','RED','GREEN','AMBER'])},({gameId,team},s)=>game.changeTeam(gameId,team,s));
register('leave_room','Выйти лично по прямому указанию игрока. При добровольном выходе последнего командующего в активном PvP сторона проигрывает. Наблюдатели остаются зрителями.',
  {gameId:id},({gameId},s)=>game.leaveRoom(gameId,s));
register('release_slot','Освободить единственное место управления в кампании и перейти в наблюдение. Вызывается по команде игрока.',{gameId:id},
  ({gameId},s)=>game.releaseSlot(gameId,s));
register('list_locators','Получить адреса локаторов на связи с главным центром, включая ретрансляторы и адрес base встроенного локатора. base принимает запросы на чтение обзора и осмотр видимых дронов.',{gameId:id},
  ({gameId},s) => game.player(gameId,'/locators','GET',undefined,s), true);
register('next_mission','Запросить переход после победы в той же комнате. Передайте fromMission из objectives[0].id. При повторе запроса комната остаётся на следующей миссии.',
  {gameId:id, fromMission:mission}, async ({gameId,fromMission},signal) => {
    const result = await game.player(gameId,'/campaign/advance','POST',{fromMission},signal);
    return result.completed ? result : {...result, mission:result.objectives[0].id};
  });
const locatorPath = unitId => '/locators/' + encodeURIComponent(unitId);
register('observe_side','Карта своей стороны: список обзоров с видимыми дронами, деталями, оптическим радиусом, маршрутами и тиком каждого локатора. WebSocket доступен с первой миссии. all получает снимок, ws ждёт следующий кадр. Прямая связь с центром или другим локатором возможна в пределах любого из двух радиусов. У кучи видна верхняя деталь top, после сканирования — contents. Радиус обзора летающего локатора растёт с высотой. В FFA compact=true передаёт состав, склад и systems в одной группе на кадр. Объединяйте piles и drones по ID. Геометрия своего цеха передана в workshop.layout. Здание, склад и вся площадка для пяти линий FFA указаны в building, storage и reserved. В bays находятся номера линий, места, ворота и выезды. Пара facingX, facingY направлена от ворот к полю. Пара expansionX, expansionY показывает направление роста цеха. Первая линия ближе всего к центру. Выберите выезд по номеру линии. Доступно наблюдателю.',
  {gameId:id,channel:z.enum(['all','ws']).default('all'),compact:z.boolean().default(false)},
  ({gameId,channel,compact},s)=>channel==='ws'?wave(game,'side',{gameId,compact},s):
      game.player(gameId,'/locators/observations'+(compact?'?compact=true':''),'GET',undefined,s),true);
register('get_field','Исходный рельеф, границы, препятствия, позиции куч при старте и свой цех сборки. Положение и содержимое куч в текущий момент проверяйте через локаторы.',{gameId:id},
  (a,s)=>game.player(a.gameId,'/field','GET',undefined,s),true);
const queueTarget={gameId:id,unitId:z.string().min(1).max(64).describe('ID своего дрона или workshop для цеха сборки.')};
register('get_queue','Приказы своего дрона или цеха. В running перечислены все выполняемые приказы, current повторяет первый. В queue находятся ожидающие. Для правок используйте ID из running и queue.',queueTarget,
  (a,s)=>game.player(a.gameId,route(a.unitId,'/queue'),'GET',undefined,s),true);
const queuedId=z.number().int().positive();
register('edit_queue','Удалить один приказ, обменять два приказа местами или очистить очередь вместе со всеми выполняемыми приказами. Два уже начатых приказа нельзя менять местами. Если приказ уже завершён, перечитайте очередь.',{...queueTarget,edit:z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('REMOVE'),orderId:queuedId}),
  z.strictObject({action:z.literal('SWAP'),orderId:queuedId,otherId:queuedId}),
  z.strictObject({action:z.literal('CLEAR')})
])},async (a,s)=>{await game.player(a.gameId,route(a.unitId,'/queue'),'POST',a.edit,s);return {updated:true};});
register('inspect_drones','Прочитать полное состояние видимых дронов через указанный локатор. installedParts содержит состояние каждой детали. У вооружённых видны weaponHeadingRadians, weaponElevationRadians и lastShotTick. Только свои дроны имеют orders с available, running, current и queue. Пропущенный ID не виден.',{
  ...drone,unitIds:z.array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)).min(1).max(64)
},({gameId,unitId,unitIds},s)=>game.player(gameId,locatorPath(unitId)+'/drones/query','POST',{unitIds},s),true);
register('scan_locator','Прочитать состояние локатора, видимые объекты, маршруты связи и доступную телеметрию союзников, мастерской и груза. В FFA model.parts перечисляет видимые установленные детали, включая повторные экземпляры. В arena.systems смотрите собственное оснащение, состояние цеха и контакты ПВО. Только локатор с прямой видимостью показывает AIM в objects. Для своих машин activeOrderIds перечисляет одновременно выполняемые приказы. Направление оружия и подтверждённый тик выстрела видны в weaponHeadingRadians, weaponElevationRadians и lastShotTick. Для своей машины lastHit даёт урон по броне, корпусу и износ узлов. Приказы соперника скрыты. Координаты в метрах. В PvP контакты artifact:pile:<pileId> и artifact:unit:<unitId> означают распознанный тайник и видимого носителя.',drone,
  ({gameId,unitId},s) => game.player(gameId,locatorPath(unitId),'GET',undefined,s), true);
register('report_locator','Просканировать видимые кучи для своей стороны и передать результат наблюдения для цели миссии. Возвращает видимые объекты в метрах.',{...drone, transport:channel},
  (a,s) => a.transport === 'ws' ? wave(game,'scan',a,s) : game.player(a.gameId,locatorPath(a.unitId)+'/report','POST',undefined,s));
register('get_order_outcome','Прочитать сохранённый итог приказа по номеру и pileId, если приказ создал или изменил кучу. HTTP_404 означает, что исход ещё не записан или вышел из истории.',{
  gameId:id, orderId:z.number().int().positive()
}, ({gameId,orderId},s) => game.player(gameId,'/orders/'+orderId,'GET',undefined,s), true);
register('send_order','Передать универсальный приказ дрону с этим действием в units[].orders. Сервер автоматически совмещает совместимые действия, включая движение и огонь. Следите за каждым orderId отдельно. В поле DETACH_TRAIN оставляет каждую тележку отдельной кучей. У цеха UNLOAD сам отцепляет состав. После DONE машина свободна. Для сборки дождитесь деталей в stock. Смотрите рейсы в workshop.reception. В FFA перед FIRE проверьте rounds и состояние орудия. Урон по цели после поправок на тип боеприпаса и цели умножается на состояние орудия. Выбор повреждённых узлов не зависит от случайности. В FFA по главному центру исправные орудия наносят за попадание 2 (S), 10 (M), 8 (точное M), 20 (бронебойный), 40 (L) и до 160 (артиллерия). Удар пресса снимает 720. В FFA для TAKE можно указать один осмотренный ID. LOAD_RAW и PASS_RAW требуют metal и electronics. REFIT на соседней собственной машине выполняет мультитул. targetPartId снимает деталь, partIds с одним ID устанавливает запчасть из груза мастера, вместе они задают замену. Заряд по ID виден в arena.systems.batteries. PATCH выполняет дрон с мультитулом. В targetPartId можно выбрать установленный узел для ремонта. При нулевом состоянии нужен донор того же вида с ненулевой прочностью. Один ID в partIds выбирает донора для PATCH, видимый узел для точного FIRE или собственный магазин для REARM. Чтобы сменить пустой или сломанный магазин союзника, отдайте REARM снабженцу с манипулятором. Укажите targetUnitId союзника и обязательно partIds с одним ID магазина из груза снабженца. Сохраняйте контакт на земле 8 с до REARMED. HANDOFF только передаёт груз. FLARE, RELEASE и TOUCH срабатывают без ожидания очереди. SWAP_CPU требует держаться рядом с целью. BOARD_SWAP при контакте закрепляет паука на крыше, замена занимает на 0,6 с дольше. Оба приказа принимают targetUnitId наземного противника. Высота z отсчитывается от нулевой отметки карты и ограничена arena.maxAltitudeMeters.',{...drone, transport:channel, order},
  (a,s) => {
    if (a.transport !== 'ws') return game.player(a.gameId,route(a.unitId,'/orders'),'POST',a.order,s);
    return wave(game,'order',a,s);
  });
register('cancel_orders','Отменить все выполняемые и ожидающие приказы указанного дрона.',{...drone, transport:channel}, async (a,s) => {
  if (a.transport === 'ws') return wave(game,'cancel',a,s);
  await game.player(a.gameId,route(a.unitId,'/orders'),'DELETE',undefined,s);
  return {cancelled:true};
});
register('ffa_economy','Цены 42 видов деталей FFA. price.m и price.e задают стоимость в металле и электронике. cut и make указаны в тиках по 1/60 с. Для unique нужен сохранённый оригинал того же вида. Фактический возврат каждой детали смотрите в arena.workshop.stock[].recovery.',{},
  (_,s)=>game.request('public/ffa/economy','GET',undefined,undefined,s),true);
const workshopChannel=z.enum(['http','ws']).default('http').describe('В FFA для ASSEMBLE и новых действий доступны оба канала. В кампании и для ASSEMBLE_COLLECTOR используйте http.');
register('workshop_action','В цехе ASSEMBLE резервирует конкретные ID. В FFA передайте семь ID для EXTEND или INSTALL_RECYCLER. RECYCLE принимает один ID, FABRICATE один ключ из ffa_economy. Запрашивайте итог по orderId. В arena.systems.shop видны параллельные линии, запасы и переработка. У каждой линии свои ворота. В lines проверяйте exit и blocking. Статус blocked означает, что готовая машина ждёт выезда. Другие линии продолжают работу.',
  {gameId:id,transport:workshopChannel,action:z.discriminatedUnion('type',[
    z.strictObject({type:z.literal('DEPLOY_COLLECTOR')}),
    z.strictObject({type:z.literal('ASSEMBLE_COLLECTOR'),partIds}),
    z.strictObject({type:z.literal('ASSEMBLE'),partIds:partIds.optional()}),
    ...['EXTEND','INSTALL_RECYCLER'].map(type=>z.strictObject({type:z.literal(type),partIds:z.array(partId).length(7)})),
    z.strictObject({type:z.literal('RECYCLE'),partIds:onePart}),
    z.strictObject({type:z.literal('FABRICATE'),partIds:onePart.describe('Один ключ вида детали, например cpu.')})
  ])}, (a,s) => {
    if (a.transport==='http') return game.player(a.gameId,'/workshop/actions','POST',a.action,s);
    if (!a.action.partIds || ['DEPLOY_COLLECTOR','ASSEMBLE_COLLECTOR'].includes(a.action.type))
      throw new GameError('INVALID_ORDER','Для этой команды выберите http. Сборка FFA требует ID деталей.');
    return wave(game,'workshop',a,s);
  });
register('cancel_workshop','Отменить одну активную или ожидающую операцию цеха FFA по её orderId. Возвращает зарезервированные детали либо материал и право восстановления редкой детали.',
  {gameId:id,orderId:queuedId,transport:workshopChannel},async(a,s)=>{
    if (a.transport==='ws') return wave(game,'cancelWorkshop',a,s);
    await game.player(a.gameId,'/workshop/actions/'+a.orderId,'DELETE',undefined,s);
    return {cancelled:true};
  });
register('speedlink_snapshot','Один полный снимок доступных групп по WebSocket без захвата управления. Координаты в группах даны в сантиметрах. Маска 128 добавляет доступную ориентацию орудия и тик выстрела, поле weapon содержит углы в радианах.',{
  ...drone, mask:z.number().int().min(1).max(255).default(199)
}, (a,s) => wave(game,'snapshot',a,s), true);
const axis = z.number().int().min(-100).max(100);
register('speedlink_move','Передавать вектор движения по WebSocket с частотой 20 Гц заданное время, отправить нулевой ввод и освободить канал.',{
  ...drone, x:axis, y:axis, climb:axis.default(0), durationMs:z.number().int().min(50).max(2000)
}, (a,s) => wave(game,'move',a,s));
register('speedlink_fire','Сделать учебный выстрел на «Полигоне» и дождаться lastShotTick при доступной телеметрии. В полном магазине 12 выстрелов. Нужны исправный модуль связи и свободный канал управления боевым дроном.',drone,
  (a,s) => wave(game,'fire',a,s));
register('vote_surrender','Только по прямой команде игрока. Проголосовать за сдачу стороны в PvP (agree=true) или отозвать голос. За 30 секунд требуется согласие всех командующих стороны.',{gameId:id,agree:z.boolean()},
  ({gameId,agree},s)=>game.decide(gameId,agree,s));
register('disconnect_center','Только по прямой команде игрока. Завершить учебную игру, закрыть ожидающую комнату PvP или дать согласие на сдачу. PENDING означает ожидание остальных голосов.',{gameId:id},
  ({gameId},s)=>game.decide(gameId,true,s,true));
await mcp.connect(new StdioServerTransport());
