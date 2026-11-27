import { TokenAggregator } from './token-aggregator.js';

/**
 * Provides Bluetooth communication capabilities with a connected device running
 * firmware based on the Arduino BleCommands library.
 *
 * Emits the following events:
 * - `disconnected` — fired when the device disconnects. The transport is automatically
 * disconnected before this event fires; calling disconnect() again is safe but unnecessary.
 * - `messagereceived` - fired when a message is received from the bluetooth device.
 *
 * A single instance represents a single connection. **The transport is
 * single-use**: once `start()` has been called (successfully or not), the
 * instance cannot be started again. After a connection failure or a
 * `disconnect()`, discard the instance and create a new one.
 */
export class BleTransport extends EventTarget {
    /** @returns {string} UUID of the BleCommands GATT service. */
    static get SERVICE_UUID() { return 'db341fb3-8977-4c2d-ac6c-74540bd8b901'; }
    /** @returns {string} UUID of the characteristic used to write commands. */
    static get COMMAND_CHARACTERISTIC_UUID() { return 'db341fb3-8977-4c2d-ac6c-74540bd8b902'; }
    /** @returns {string} UUID of the characteristic that carries command responses. */
    static get RESPONSE_CHARACTERISTIC_UUID() { return 'db341fb3-8977-4c2d-ac6c-74540bd8b903'; }
    /** @returns {string} UUID of the characteristic that carries periodic messages. */
    static get LISTENING_CHARACTERISTIC_UUID() { return 'db341fb3-8977-4c2d-ac6c-74540bd8b904'; }

    /** @type {AbortController|null} Used to remove all event listeners on disconnect. */
    #controller = null;
    /** @type {TextEncoder} */
    #encoder = new TextEncoder();
    /** @type {TextDecoder} Stateless (no stream option): the protocol guarantees
     *  complete UTF-8 sequences per notification, so a single decoder is safe
     *  for both characteristics. */
    #decoder = new TextDecoder();
    /** @type {boolean} True once start() has been called; guards against a second call. */
    #startAttempted = false;
    /** @type {boolean} True after a successful start(); never reset. */
    #isStarted = false;
    /** @type {((reason?: any) => void) | null} Rejects the in-flight command on disconnect. */
    #pendingReject = null;
    /** @type {(() => void) | null} Releases resources held by the in-flight command. */
    #pendingCleanup = null;

