// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright(C) 2026 ddavef/KinteLiX retouched_web

import init, {
    Engine,
    Framer,
    Sensor,
    initPanicHook,
    parseControlSchemeXml,
    type Arrival,
    type BMRegistryInfo,
    type Command,
    type ControlMode,
    type DeviceType,
    type EngineConfig,
    type Outgoing,
    type ProcessOutput,
    type Touch,
    type TouchInput,
} from './wasm/bronze_monkey';
import { configureLibLogging, createLogger } from './utils/logger';

const log = createLogger('BmEngine');

/// What the library throws on purpose. Anything else is a crash, after which the
/// object it happened in cannot be used again.
const refused = (e: unknown) => e instanceof Error && e.name === 'BronzeMonkeyError';

export class BmEngine {
    /// Told once a crash has cost the engine.
    onCrash: (() => void) | null = null;

    private wasmEngine: Engine | null = null;
    private config: EngineConfig | null = null;
    private initialized = false;
    private initPromise: Promise<void> | null = null;

    async init() {
        if (this.initialized) return;
        if (this.initPromise) return this.initPromise;
        this.initPromise = this._doInit();
        return this.initPromise;
    }

    private async _doInit() {
        log.info('Initializing WASM engine singleton...');
        try {
            await init();
            // Before anything else touches the engine, so its own startup
            // records land in the ring rather than being dropped.
            configureLibLogging();
            initPanicHook();
            this.initialized = true;
            log.info('WASM engine initialized successfully');
        } catch (err) {
            log.error('WASM engine initialization failed:', err);
            this.initPromise = null;
            throw err;
        }
    }

    private get engine(): Engine {
        if (!this.wasmEngine) throw new Error("Engine not started");
        return this.wasmEngine;
    }

    /// Makes one call into the library, and gives the engine up if it crashes.
    guard<T>(call: () => T): T {
        try {
            return call();
        } catch (e) {
            if (!refused(e)) {
                log.error('The library crashed, giving the engine up:', e);
                this.wasmEngine = null;
                this.onCrash?.();
            }
            throw e;
        }
    }

    get started(): boolean {
        return this.wasmEngine !== null;
    }

    /// The engine for this device, replacing any earlier one, and configured
    /// with whatever it was last told. The device's type decides what it does.
    start(id: string, name: string, deviceType: DeviceType, address: string, unreliablePort: number, reliablePort: number) {
        if (!this.initialized) throw new Error("Engine not initialized");
        const engine = new Engine({
            deviceId: id,
            deviceName: name,
            deviceType,
            address: { address, unreliablePort, reliablePort },
        });
        try {
            if (this.config) engine.configure(this.config);
        } catch (e) {
            engine.free();
            throw e;
        }
        this.wasmEngine?.free();
        this.wasmEngine = engine;
    }

    /// Everything the engine is told about itself. Pass the whole of it whenever
    /// any of it changes; the engine holds nothing over from a previous call.
    ///
    /// A controller that opens its own sessions needs a screen, since it asks a
    /// game for a scheme to fit it.
    ///
    /// Held until the engine starts, when it is told before anything else.
    configure(config: EngineConfig) {
        this.wasmEngine?.configure(config);
        this.config = config;
    }

    /// Rejects messages longer than maxLen, or the library ceiling by default.
    createFramer(maxLen?: number): Framer {
        if (!this.initialized) throw new Error("Engine not initialized");
        return new Framer(maxLen);
    }

    peerReachable(id: string, name: string, deviceType: DeviceType, address: string, unreliablePort: number, reliablePort: number): Outgoing[] {
        return this.emit({
            type: 'PeerReachable',
            device: {
                deviceId: id,
                deviceName: name,
                deviceType,
                address: { address, unreliablePort, reliablePort },
            },
        }).outgoings;
    }

    /// `arrival` is what the transport knows about where the bytes came from.
    /// A relayed transport knows nothing and passes nothing.
    processIncoming(data: Uint8Array, arrival?: Arrival): ProcessOutput {
        const engine = this.engine;
        return this.guard(() => engine.processIncoming(data, arrival));
    }

    /// Tells the engine what time it is, in milliseconds on any monotonic
    /// clock. Anything due fires, and the output names the next wanted moment.
    handleTime(nowMs: number): ProcessOutput {
        const engine = this.engine;
        return this.guard(() => engine.handleTime(nowMs));
    }

    /// Throws when the command itself was wrong. A send to a peer that has
    /// since left is not an error and comes back with nothing to send.
    /// `nowMs` is a reading of any monotonic clock. Passing one lets the engine
    /// hold a paced command back until its turn; passing none never holds
    /// anything back.
    emit(command: Command, nowMs?: number): ProcessOutput {
        const engine = this.engine;
        return this.guard(() => engine.emit(command, nowMs));
    }

    registerButtonHandlers(handlers: string[]) {
        this.engine.registerButtonHandlers(handlers);
    }

