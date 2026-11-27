import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BleTransport } from '../ble-transport.js';
import { TokenAggregator } from '../token-aggregator.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Minimal characteristic mock with an attached TokenAggregator, notification
 * support and write capability. Extends EventTarget so the transport can call
 * addEventListener() on it.
 */
function createMockCharacteristic() {
    const characteristic = new EventTarget();
    characteristic.tokenAggregator = new TokenAggregator();
    characteristic.startNotifications = async () => {};
    characteristic.writeValueWithoutResponse = async () => {};
    return characteristic;
}

/**
 * Minimal BluetoothDevice mock: an EventTarget with a `gatt` object.
 * `gatt.connect()` resolves to a fresh GATT server exposing
 * `getPrimaryService()` and `disconnect()`. Calling `server.disconnect()`
 * flips `connected` to false and fires `gattserverdisconnected` on the
 * device, mimicking the browser.
 */
function createMockDevice() {
    const device = new EventTarget();
    device.gatt = {
        connected: false,
        connect: async () => {
            const characteristics = new Map();
            const server = {
                connected: true,
                getPrimaryService: async () => ({
                    getCharacteristic: async (uuid) => {
                        if (!characteristics.has(uuid)) {
                            characteristics.set(uuid, createMockCharacteristic());
                        }
                        return characteristics.get(uuid);
                    }
                }),
                disconnect: () => {
                    if (!server.connected) return;
                    server.connected = false;
                    device.gatt.connected = false;
                    device.dispatchEvent(new Event('gattserverdisconnected'));
                }
            };
            device.gatt.connected = true;
            device.gatt._server = server;
            return server;
        },
        disconnect: () => {
            device.gatt._server?.disconnect();
        }
    };
    return device;
}

/**
 * Builds a transport that has gone through a successful start() against the
 * mock device. This is the state sendCommand() expects.
 */