    /**
     * Gets a value indicating whether this transport has been successfully
     * started (i.e., whether {@link start} has completed without throwing).
     *
     * Once `true`, this value never changes: the transport cannot be restarted
     * or reused. To reconnect, create a new {@link BleTransport} instance.
     * @returns {boolean}
     */
    get isStarted() { return this.#isStarted; }

    /**
     * @param {BluetoothDevice} device The device obtained from `navigator.bluetooth.requestDevice()`.
     * @param {string} [tokenDelimiter] The character that marks the end of a token.
     *   Defaults to {@link TokenAggregator.DefaultTokenDelimiter}.
     * @throws {TypeError} If `device` is not a BluetoothDevice-like object,
     *   or `tokenDelimiter` is not a single-character string.
     */
    constructor(device, tokenDelimiter = TokenAggregator.DefaultTokenDelimiter) {
        if (!device || typeof device !== 'object' || !('gatt' in device)) {
            throw new TypeError('BluetoothDevice object expected');
        }
        if (typeof tokenDelimiter !== 'string' || tokenDelimiter.length !== 1) {
            throw new TypeError('delimiter must be a single character string');
        }

        super();

        /** @type {BluetoothDevice} */
        this.device = device;
        /** @type {string} */
        this.tokenDelimiter = tokenDelimiter;
    }

    /**
     * Connects to the GATT server of the device, resolves characteristics
     * and subscribes to notifications.
     *
     * **The transport is single-use.** This method must be called exactly once,
     * after the transport is created. Calling it again — even after a failed
     * attempt or after {@link disconnect} — throws an `Error`. If
     * initialization fails, discard the transport and create a new one; do not
     * attempt to start it again.
     *
     * @returns {Promise<void>}
     * @throws {Error} If `start()` has already been called, if the GATT
     *   connection fails, or if the required service/characteristics are missing.
     */
    async start() {
        if (this.#startAttempted) {
            throw new Error('BleTransport has already been started');
        }

        this.#startAttempted = true;
        this.#controller = new AbortController();

        this.device.addEventListener(
            'gattserverdisconnected',
            () => {
                this.disconnect();
                this.dispatchEvent(new CustomEvent('disconnected'));
            },
            { signal: this.#controller.signal }
        );

        try {
            this.server = await this.device.gatt.connect();

            if (!await this.#loadCharacteristicsAsync()) {
                throw new Error('Unable to load characteristics');
            }

            this.#isStarted = true;
        } catch (err) {
            this.disconnect();
            throw err;
        }
    }

    /**
     * Disconnects from the device and removes all internal event listeners.
     * Safe to call multiple times.
     *
     * After this call the transport cannot be reused — create a new instance.
     */
    disconnect() {
        this.#controller?.abort();
        if (this.server?.connected) {
            this.server.disconnect();
        }

        this.#rejectCommand();

        this.#controller = null;
        this.server = null;
        this.commandCharacteristic = null;
        this.responseCharacteristic = null;
        this.listeningCharacteristic = null;
    }

    /**
     * Sends a command and waits for a response token.
     *
     * **Command size limit:** Web Bluetooth does not expose an API to negotiate
     * or query the MTU, so the maximum payload of a single GATT write is
     * determined by the browser and the OS. In practice it is 239 bytes on
     * both Android and Windows. Commands longer than this limit cause a GATT
     * error. The BleCommands protocol itself allows commands up to 512 bytes,
     * but that limit is only reachable from native clients (e.g. .NET) that
     * can explicitly request a larger MTU.
     *
     * @param {string} command
     * @param {number} [timeoutMs=1000] Response timeout in milliseconds.
     *   Must be a finite number greater than zero.
     * @returns {Promise<string|null>} The response token, or null on timeout.
     * @throws {TypeError} If `timeoutMs` is not a finite number greater than zero.
     * @throws {Error} If not connected (including after a failed `start()`,
     *   a `disconnect()`, or a spontaneous device disconnect), if another
     *   command is already pending, or if the command write fails.
     */
    async sendCommand(command, timeoutMs = 1000) {
        if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new TypeError('timeoutMs must be a finite number greater than zero');
        }
        if (!this.#isStarted) {
            throw new Error('BleTransport has not been started');
        }
        if (!this.commandCharacteristic) {
            throw new Error('BleTransport is disconnected');
        }
        if (this.#pendingReject) {
            throw new Error('A command is already pending');
        }

        const aggregator = this.responseCharacteristic.tokenAggregator;

        return new Promise((resolve, reject) => {
            const onResponse = (event) => {
                cleanup();
                resolve(event.detail);
            };

            const timer = setTimeout(() => {
                cleanup();
                resolve(null);
            }, timeoutMs);

            // cleanup is idempotent
            const cleanup = () => {
                aggregator.removeEventListener('tokenreceived', onResponse);
                clearTimeout(timer);
                if (this.#pendingReject === reject) {
                    this.#pendingReject = null;
                    this.#pendingCleanup = null;
                }
            };

            this.#pendingReject = reject;
            this.#pendingCleanup = cleanup;

            aggregator.addEventListener('tokenreceived', onResponse,
                { signal: this.#controller.signal });

            // Both synchronous throws (e.g. an invalid GATT state reported
            // synchronously by the browser) and asynchronous rejections must
            // funnel into the same cleanup path.
            try {
                this.commandCharacteristic
                    .writeValueWithoutResponse(this.#encoder.encode(command))
                    .catch((err) => {
                        cleanup();
                        reject(err);
                    });
            } catch (err) {
                cleanup();
                reject(err);
            }
        });
    }

    /**
     * Resolves the BleCommands service and its characteristics, wires up
     * token aggregators and starts notifications.
     * @returns {Promise<boolean>} `true` on success, `false` if any characteristic is missing.
     */
    async #loadCharacteristicsAsync() {
        const service = await this.server?.getPrimaryService(BleTransport.SERVICE_UUID);
        if (!service) {
            return false;
        }

        this.commandCharacteristic = await service.getCharacteristic(BleTransport.COMMAND_CHARACTERISTIC_UUID);
        this.responseCharacteristic = await service.getCharacteristic(BleTransport.RESPONSE_CHARACTERISTIC_UUID);
        this.listeningCharacteristic = await service.getCharacteristic(BleTransport.LISTENING_CHARACTERISTIC_UUID);

        if (!this.commandCharacteristic || !this.responseCharacteristic || !this.listeningCharacteristic) {
            return false;
        }

        this.responseCharacteristic.tokenAggregator = new TokenAggregator(this.tokenDelimiter);
        this.listeningCharacteristic.tokenAggregator = new TokenAggregator(this.tokenDelimiter);

        // Re-dispatch aggregated tokens as transport-level events.
        this.listeningCharacteristic.tokenAggregator.addEventListener(
            'tokenreceived',
            (event) => {
                this.dispatchEvent(new CustomEvent('messagereceived', { detail: { text: event.detail } }));
            },
            { signal: this.#controller.signal }
        );

        this.responseCharacteristic.addEventListener(
            'characteristicvaluechanged',
            (event) => {
                const str = this.#decoder.decode(event.target.value);
                this.responseCharacteristic.tokenAggregator.append(str);
            },
            { signal: this.#controller.signal }
        );
        this.listeningCharacteristic.addEventListener(
            'characteristicvaluechanged',
            (event) => {
                const str = this.#decoder.decode(event.target.value);
                this.listeningCharacteristic.tokenAggregator.append(str);
            },
            { signal: this.#controller.signal }
        );

        await this.responseCharacteristic.startNotifications();
        await this.listeningCharacteristic.startNotifications();

        return true;
    }

    /**
     * Rejects an in-flight command immediately instead of waiting for the timeout.
     */
    #rejectCommand() {
        if (this.#pendingReject) {
            const rejectCommand = this.#pendingReject;
            const cleanup = this.#pendingCleanup;
            this.#pendingReject = null;
            this.#pendingCleanup = null;
            cleanup?.();
            rejectCommand(new Error('Disconnected'));
        }
    }
}