    clearButtonHandlers() {
        this.engine.clearButtonHandlers();
    }

    makeRegistryRegister(targetId: string, info: BMRegistryInfo, domain: string): Outgoing[] {
        return this.emit({ type: 'Register', target: targetId, info, domain, returnMethod: null }).outgoings;
    }

    /// Releases what the engine held for a peer that is gone. Its outgoings are
    /// notices owed to anyone still watching, so they still have to be written.
    peerGone(deviceId: string): Outgoing[] {
        return this.emit({ type: 'PeerGone', deviceId }).outgoings;
    }

    makeRegistryList(targetId: string): Outgoing[] {
        return this.emit({ type: 'RequestHostList', target: targetId, returnMethod: null }).outgoings;
    }

    makeDeviceConnectRequested(targetId: string, gameDeviceId: string): Outgoing[] {
        return this.emit({ type: 'ConnectToHost', target: targetId, hostId: gameDeviceId }).outgoings;
    }

    makeSetControlMode(targetId: string, mode: ControlMode, text?: string): Outgoing[] {
        return this.emit({ type: 'SetControlMode', target: targetId, mode, text: text ?? null }).outgoings;
    }

    makeEnableAccelerometer(targetId: string, enabled: boolean, interval?: number): Outgoing[] {
        return this.emit({
            type: 'ConfigureSensor',
            target: targetId,
            sensor: Sensor.Accel,
            enabled,
            intervalMs: interval ?? null,
        }).outgoings;
    }

    /// Sensor sends are paced by the engine at the interval the game asked for,
    /// so a reading offered before its turn comes back with nothing to send.
    /// These return the whole output because `nextSendMs` is the point: hold on
    /// to it and skip the call until then.
    makeAccel(targetId: string, x: number, y: number, z: number, nowMs: number): ProcessOutput {
        return this.emit({ type: 'SendAccel', target: targetId, x, y, z }, nowMs);
    }

    makeGyro(targetId: string, x: number, y: number, z: number, nowMs: number): ProcessOutput {
        return this.emit({ type: 'SendGyro', target: targetId, x, y, z }, nowMs);
    }

    makeOrientation(targetId: string, x: number, y: number, z: number, w: number, nowMs: number): ProcessOutput {
        return this.emit({ type: 'SendOrientation', target: targetId, x, y, z, w }, nowMs);
    }

    makeButtonInvoke(targetId: string, handler: string, pressed: boolean): Outgoing[] {
        return this.emit({ type: 'SendButton', target: targetId, handler, pressed }).outgoings;
    }

    makeDpadUpdate(targetId: string, x: number, y: number): Outgoing[] {
        return this.emit({ type: 'SendDPad', target: targetId, x, y }).outgoings;
    }

    makeSliderUpdate(targetId: string, sliderId: number, value: number, pressed: boolean): Outgoing[] {
        return this.emit({ type: 'SendSlider', target: targetId, sliderId, value, pressed }).outgoings;
    }

    // The requesting device id is the engine's own, so it is no longer passed in.
    makeRequestXml(targetId: string, width: number, height: number): Outgoing[] {
        return this.emit({ type: 'RequestControlScheme', target: targetId, width, height }).outgoings;
    }

    makeSetCapabilities(targetId: string, caps: number): Outgoing[] {
        return this.emit({
            type: 'SetCapabilities',
            target: targetId,
            gyroscope: (caps & 1) !== 0,
            orientation: (caps & 2) !== 0,
        }).outgoings;
    }

    makeOnControlSchemeParsed(targetId: string): Outgoing[] {
        return this.emit({ type: 'ControlSchemeParsed', target: targetId }).outgoings;
    }

    declareTouch(enabled: boolean, nowMs: number): void {
        this.emit({ type: 'DeclareTouch', enabled }, nowMs);
    }

    /// Reports what fingers did. The engine keeps the set they add up to and
    /// sends it at the game's cadence, so a batch offered before its turn comes
    /// back with nothing to send and `nextSendMs` naming the moment to retry.
    makeTouchInputs(targetId: string, inputs: TouchInput[], nowMs: number): ProcessOutput {
        return this.emit({ type: 'TouchInput', target: targetId, inputs }, nowMs);
    }

    /// Sends a set the caller assembled itself, unbatched. For input that does
    /// not arrive as a pointer stream.
    makeTouchSet(targetId: string, touches: Touch[]): Outgoing[] {
        return this.emit({ type: 'SendTouch', target: targetId, touches }).outgoings;
    }

    makeSimpleInvoke(targetId: string, method: string, returnVal?: string | null, param?: string | null): Outgoing[] {
        return this.emit({
            type: 'Invoke',
            target: targetId,
            method,
            returnMethod: returnVal ?? null,
            params: param == null ? [] : [{ String: param }],
        }).outgoings;
    }

    parseControlSchemeXml(xml: string): Uint8Array {
        return parseControlSchemeXml(xml);
    }
}

export const bmEngine = new BmEngine();