async function createStartedTransport() {
    const device = createMockDevice();
    const transport = new BleTransport(device);
    await transport.start();
    return { device, transport };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BleTransport', () => {
    let transport;

    beforeEach(async () => {
        ({ transport } = await createStartedTransport());
    });

    afterEach(() => {
        vi.useRealTimers();
        transport?.disconnect();
    });

    // --- sendCommand: happy path ------------------------------------------

    it('sendCommand_resolves_with_response_token', async () => {
        const promise = transport.sendCommand('PING');
        transport.responseCharacteristic.tokenAggregator.append('OK\n');
        await expect(promise).resolves.toBe('OK');
    });

    it('sendCommand_resolves_with_first_of_multiple_tokens', async () => {
        const promise = transport.sendCommand('STATUS');
        transport.responseCharacteristic.tokenAggregator.append('OK\nEXTRA\n');
        await expect(promise).resolves.toBe('OK');
    });

    it('sendCommand_writes_command_to_command_characteristic', async () => {
        const writeSpy = vi.spyOn(transport.commandCharacteristic, 'writeValueWithoutResponse');

        const promise = transport.sendCommand('PING');
        transport.responseCharacteristic.tokenAggregator.append('OK\n');
        await promise;

        expect(writeSpy).toHaveBeenCalledOnce();
        const bytes = writeSpy.mock.calls[0][0];
        expect(new TextDecoder().decode(bytes)).toBe('PING');
    });

    // --- sendCommand: timeout ---------------------------------------------

    it('sendCommand_returns_null_on_timeout', async () => {
        vi.useFakeTimers();

        const promise = transport.sendCommand('PING', 1000);
        await vi.advanceTimersByTimeAsync(1000);

        await expect(promise).resolves.toBeNull();
    });

    it('sendCommand_response_before_timeout_wins_over_timer', async () => {
        vi.useFakeTimers();

        const promise = transport.sendCommand('PING', 1000);
        transport.responseCharacteristic.tokenAggregator.append('OK\n');
        await vi.advanceTimersByTimeAsync(1000);

        await expect(promise).resolves.toBe('OK');
    });

    // --- sendCommand: concurrent calls ------------------------------------

    it('sendCommand_throws_when_another_command_is_in_flight', async () => {
        const first = transport.sendCommand('PING', 5000);

        await expect(transport.sendCommand('STATUS')).rejects.toThrow(
            'A command is already pending'
        );

        transport.responseCharacteristic.tokenAggregator.append('OK\n');
        await first;
    });

    it('sendCommand_can_be_called_again_after_previous_finished', async () => {
        const first = transport.sendCommand('PING');
        transport.responseCharacteristic.tokenAggregator.append('OK\n');
        await first;

        const second = transport.sendCommand('STATUS');
        transport.responseCharacteristic.tokenAggregator.append('READY\n');

        await expect(second).resolves.toBe('READY');
    });

    // --- sendCommand: errors ----------------------------------------------

    it('sendCommand_rejects_when_write_fails', async () => {
        transport.commandCharacteristic.writeValueWithoutResponse = async () => {
            throw new Error('write failed');
        };

        await expect(transport.sendCommand('PING')).rejects.toThrow('write failed');
    });

    it('sendCommand_can_be_called_again_after_write_error', async () => {
        transport.commandCharacteristic.writeValueWithoutResponse = async () => {
            throw new Error('write failed');
        };
        await expect(transport.sendCommand('PING')).rejects.toThrow('write failed');

        // Restore a working write and verify the pending flag was reset.
        transport.commandCharacteristic.writeValueWithoutResponse = async () => {};
        const promise = transport.sendCommand('PING');
        transport.responseCharacteristic.tokenAggregator.append('OK\n');

        await expect(promise).resolves.toBe('OK');
    });

    it('sendCommand_rejects_on_synchronous_write_throw', async () => {
        transport.commandCharacteristic.writeValueWithoutResponse = () => {
            throw new Error('sync write failure');
        };

        await expect(transport.sendCommand('PING')).rejects.toThrow('sync write failure');
    });

    it('sendCommand_clears_pending_after_synchronous_write_throw', async () => {
        transport.commandCharacteristic.writeValueWithoutResponse = () => {
            throw new Error('sync write failure');
        };
        await expect(transport.sendCommand('PING')).rejects.toThrow('sync write failure');

        transport.commandCharacteristic.writeValueWithoutResponse = async () => {};
        const promise = transport.sendCommand('PING');
        transport.responseCharacteristic.tokenAggregator.append('OK\n');

        await expect(promise).resolves.toBe('OK');
    });

    // --- sendCommand: disconnect while waiting ----------------------------

    it('disconnect_rejects_in_flight_command', async () => {
        const promise = transport.sendCommand('PING', 5000);

        transport.disconnect();

        await expect(promise).rejects.toThrow('Disconnected');
    });

    it('disconnect_does_not_affect_completed_command', async () => {
        const promise = transport.sendCommand('PING');
        transport.responseCharacteristic.tokenAggregator.append('OK\n');
        await expect(promise).resolves.toBe('OK');

        expect(() => transport.disconnect()).not.toThrow();
    });

    it('disconnect_clears_in_flight_command_timer', async () => {
        vi.useFakeTimers();
        const promise = transport.sendCommand('PING', 5000);
        expect(vi.getTimerCount()).toBeGreaterThan(0);

        transport.disconnect();

        expect(vi.getTimerCount()).toBe(0);
        await expect(promise).rejects.toThrow('Disconnected');
    });

    it('disconnect_removes_tokenreceived_listener_via_signal', async () => {
        const promise = transport.sendCommand('PING', 5000);
        const aggregator = transport.responseCharacteristic.tokenAggregator;

        transport.disconnect();

        // The listener was registered with the transport's AbortSignal, so it
        // must already be detached; appending a token must not throw.
        expect(() => aggregator.append('LATE\n')).not.toThrow();
        await expect(promise).rejects.toThrow('Disconnected');
    });

    // --- sendCommand: state checks ----------------------------------------

    it('sendCommand_throws_before_start', async () => {
        const fresh = new BleTransport(createMockDevice());
        await expect(fresh.sendCommand('PING')).rejects.toThrow('BleTransport has not been started');
    });

    it('sendCommand_throws_after_disconnect', async () => {
        transport.disconnect();
        await expect(transport.sendCommand('PING')).rejects.toThrow('BleTransport is disconnected');
    });

    it('sendCommand_throws_after_spontaneous_disconnect', async () => {
        const { device, transport: t } = await createStartedTransport();
        device.dispatchEvent(new Event('gattserverdisconnected'));
        await expect(t.sendCommand('PING')).rejects.toThrow('BleTransport is disconnected');
    });

    it('sendCommand_throws_after_failed_start', async () => {
        const device = createMockDevice();
        device.gatt.connect = async () => { throw new Error('connect failed'); };
        const failed = new BleTransport(device);
        await expect(failed.start()).rejects.toThrow('connect failed');

        await expect(failed.sendCommand('PING')).rejects.toThrow('BleTransport has not been started');
    });

    it('sendCommand_validates_timeout_before_state', async () => {
        // Parameters are validated before internal state, so even a fresh
        // (not started) transport reports a TypeError for a bad timeout.
        const fresh = new BleTransport(createMockDevice());
        await expect(fresh.sendCommand('PING', 0)).rejects.toThrow(TypeError);
    });

    // --- sendCommand: timeoutMs validation --------------------------------

    it.each([
        ['zero', 0],
        ['negative', -1],
        ['NaN', NaN],
        ['Infinity', Infinity],
        ['-Infinity', -Infinity],
        ['string', '1000'],
        ['null', null],
    ])('sendCommand_throws_on_%s_timeout', async (_label, value) => {
        await expect(transport.sendCommand('PING', value)).rejects.toThrow(TypeError);
    });

    it('sendCommand_accepts_positive_finite_timeout', async () => {
        const promise = transport.sendCommand('PING', 5000);
        transport.responseCharacteristic.tokenAggregator.append('OK\n');
        await expect(promise).resolves.toBe('OK');
    });

    // --- disconnect: idempotency ------------------------------------------

    it('disconnect_is_idempotent', () => {
        expect(() => transport.disconnect()).not.toThrow();
        expect(() => transport.disconnect()).not.toThrow();
        expect(() => transport.disconnect()).not.toThrow();
    });

    it('disconnect_clears_characteristics', () => {
        transport.disconnect();

        expect(transport.commandCharacteristic).toBeNull();
        expect(transport.responseCharacteristic).toBeNull();
        expect(transport.listeningCharacteristic).toBeNull();
        expect(transport.server).toBeNull();
    });

    it('disconnect_before_start_is_noop_and_start_still_works', async () => {
        const device = createMockDevice();
        const fresh = new BleTransport(device);

        expect(() => fresh.disconnect()).not.toThrow();

        await fresh.start();
        expect(fresh.isStarted).toBe(true);
        fresh.disconnect();
    });

    // --- cleanup idempotency ----------------------------------------------

    it('cleanup_after_response_does_not_resolve_twice_on_timeout', async () => {
        vi.useFakeTimers();
        const promise = transport.sendCommand('PING', 1000);

        transport.responseCharacteristic.tokenAggregator.append('OK\n');
        await vi.advanceTimersByTimeAsync(1000);

        await expect(promise).resolves.toBe('OK');
    });
});

