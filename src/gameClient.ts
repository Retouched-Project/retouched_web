// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright(C) 2026 ddavef/KinteLiX retouched_web

import {
    TouchPhase,
    type BMRegistryInfo,
    type ChunkCompleteEvent,
    type ControlConfigEvent,
    type ControlMode,
    type Event as BmEvent,
    type TouchInput,
} from './wasm/bronze_monkey';
import { ControlScheme } from './bmrender/proto/scheme';
import { isAccelerometerEnabled, isTouchEnabled } from './bmrender/proto/schemeExtensions';
import { assetManager } from './bmrender/assetManager';
import { bmEngine, type BmEngine } from './bmEngine';
import { WebRtcTransport } from './core/webRtcTransport';
import { DeviceInfo } from './core/deviceInfo';
import { VibrationService } from './utils/vibrationService';
import { RegistryClient } from './core/registryClient';
import { GameSession } from './core/gameSession';
import { SensorProcessor, type SensorStatus } from './core/sensorProcessor';
import { ProtocolCoordinator } from './core/engine/protocolCoordinator';
import { SchemeService } from './core/engine/schemeService';
import { createLogger } from './utils/logger';

const log = createLogger('GameClient');

const TOUCH_PHASES = new Set<number>([TouchPhase.Began, TouchPhase.Moved, TouchPhase.Ended, TouchPhase.Cancelled]);

export interface GameClientState {
    connected: boolean;
    games: BMRegistryInfo[];
    activeGame: BMRegistryInfo | null;
    progress: number;
    scheme: ControlScheme | null;
    port: number;
    sensorStatus?: SensorStatus;
    controlMode?: ControlMode | null;
    startString?: string | null;
    registryWaiting?: boolean;
}

export type StateCallback = (state: GameClientState) => void;

export class GameClient {
    private transport: WebRtcTransport;
    private engine: BmEngine;
    private identity: DeviceInfo;

    private registry: RegistryClient;
    private session: GameSession;
    private engineTimer: ReturnType<typeof setTimeout> | null = null;
    private engineTimerDueAt: number | null = null;
    private engineDueAt: number | null = null;

    // Held until the engine says it would take them. Appending is all this
    // does: what the events mean is the engine's to work out.
    private touchQueue: TouchInput[] = [];
    private touchSendDueAt: number | null = null;
    private sensors: SensorProcessor;
    private protocol: ProtocolCoordinator;
    private schemes: SchemeService;

    private state: GameClientState = {
        connected: false,
        games: [],
        activeGame: null,
        progress: 0,
        scheme: null,
        port: 0,
    };
    private listeners: StateCallback[] = [];
    private closed = false;

    private capabilitiesOverride: number | null = null;
    private cachedCapabilities: number | null = null;

