import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpCodeClient } from '../client.js';
import { ConnectionTimeoutError } from '../errors.js';

const initialize = vi.hoisted(() => vi.fn());
vi.mock('@agentclientprotocol/sdk', () => ({
  PROTOCOL_VERSION: 1,
  ClientSideConnection: class {
    initialize = initialize;
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mockClient() {
  const client = new AcpCodeClient({ timeout: 100 });
  vi.spyOn(client.server, 'start').mockResolvedValue({});
  vi.spyOn(client.server, 'stop').mockResolvedValue(undefined);
  return client;
}

describe('ACP connection lifecycle', () => {
  it('clears setup and session timers when each RPC settles', async () => {
    vi.useFakeTimers();
    const client = mockClient();
    initialize.mockResolvedValueOnce({});
    await client.connect();
    expect(vi.getTimerCount()).toBe(0);
    client.connection.unstable_listSessions = vi.fn().mockRejectedValue(new Error('offline'));
    await expect(client.listSessions()).rejects.toThrow('offline');
    expect(vi.getTimerCount()).toBe(0);
    await client.close();
  });

  it('stops the adapter and drops the connection on initialization timeout', async () => {
    vi.useFakeTimers();
    const client = mockClient();
    initialize.mockReturnValueOnce(new Promise(() => {}));
    const rejected = expect(client.connect()).rejects.toThrow(ConnectionTimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(client.server.stop).toHaveBeenCalledTimes(1);
    expect(client.getConnection()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe.each(['prompt', 'promptStream'])('%s cancellation', (method) => {
  function setup() {
    const client = new AcpCodeClient();
    const connection = {
      newSession: vi.fn().mockResolvedValue({ sessionId: 's1' }),
      prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
      cancel: vi.fn().mockResolvedValue(undefined),
    };
    client.connection = connection;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const send = () => method === 'prompt'
      ? client.prompt('test', options)
      : client.promptStream('test', vi.fn(), options);
    return { connection, controller, send };
  }

  it('does not start work for an already aborted signal', async () => {
    const { controller, connection, send } = setup();
    controller.abort();
    await expect(send()).rejects.toMatchObject({ name: 'AbortError' });
    expect(connection.newSession).not.toHaveBeenCalled();
    expect(connection.prompt).not.toHaveBeenCalled();
  });

  it('checks cancellation again after creating a session', async () => {
    const { controller, connection, send } = setup();
    const pending = send();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(connection.prompt).not.toHaveBeenCalled();
  });

  it('only cancels the in-flight prompt when a signal is reused', async () => {
    const { controller, connection, send } = setup();
    await send();
    connection.prompt.mockRejectedValueOnce(new Error('failed'));
    await expect(send()).rejects.toThrow('failed');
    connection.newSession.mockResolvedValueOnce({ sessionId: 's2' });
    connection.prompt.mockImplementationOnce(async () => {
      controller.abort();
      return { stopReason: 'cancelled' };
    });
    await expect(send()).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(connection.cancel).toHaveBeenCalledTimes(1);
    expect(connection.cancel).toHaveBeenCalledWith({ sessionId: 's2' });
  });
});
