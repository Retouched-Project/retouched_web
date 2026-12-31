// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright(C) 2026 ddavef/KinteLiX retouched_web

import init, {
    BmEngineWasm,
    FramerWasm,
    Sensor,
    init_panic_hook,
    parse_control_scheme_xml,
    type ControlMode,
    type DeviceType,
    type TouchState,
} from './wasm/bronze_monkey';
import type { BmArrival, BmOutgoing, BmProcessOutput, BmRegistryInfo, BmTouchEvent } from './types';
import { configureLibLogging, createLogger } from './utils/logger';

const log = createLogger('BmEngine');

type EngineConfig = Required<Parameters<BmEngine['configure']>[0]>;

/// What the library throws on purpose. Anything else is a crash, after which the
/// object it happened in cannot be used again.
const refused = (e: unknown) => e instanceof Error && e.name === 'BronzeMonkeyError';

export class BmEngine {
    /// Told once a crash has cost the engine.
    onCrash: (() => void) | null = null;

    private wasmEngine: BmEngineWasm | null = null;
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
            init_panic_hook();
            this.initialized = true;
            log.info('WASM engine initialized successfully');
        } catch (err) {
            log.error('WASM engine initialization failed:', err);
            this.initPromise = null;
            throw err;
        }
    }

    private get engine(): BmEngineWasm {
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
        const engine = new BmEngineWasm({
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
    configure(config: {
        server?: boolean;
        opensSessions?: boolean;
        gyroscope?: boolean;
        orientation?: boolean;
        screenWidth?: number;
        screenHeight?: number;
        approvesRegistrations?: boolean;
        datagrams?: boolean;
    }) {
        const full: EngineConfig = {
            server: config.server ?? false,
            opensSessions: config.opensSessions ?? true,
            gyroscope: config.gyroscope ?? false,
            orientation: config.orientation ?? false,
            screenWidth: config.screenWidth ?? 0,
            screenHeight: config.screenHeight ?? 0,
            approvesRegistrations: config.approvesRegistrations ?? true,
            datagrams: config.datagrams ?? false,
        };
        this.wasmEngine?.configure(full);
        this.config = full;
    }

    /// Rejects messages longer than maxLen, or the library ceiling by default.
    createFramer(maxLen?: number): FramerWasm {
        if (!this.initialized) throw new Error("Engine not initialized");
        return new FramerWasm(maxLen);
    }

    peerReachable(id: string, name: string, deviceType: DeviceType, address: string, unreliablePort: number, reliablePort: number): BmOutgoing[] {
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
    processIncoming(data: Uint8Array, arrival?: BmArrival): BmProcessOutput {
        const engine = this.engine;
        return this.guard(() => engine.process_incoming(data, arrival) as BmProcessOutput);
    }

    /// Tells the engine what time it is, in milliseconds on any monotonic
    /// clock. Anything due fires, and the output names the next wanted moment.
    handleTime(nowMs: number): BmProcessOutput {
        const engine = this.engine;
        return this.guard(() => engine.handle_time(nowMs) as BmProcessOutput);
    }

    /// Throws when the command itself was wrong. A send to a peer that has
    /// since left is not an error and comes back with nothing to send.
    /// `nowMs` is a reading of any monotonic clock. Passing one lets the engine
    /// hold a paced command back until its turn; passing none never holds
    /// anything back.
    emit(command: unknown, nowMs?: number): BmProcessOutput {
        const engine = this.engine;
        return this.guard(() => engine.emit(command, nowMs) as BmProcessOutput);
    }

    registerButtonHandlers(handlers: string[]) {
        this.engine.register_button_handlers(handlers);
    }

    clearButtonHandlers() {
        this.engine.clear_button_handlers();
    }

    makeRegistryRegister(targetId: string, info: BmRegistryInfo, domain: string): BmOutgoing[] {
        return this.emit({ type: 'Register', target: targetId, info, domain, returnMethod: null }).outgoings;
    }

    /// Releases what the engine held for a peer that is gone. Its outgoings are
    /// notices owed to anyone still watching, so they still have to be written.
    peerGone(deviceId: string): BmOutgoing[] {
        return this.emit({ type: 'PeerGone', deviceId }).outgoings;
    }

    makeRegistryList(targetId: string): BmOutgoing[] {
        return this.emit({ type: 'RequestHostList', target: targetId, returnMethod: null }).outgoings;
    }

    makeDeviceConnectRequested(targetId: string, gameDeviceId: string): BmOutgoing[] {
        return this.emit({ type: 'ConnectToHost', target: targetId, hostId: gameDeviceId }).outgoings;
    }

    makeSetControlMode(targetId: string, mode: ControlMode, text?: string): BmOutgoing[] {
        return this.emit({ type: 'SetControlMode', target: targetId, mode, text: text ?? null }).outgoings;
    }

    makeEnableAccelerometer(targetId: string, enabled: boolean, interval?: number): BmOutgoing[] {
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
    makeAccel(targetId: string, x: number, y: number, z: number, nowMs: number): BmProcessOutput {
        return this.emit({ type: 'SendAccel', target: targetId, x, y, z }, nowMs);
    }

    makeGyro(targetId: string, x: number, y: number, z: number, nowMs: number): BmProcessOutput {
        return this.emit({ type: 'SendGyro', target: targetId, x, y, z }, nowMs);
    }

    makeOrientation(targetId: string, x: number, y: number, z: number, w: number, nowMs: number): BmProcessOutput {
        return this.emit({ type: 'SendOrientation', target: targetId, x, y, z, w }, nowMs);
    }

    makeButtonInvoke(targetId: string, handler: string, pressed: boolean): BmOutgoing[] {
        return this.emit({ type: 'SendButton', target: targetId, handler, pressed }).outgoings;
    }

    makeDpadUpdate(targetId: string, x: number, y: number): BmOutgoing[] {
        return this.emit({ type: 'SendDPad', target: targetId, x, y }).outgoings;
    }

    // The requesting device id is the engine's own, so it is no longer passed in.
    makeRequestXml(targetId: string, width: number, height: number): BmOutgoing[] {
        return this.emit({ type: 'RequestControlScheme', target: targetId, width, height }).outgoings;
    }

    makeSetCapabilities(targetId: string, caps: number): BmOutgoing[] {
        return this.emit({
            type: 'SetCapabilities',
            target: targetId,
            gyroscope: (caps & 1) !== 0,
            orientation: (caps & 2) !== 0,
        }).outgoings;
    }

    makeOnControlSchemeParsed(targetId: string): BmOutgoing[] {
        return this.emit({ type: 'ControlSchemeParsed', target: targetId }).outgoings;
    }

    declareTouch(enabled: boolean, nowMs: number): void {
        this.emit({ type: 'DeclareTouch', enabled }, nowMs);
    }

    /// Reports what fingers did. The engine keeps the set they add up to and
    /// sends it at the game's cadence, so a batch offered before its turn comes
    /// back with nothing to send and `nextSendMs` naming the moment to retry.
    makeTouchEvents(targetId: string, events: BmTouchEvent[], nowMs: number): BmProcessOutput {
        return this.emit({ type: 'TouchEvent', target: targetId, events }, nowMs);
    }

    /// Sends a set the caller assembled itself, unbatched. For input that does
    /// not arrive as a pointer stream.
    makeTouchSet(targetId: string, points: Array<{ id: number, x: number, y: number, screenWidth: number, screenHeight: number, state: TouchState }>): BmOutgoing[] {
        return this.emit({ type: 'SendTouch', target: targetId, touches: points }).outgoings;
    }

    makeSimpleInvoke(targetId: string, method: string, returnVal?: string | null, param?: string | null): BmOutgoing[] {
        return this.emit({
            type: 'Invoke',
            target: targetId,
            method,
            returnMethod: returnVal ?? null,
            params: param == null ? [] : [{ String: param }],
        }).outgoings;
    }

    parseControlSchemeXml(xml: string): Uint8Array {
        return parse_control_scheme_xml(xml);
    }
}

export const bmEngine = new BmEngine();