// ---------------------------------------------------------------------------
// start(): single-use
// ---------------------------------------------------------------------------

describe('BleTransport – start() single-use', () => {
    it('start_throws_when_called_twice', async () => {
        const { transport } = await createStartedTransport();
        await expect(transport.start()).rejects.toThrow('BleTransport has already been started');
        transport.disconnect();
    });

    it('start_throws_when_called_again_while_first_is_in_flight', async () => {
        const device = createMockDevice();
        let resolveConnect;
        const connectPromise = new Promise((r) => { resolveConnect = r; });
        device.gatt.connect = () => connectPromise;

        const transport = new BleTransport(device);
        const first = transport.start();

        await expect(transport.start()).rejects.toThrow('BleTransport has already been started');

        const server = {
            connected: true,
            getPrimaryService: async () => ({
                getCharacteristic: async () => createMockCharacteristic()
            }),
            disconnect: () => {}
        };
        resolveConnect(server);
        await first;
        expect(transport.isStarted).toBe(true);
        transport.disconnect();
    });

    it('start_throws_after_failed_start', async () => {
        const device = createMockDevice();
        device.gatt.connect = async () => { throw new Error('connect failed'); };
        const transport = new BleTransport(device);

        await expect(transport.start()).rejects.toThrow('connect failed');
        await expect(transport.start()).rejects.toThrow('BleTransport has already been started');
    });

    it('start_disconnects_and_clears_state_on_connect_failure', async () => {
        const device = createMockDevice();
        device.gatt.connect = async () => { throw new Error('connect failed'); };
        const transport = new BleTransport(device);

        await expect(transport.start()).rejects.toThrow('connect failed');

        expect(transport.server).toBeNull();
        expect(transport.commandCharacteristic).toBeNull();
        expect(transport.responseCharacteristic).toBeNull();
        expect(transport.listeningCharacteristic).toBeNull();
        expect(transport.isStarted).toBe(false);
    });

    it('start_failure_removes_gattserverdisconnected_listener', async () => {
        const device = createMockDevice();
        device.gatt.connect = async () => { throw new Error('connect failed'); };
        const transport = new BleTransport(device);
        const listener = vi.fn();
        transport.addEventListener('disconnected', listener);

        await expect(transport.start()).rejects.toThrow('connect failed');

        // If the listener were still attached, this dispatch would call
        // disconnect() and fire 'disconnected'. It must not.
        device.dispatchEvent(new Event('gattserverdisconnected'));
        expect(listener).not.toHaveBeenCalled();
    });

    it('start_throws_when_characteristic_is_missing', async () => {
        const device = createMockDevice();
        device.gatt.connect = async () => ({
            connected: true,
            getPrimaryService: async () => ({
                getCharacteristic: async (uuid) => uuid === BleTransport.COMMAND_CHARACTERISTIC_UUID
                    ? createMockCharacteristic()
                    : null
            }),
            disconnect: () => {}
        });
        const transport = new BleTransport(device);

        await expect(transport.start()).rejects.toThrow('Unable to load characteristics');
        expect(transport.isStarted).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// isStarted
// ---------------------------------------------------------------------------

describe('BleTransport – isStarted', () => {
    it('isStarted_is_false_before_start', () => {
        const transport = new BleTransport(createMockDevice());
        expect(transport.isStarted).toBe(false);
    });

    it('isStarted_is_true_after_successful_start', async () => {
        const { transport } = await createStartedTransport();
        expect(transport.isStarted).toBe(true);
        transport.disconnect();
    });

    it('isStarted_stays_true_after_disconnect', async () => {
        const { transport } = await createStartedTransport();
        transport.disconnect();
        expect(transport.isStarted).toBe(true);
    });

    it('isStarted_is_readonly', () => {
        const transport = new BleTransport(createMockDevice());
        expect(() => { transport.isStarted = true; }).toThrow(TypeError);
    });
});

// ---------------------------------------------------------------------------
// Spontaneous disconnect (gattserverdisconnected)
// ---------------------------------------------------------------------------

describe('BleTransport – spontaneous disconnect', () => {
    it('dispatches_disconnected_and_clears_state', async () => {
        const { device, transport } = await createStartedTransport();
        const listener = vi.fn();
        transport.addEventListener('disconnected', listener);

        device.dispatchEvent(new Event('gattserverdisconnected'));

        expect(listener).toHaveBeenCalledOnce();
        expect(transport.server).toBeNull();
        expect(transport.commandCharacteristic).toBeNull();
        expect(transport.responseCharacteristic).toBeNull();
        expect(transport.listeningCharacteristic).toBeNull();
    });

    it('dispatches_disconnected_after_state_is_cleared', async () => {
        const { device, transport } = await createStartedTransport();
        let commandCharacteristicAtDispatch;
        transport.addEventListener('disconnected', () => {
            commandCharacteristicAtDispatch = transport.commandCharacteristic;
        });

        device.dispatchEvent(new Event('gattserverdisconnected'));

        expect(commandCharacteristicAtDispatch).toBeNull();
    });

    it('rejects_in_flight_command_on_spontaneous_disconnect', async () => {
        const { device, transport } = await createStartedTransport();
        const promise = transport.sendCommand('PING', 5000);

        device.dispatchEvent(new Event('gattserverdisconnected'));

        await expect(promise).rejects.toThrow('Disconnected');
    });

    it('does_not_dispatch_disconnected_on_explicit_disconnect', async () => {
        const { transport } = await createStartedTransport();
        const listener = vi.fn();
        transport.addEventListener('disconnected', listener);

        transport.disconnect();

        expect(listener).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// messagereceived
// ---------------------------------------------------------------------------

describe('BleTransport – messagereceived', () => {
    it('forwards_tokens_from_listening_characteristic', async () => {
        const { transport } = await createStartedTransport();
        const listener = vi.fn();
        transport.addEventListener('messagereceived', listener);

        transport.listeningCharacteristic.tokenAggregator.append('HELLO\n');

        expect(listener).toHaveBeenCalledOnce();
        expect(listener.mock.calls[0][0].detail).toEqual({ text: 'HELLO' });
        transport.disconnect();
    });

    it('forwards_multiple_tokens_from_single_append', async () => {
        const { transport } = await createStartedTransport();
        const listener = vi.fn();
        transport.addEventListener('messagereceived', listener);

        transport.listeningCharacteristic.tokenAggregator.append('A\nB\nC\n');

        expect(listener).toHaveBeenCalledTimes(3);
        expect(listener.mock.calls.map((c) => c[0].detail.text)).toEqual(['A', 'B', 'C']);
        transport.disconnect();
    });

    it('does_not_forward_messages_after_disconnect', async () => {
        const { transport } = await createStartedTransport();
        const aggregator = transport.listeningCharacteristic.tokenAggregator;
        const listener = vi.fn();
        transport.addEventListener('messagereceived', listener);

        transport.disconnect();
        aggregator.append('LATE\n');

        expect(listener).not.toHaveBeenCalled();
    });
});
