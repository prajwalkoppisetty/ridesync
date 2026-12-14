import { connectToChannel } from '../src/services/socketSync';

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) { FakeSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; this.onclose?.(); }
  pong(clientTs: number, serverTs: number) { this.onmessage?.({ data: JSON.stringify({ type: 'PONG', client_ts_ms: clientTs, server_ts_ms: serverTs }) }); }
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(10_000);
  FakeSocket.instances = [];
  (globalThis as unknown as Record<string, unknown>).WebSocket = FakeSocket;
});
afterEach(() => jest.useRealTimers());

test('sends five pings and selects the offset from the minimum RTT pong', () => {
  const handle = connectToChannel('ABC123', 'token', jest.fn(), jest.fn());
  const socket = FakeSocket.instances[0];
  socket.onopen?.();
  jest.advanceTimersByTime(400);
  const pings = socket.sent.map(frame => JSON.parse(frame)).filter(frame => frame.type === 'PING');
  expect(pings).toHaveLength(5);

  jest.setSystemTime(10_100);
  socket.pong(pings[0].client_ts_ms, 11_050); // RTT 100, offset 1,000
  jest.setSystemTime(10_108);
  socket.pong(pings[1].client_ts_ms, 10_351); // RTT 8, offset 247
  jest.setSystemTime(10_400);
  socket.pong(pings[2].client_ts_ms, 11_300); // slower; must not replace best
  expect(handle.getClockOffsetMs()).toBe(247);
  expect(handle.estimatedServerNow()).toBe(10_647);
  handle.close();
});
