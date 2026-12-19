import { GameError } from './game.mjs';

// Standby receiver. It is not registered as an MCP tool.
export class ImageStream {
  constructor(game) {
    this.game = game;
    this.active = new Map();
  }

  async record(gameId, path, durationMs, signal) {
    const token = await this.game.token(gameId);
    if (this.active.has(gameId)) throw new GameError('VIDEO_ACTIVE', 'Сначала остановите текущую трансляцию.');
    if (signal?.aborted) throw new GameError('CANCELLED', 'Трансляция отменена.');
    const url = new URL(path, this.game.origin);
    if (url.origin !== new URL(this.game.origin).origin) throw new GameError('STREAM_ORIGIN', 'Нужен адрес выбранного сервера.');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    return new Promise((resolve,reject) => {
      let firstTick = null, lastTick = null, frames = 0, jpeg, requested, wait;
      const finish = (error, reason, closeCode) => {
        clearTimeout(wait);
        this.active.delete(gameId);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve({frames, firstTick, lastTick, reason, closeCode, jpeg});
      };
      const stop = reason => {
        if (requested) return;
        requested = reason;
        clearTimeout(wait);
        socket.close(1000);
        wait = setTimeout(() => finish(new GameError('VIDEO_TIMEOUT', 'Сервер не подтвердил закрытие трансляции.')), 5000);
      };
      const abort = () => stop('cancelled');
      this.active.set(gameId,stop);
      signal?.addEventListener('abort',abort,{once:true});
      wait = setTimeout(() => stop('startup_timeout'),8000);
      socket.addEventListener('open',() => socket.send(JSON.stringify([gameId,token])));
      socket.addEventListener('message',({data}) => {
        if (requested) return;
        if (!(data instanceof ArrayBuffer) || data.byteLength<=10) return;
        const bytes=Buffer.from(data);
        if (bytes[8]!==0xff || bytes[9]!==0xd8) return;
        lastTick=Number(bytes.readBigUInt64BE(0));
        jpeg=bytes.subarray(8);
        if (frames++ === 0) {
          firstTick = lastTick;
          clearTimeout(wait);
          wait = setTimeout(() => stop('duration'), durationMs);
        }
      });
      socket.addEventListener('close', ({code}) => {
        if (!this.active.has(gameId) || this.active.get(gameId) !== stop) return;
        if (requested === 'startup_timeout') finish(new GameError('VIDEO_TIMEOUT', 'Сервер не прислал кадры.'));
        else if (requested === 'cancelled' || requested === 'stopped' || code === 1000 && frames > 0) {
          finish(null, requested ?? 'server_closed', code);
        } else finish(new GameError('VIDEO_CLOSED_' + code, 'Видео закрыто с кодом ' + code + '. Проверьте связь и права просмотра.'));
      });
    });
  }

  stop(gameId) {
    const stop = this.active.get(gameId);
    stop?.('stopped');
    return {stopping:!!stop};
  }
}
