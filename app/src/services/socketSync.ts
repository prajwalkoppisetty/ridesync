import { getWebSocketUrl } from './apiClient';
import type { RoomEvent } from '../types/protocol';

export type SocketHandle = {
  send: (event: Record<string, unknown>) => boolean;
  close: () => void;
  getClockOffsetMs: () => number;
  estimatedServerNow: () => number;
};

export function connectToChannel(
  code: string,
  token: string,
  onEvent: (event: RoomEvent) => void,
  onStatus: (status: 'connecting' | 'connected' | 'reconnecting' | 'closed') => void,
): SocketHandle {
  let socket: WebSocket | null = null;
  let stopped = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let burstTimer: ReturnType<typeof setInterval> | undefined;
  let attempt = 0;
  let clockOffsetMs = 0;
  let bestRttMs = Number.POSITIVE_INFINITY;
  let burstRemaining = 0;
  const pendingPings = new Map<number, number>();

  const sendPing = () => {
    if (socket?.readyState !== WebSocket.OPEN) return;
    const t0 = Date.now();
    pendingPings.set(t0, t0);
    socket.send(JSON.stringify({ type: 'PING', client_ts_ms: t0 }));
  };

  const startPingBurst = () => {
    if (socket?.readyState !== WebSocket.OPEN) return;
    pendingPings.clear();
    bestRttMs = Number.POSITIVE_INFINITY;
    burstRemaining = 4;
    sendPing();
    if (burstTimer) clearInterval(burstTimer);
    burstTimer = setInterval(() => {
      if (burstRemaining <= 0 || socket?.readyState !== WebSocket.OPEN) {
        if (burstTimer) clearInterval(burstTimer);
        burstTimer = undefined;
        return;
      }
      sendPing();
      burstRemaining -= 1;
      if (burstRemaining === 0) {
        if (burstTimer) clearInterval(burstTimer);
        burstTimer = undefined;
      }
    }, 100);
  };

  const connect = () => {
    if (stopped) return;
    onStatus(attempt === 0 ? 'connecting' : 'reconnecting');
    socket = new WebSocket(
      getWebSocketUrl(`/ws/channels/${encodeURIComponent(code)}?token=${encodeURIComponent(token)}`),
    );
    socket.onopen = () => {
      attempt = 0;
      onStatus('connected');
      startPingBurst();
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(startPingBurst, 30_000);
    };
    socket.onmessage = message => {
      try {
        const event = JSON.parse(String(message.data)) as RoomEvent;
        if (event.type === 'PONG') {
          const clientTs = Number(event.client_ts_ms);
          const serverTs = Number(event.server_ts_ms);
          const t0 = pendingPings.get(clientTs);
          const t1 = Date.now();
          if (t0 !== undefined && Number.isFinite(serverTs)) {
            pendingPings.delete(clientTs);
            const rtt = Math.max(0, t1 - t0);
            if (rtt < bestRttMs) {
              bestRttMs = rtt;
              clockOffsetMs = serverTs - (t0 + t1) / 2;
            }
          }
        }
        onEvent(event);
      } catch {
        onEvent({ type: 'ERROR', detail: 'Received an unreadable room update.' });
      }
    };
    socket.onerror = () => undefined;
    socket.onclose = () => {
      if (pingTimer) clearInterval(pingTimer);
      if (burstTimer) clearInterval(burstTimer);
      pendingPings.clear();
      if (stopped) {
        onStatus('closed');
        return;
      }
      attempt += 1;
      const delay = Math.min(15_000, 1_000 * 2 ** Math.min(attempt - 1, 4));
      retryTimer = setTimeout(connect, delay);
      onStatus('reconnecting');
    };
  };

  connect();
  return {
    send(event) {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(event));
      return true;
    },
    getClockOffsetMs: () => clockOffsetMs,
    estimatedServerNow: () => Date.now() + clockOffsetMs,
    close() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (burstTimer) clearInterval(burstTimer);
      pendingPings.clear();
      socket?.close(1000, 'Client closed');
    },
  };
}