    constructor(signalingUrl: string = '/offer') {
        this.transport = new WebRtcTransport(signalingUrl);
        this.engine = bmEngine;
        this.identity = new DeviceInfo();

        this.registry = new RegistryClient(this.engine, (p) => this.handleDelegateUpdate(p));
        this.session = new GameSession(this.engine, this.identity, (p) => this.handleDelegateUpdate(p));
        this.protocol = new ProtocolCoordinator(this.engine, this.transport, {
            onEvent: (ev) => this.handleEvent(ev),
            onDeadline: (at) => this.armEngineTimer(at),
        });
        this.schemes = new SchemeService(this.engine);
        this.sensors = new SensorProcessor(this.engine, (a) => this.protocol.sendOutgoings(a));
        this.sensors.onStatusChange = (status) => this.updateState({ sensorStatus: status });

        this.setupTransportListeners();
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private handleDelegateUpdate(partial: any) {
        if (partial.actionsToProcess) {
            this.protocol.sendOutgoings(partial.actionsToProcess);
            delete partial.actionsToProcess;
        }
        if (partial.selfInfo) {
            // The engine keeps what it registered, so nothing here needs it.
            delete partial.selfInfo;
        }
        if (partial.disconnectedIds) {
            const activeGame = this.session.getActiveGame();
            if (activeGame && partial.disconnectedIds.includes(activeGame.device.deviceId)) {
                this.disconnectGame();
            }
            delete partial.disconnectedIds;
        }

        this.updateState(partial);
    }

    get activeAppId(): string | null {
        return this.session.getActiveGame()?.appId ?? null;
    }

    addListener(callback: StateCallback) {
        this.listeners.push(callback);
        callback(this.state);
    }

    removeListener(callback: StateCallback) {
        this.listeners = this.listeners.filter(l => l !== callback);
    }

    private updateState(partial: Partial<GameClientState>) {
        this.state = { ...this.state, ...partial };
        this.listeners.forEach(l => l(this.state));
    }

    private setupTransportListeners() {
        this.transport.onMessage = (label, data) => this.handleTransportMessage(label, data);
        this.transport.onOpen = (label) => {
            log.info(`${label} channel open`);
            if (label === 'registry') {
                this.updateState({ connected: true });
            }
        };
        this.transport.onClose = (label) => {
            if (this.closed) return;
            if (label === 'game') {
                if (!this.session.getActiveGame()) return;
                if (this.protocol.policyHungUp()) {
                    log.info('Ignoring policy socket drop');
                    return;
                }
                log.info('Game channel closed, the bridge is gone');
                this.disconnectGame();
                return;
            }
            if (label === 'registry') {
                log.info('Registry channel closed, the bridge is gone');
                this.teardownServer();
            }
        };
        this.transport.onError = (err) => {
            log.error('Transport error:', err);
        };
    }

    private registryHandshakeReceived = false;

    private handleTransportMessage(label: string, data: Uint8Array) {
        if (label === 'registry') {
            if (this.registry.handleIncomingData(data)) return;
        }
        if (label === 'game' || label === 'game-unreliable') {
            if (this.handleGameJson(data)) return;
        }
        let stream = data;
        if (label === 'game') {
            const payload = this.protocol.filterPolicyRequest(data);
            if (payload === null) return;
            stream = payload;
        }

        const messages = this.protocol.handleIncomingData(label, stream);
        for (const message of messages) {
            if (this.closed) return;
            // The handshaker answers the version exchange itself; anything it
            // passes on belongs to the engine.
            if (this.protocol.handleHandshake(label, message)) {
                log.info(`Received ${label} handshake`);
                if (label === 'registry' && !this.registryHandshakeReceived) {
                    this.registryHandshakeReceived = true;
                }
                continue;
            }
            this.protocol.processFrame(message);
        }
    }

    private handleGameJson(data: Uint8Array): boolean {
        if (data.length === 0 || data[0] !== 0x7B) return false;

        let msg: { type?: string };
        try {
            msg = JSON.parse(new TextDecoder().decode(data));
        } catch {
            return false;
        }
        if (msg?.type !== 'game_closed') return false;

        if (this.protocol.policyHungUp()) {
            log.info('Ignoring policy socket drop');
            return true;
        }
        log.info('Game closed by server (TCP connection dropped)');
        this.disconnectGame();
        return true;
    }

    async connect() {
        if (this.transport.getConnectionStatus() === 'connected' || this.transport.getConnectionStatus() === 'connecting') {
            return;
        }

        await this.engine.init();
        if (this.closed) return;
        this.engine.onCrash = () => this.close();

        this.protocol.resetFramer('registry');
        this.protocol.resetFramer('game');
        this.applySessionInputs(0);
        this.getCapabilities().then((caps) => this.applySessionInputs(caps));
        await this.transport.connect();
    }

    /// The engine opens game sessions from these, so it needs them before a game
    /// connects. Sensor probing finishes later than that can be, so it is handed
    /// what is known and told again when the probe lands.
    private applySessionInputs(capabilities: number) {
        this.engine.configure({
            gyroscope: (capabilities & 1) !== 0,
            orientation: (capabilities & 2) !== 0,
            screenWidth: window.innerWidth,
            screenHeight: window.innerHeight,
            // No socket here, but the unreliable channel reaches one.
            datagrams: true,
        });
    }

    private handleEvent(ev: BmEvent) {
        switch (ev.type) {
            case 'RegistrationResult':
                this.registry.onRegistrationResult();
                break;
            case 'HostList':
                this.registry.onHostsReceived(ev.infos);
                break;
            case 'HostConnected':
            case 'HostUpdated':
                this.registry.onHostUpsert(ev.info, this.state.games);
                break;
            case 'HostDisconnected':
                this.registry.onHostDisconnected(ev.info, this.state.games);
                break;
            case 'ControlConfig':
                this.handleControlConfig(ev);
                break;
            case 'ChunkProgress':
                this.updateState({ progress: ev.total > 0 ? ev.current / ev.total : 0 });
                break;
            case 'ChunkComplete':
                this.handleChunkComplete(ev);
                break;
            case 'Vibrate':
                VibrationService.vibrate();
                break;
            case 'PeerConnected': {
                const activeGame = this.session.getActiveGame();
                if (!activeGame || ev.record.core.deviceId !== activeGame.device.deviceId) break;
                this.session.adoptUdpEndpoint(ev.udpPort);
                if (ev.udpPort !== 0) {
                    const msg = JSON.stringify({ type: 'set_game_udp_port', port: ev.udpPort });
                    this.transport.send('game', new TextEncoder().encode(msg));
                }
                break;
            }
            case 'ConnectionFailed': {
                const activeGame = this.session.getActiveGame();
                log.warn(`Game reported connection failed: ${ev.deviceId}`);
                if (ev.deviceId && ev.deviceId === activeGame?.device.deviceId) {
                    this.disconnectGame();
                }
                break;
            }
            default:
                break;
        }
    }

    async joinGame(game: BMRegistryInfo) {
        this.protocol.resetFramer('game');
        this.updateState({ progress: 0, scheme: null });
        this.protocol.setGameDeviceId(game.device.deviceId);
        this.session.joinGame(game);
    }

    async setCapabilitiesOverride(mask: number | null) {
        this.capabilitiesOverride = mask;
        this.cachedCapabilities = null;
        this.applySessionInputs(await this.getCapabilities());
        const activeGame = this.session.getActiveGame();
        if (activeGame) {
            const caps = await this.getCapabilities();
            this.protocol.sendOutgoings(this.engine.makeSetCapabilities(activeGame.device.deviceId, caps));
        }
    }

    private async getCapabilities(): Promise<number> {
        if (this.capabilitiesOverride != null) return this.capabilitiesOverride;
        if (this.cachedCapabilities != null) return this.cachedCapabilities;
        let caps = 0;
        const probe = (SensorCtor: new (opts: SensorOptions) => Sensor): Promise<boolean> => {
            return new Promise(resolve => {
                try {
                    const sensor = new SensorCtor({ frequency: 1 });
                    const timeout = setTimeout(() => { sensor.stop(); resolve(false); }, 300);
                    sensor.addEventListener('reading', () => { clearTimeout(timeout); sensor.stop(); resolve(true); });
                    sensor.addEventListener('error', () => { clearTimeout(timeout); sensor.stop(); resolve(false); });
                    sensor.start();
                } catch { resolve(false); }
            });
        };
        const [hasGyro, hasMag] = await Promise.all([
            typeof Gyroscope !== 'undefined' ? probe(Gyroscope) : Promise.resolve(false),
            typeof Magnetometer !== 'undefined' ? probe(Magnetometer) : Promise.resolve(false),
        ]);
        if (hasGyro || typeof DeviceMotionEvent !== 'undefined') caps |= 1;
        if (hasMag) caps |= 2;
        this.cachedCapabilities = caps;
        return caps;
    }

    sendButton(handler: string, pressed: boolean) {
        const activeGame = this.session.getActiveGame();
        if (activeGame) {
            this.protocol.sendOutgoings(this.engine.makeButtonInvoke(activeGame.device.deviceId, handler, pressed));
        }
    }

    sendDpad(x: number, y: number) {
        const activeGame = this.session.getActiveGame();
        if (activeGame) {
            this.protocol.sendOutgoings(this.engine.makeDpadUpdate(activeGame.device.deviceId, x, y));
        }
    }

    sendSlider(sliderId: number, value: number, pressed: boolean) {
        const activeGame = this.session.getActiveGame();
        if (activeGame) {
            this.protocol.sendOutgoings(this.engine.makeSliderUpdate(activeGame.device.deviceId, sliderId, value, pressed));
        }
    }

    // Reports one incremental text edit in KEYBOARD mode: the inserted substring,
    // an empty string for a deletion, or "\n" for enter.
    sendKeyString(key: string) {
        const activeGame = this.session.getActiveGame();
        if (activeGame) {
            const out = this.engine.emit({ type: 'SendKeyString', target: activeGame.device.deviceId, key });
            this.protocol.sendOutgoings(out.outgoings);
        }
    }

    // Reports one NAVIGATION-mode button press: the command name (back, activate,
    // up, down, left, right).
    sendNavigation(nav: string) {
        const activeGame = this.session.getActiveGame();
        if (activeGame) {
            const out = this.engine.emit({ type: 'SendNavigation', target: activeGame.device.deviceId, nav });
            this.protocol.sendOutgoings(out.outgoings);
        }
    }

    sendPause() { this.session.setPaused(true, (actions) => this.protocol.sendOutgoings(actions)); }
    sendResume() { this.session.setPaused(false, (actions) => this.protocol.sendOutgoings(actions)); }

    sendMenuEvent(event: string) {
        this.session.sendMenuEvent(event, (actions) => this.protocol.sendOutgoings(actions));
    }

    handleTouchEvent(touch: { id: number, x: number, y: number, state: number }, screenWidth: number, screenHeight: number) {
        if (!this.session.getActiveGame() || !TOUCH_PHASES.has(touch.state)) return;
        const phase = touch.state as TouchPhase;

        this.touchQueue.push({ type: 'Pointer', id: touch.id, x: touch.x, y: touch.y, phase, screenWidth, screenHeight });

        // Offering these before the engine would take them only to be told no
        // costs a crossing per finger per frame, so they wait for the moment it
        // named. What they add up to is worked out there, not here.
        const now = Date.now();
        if (this.touchSendDueAt === null || now >= this.touchSendDueAt) {
            this.shipTouches(now);
        } else {
            this.rearmEngineTimer();
        }
    }

    private shipTouches(nowMs: number) {
        const activeGame = this.session.getActiveGame();
        if (!activeGame || this.touchQueue.length === 0) return;

        const events = this.touchQueue;
        this.touchQueue = [];
        const out = this.engine.makeTouchInputs(activeGame.device.deviceId, events, nowMs);
        this.touchSendDueAt = out.nextSendMs ?? null;
        this.protocol.sendOutgoings(out.outgoings);
        this.armEngineTimer(out.nextTimeMs);
    }

    /// Wakes the engine when it said it had something owed, currently a touch
    /// set that repeats while a finger is down. Rearming for a moment already
    /// pending is skipped, so a stream of input does not rebuild the timer on
    /// every event.
    private armEngineTimer(engineDueAt: number | null | undefined) {
        this.engineDueAt = engineDueAt ?? null;
        this.rearmEngineTimer();
    }

    /// Wakes for whichever comes first: what the engine owes, or a batch of
    /// touches waiting to be handed over. They are separate deadlines and the
    /// engine only knows about its own.
    private rearmEngineTimer() {
        const queueDueAt = this.touchQueue.length === 0 ? null : this.touchSendDueAt;
        const owed = [this.engineDueAt, queueDueAt].filter((v): v is number => v !== null);
        const dueAt = owed.length === 0 ? null : Math.min(...owed);

        if (dueAt === null) {
            this.stopEngineTimer();
            return;
        }
        if (this.engineTimer !== null && this.engineTimerDueAt === dueAt) return;

        if (this.engineTimer !== null) clearTimeout(this.engineTimer);
        this.engineTimerDueAt = dueAt;
        this.engineTimer = setTimeout(() => {
            this.engineTimer = null;
            this.engineTimerDueAt = null;
            const now = Date.now();
            if (this.touchQueue.length > 0) {
                this.shipTouches(now);
                return;
            }
            const out = this.engine.handleTime(now);
            this.protocol.sendOutgoings(out.outgoings);
            this.armEngineTimer(out.nextTimeMs);
        }, Math.max(0, dueAt - Date.now()));
    }

    private stopEngineTimer() {
        if (this.engineTimer !== null) clearTimeout(this.engineTimer);
        this.engineTimer = null;
        this.engineTimerDueAt = null;
        this.engineDueAt = null;
    }

    private forgetQueuedTouches() {
        this.touchQueue = [];
        this.touchSendDueAt = null;
    }

    disconnectGame() {
        this.session.disconnectGame(
            (actions) => this.protocol.sendOutgoings(actions),
            (payload) => this.transport.send('game', payload)
        );
        assetManager.dispose();
        this.stopEngineTimer();
        this.forgetQueuedTouches();
        this.sensors.reset();
        this.schemes.reset();
        this.updateState({ activeGame: null, scheme: null, progress: 0 });
    }

    private teardownServer() {
        try {
            if (this.engine.started) {
                this.protocol.sendOutgoings(this.engine.peerGone('server'));
            }
        } catch (e) {
            log.warn('Could not retract the registry peer:', e);
        }
        this.registryHandshakeReceived = false;
        this.updateState({ connected: false, games: [], registryWaiting: false });
    }

    close() {
        this.closed = true;
        this.disconnectGame();
        this.teardownServer();
        this.transport.close();
    }

    private handleControlConfig(cfg: ControlConfigEvent) {
        const activeGame = this.session.getActiveGame();
        if (!activeGame) return;

        if (cfg.controlMode != null) {
            // startString is the keyboard's initial text; only Text mode sends it.
            this.updateState({ controlMode: cfg.controlMode, startString: cfg.startString ?? '' });
        }

        this.sensors.configure({
            orientationEnabled: cfg.orientationEnabled,
            orientationIntervalMs: cfg.orientationIntervalMs
        }, activeGame.device.deviceId);

        if (cfg.touchEnabled != null) {
            if (this.state.scheme) {
                this.updateState({ scheme: ControlScheme.create({ ...this.state.scheme, touchEnabled: cfg.touchEnabled }) });
            }
        }

        if (cfg.accelEnabled != null) {
            if (cfg.accelEnabled) {
                this.sensors.startAccel(activeGame.device.deviceId);
            } else {
                this.sensors.stopAccel();
            }
        }
        if (cfg.gyroEnabled != null) {
            if (cfg.gyroEnabled) {
                this.sensors.startGyro(activeGame.device.deviceId);
            } else {
                this.sensors.stopGyro();
            }
        }
        if (cfg.accelEnabled || cfg.gyroEnabled) {
            this.sensors.checkSensorsAfterDelay();
        }
    }

    private handleChunkComplete(ev: ChunkCompleteEvent) {
        const { scheme, initial } = this.schemes.offer(ev.setId, ev.blob);
        if (!scheme) return;
        this.engine.declareTouch(isTouchEnabled(scheme), Date.now());
        this.updateState({ scheme, progress: 1.0 });
        if (initial) {
            const activeGame = this.session.getActiveGame();
            if (isAccelerometerEnabled(scheme) && activeGame) {
                this.sensors.startAccel(activeGame.device.deviceId);
            }
            this.onSchemeParsed();
        }
    }

    private onSchemeParsed() {
        const activeGame = this.session.getActiveGame();
        if (activeGame) {
            const actions = this.engine.makeOnControlSchemeParsed(activeGame.device.deviceId);
            this.protocol.sendOutgoings(actions);
        }
    }

}

export const gameClient = new GameClient();
