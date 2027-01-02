// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright(C) 2026 ddavef/KinteLiX retouched_web

import React, { useRef, useEffect, useState } from 'react';
import { DisplayObject } from './proto/scheme';
import { ControlOrientation, SamplingMode, getRotation, getSamplingMode, hasAssets } from './proto/schemeExtensions';
import { assetManager } from './assetManager';
import { computeDpadState, computeDpadDrag } from './controls/dpadUtils';
import { getBuiltInDpadFrame } from './controls/dpadSkin';
import { SliderControl } from './controls/sliderControl';
import type { RendererProps } from './rendererProps';

interface DpadLiveState {
    stateIndex: number;
    dragOffset: { x: number; y: number };
}

interface HitTarget {
    id: number;
    type: string;
    hitRect: { left: number; top: number; width: number; height: number };
    visualWidth: number;
    functionHandler?: string;
    obj: DisplayObject;
}

export const BmCanvasRenderer: React.FC<RendererProps> = ({
    scheme, width, height, onButtonPress, onDpadUpdate, onSliderUpdate,
    baseW, baseH, floatingDpadEnabled, preserveDpadDragEnabled, forceRotate, widescreenStretched, onTouchEvent,
}) => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const pointerPositions = useRef<Map<number, { x: number; y: number }>>(new Map());
    const currentlyPressedRef = useRef<Set<string>>(new Set());
    const currentlyPressedObjsRef = useRef<Set<DisplayObject>>(new Set());
    const hitTargetsRef = useRef<HitTarget[]>([]);
    const inverseRef = useRef<DOMMatrix | null>(null);
    const recalculateHitsRef = useRef<(() => void) | null>(null);

    const dpadStatesRef = useRef<Map<number, DpadLiveState>>(new Map());
    const dpadBoundsRef = useRef<Map<number, string>>(new Map());
    const lastDpadSentRef = useRef<Map<number, number>>(new Map());
    const slidersRef = useRef<Map<number, SliderControl>>(new Map());

    const [dpadTick, setDpadTick] = useState(0);

    const onButtonPressRef = useRef(onButtonPress);
    const onDpadUpdateRef = useRef(onDpadUpdate);
    const onSliderUpdateRef = useRef(onSliderUpdate);
    const floatingDpadRef = useRef(floatingDpadEnabled);
    const onTouchEventRef = useRef(onTouchEvent);
    useEffect(() => {
        onButtonPressRef.current = onButtonPress;
        onDpadUpdateRef.current = onDpadUpdate;
        onSliderUpdateRef.current = onSliderUpdate;
        floatingDpadRef.current = floatingDpadEnabled;
        onTouchEventRef.current = onTouchEvent;
    });

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const newBounds = new Map<number, string>();
        for (const obj of scheme.displayObjects || []) {
            if (obj.type === 'dpad') {
                const id = obj.id ?? 0;
                newBounds.set(id, `${(obj.left ?? 0) * baseW},${(obj.top ?? 0) * baseH},${(obj.width ?? 0) * baseW},${(obj.height ?? 0) * baseH}`);
            }
        }
        const prevBounds = dpadBoundsRef.current;
        dpadBoundsRef.current = newBounds;

        const states = dpadStatesRef.current;

        if (!preserveDpadDragEnabled) {
            for (const id of states.keys()) {
                if (!newBounds.has(id)) {
                    states.delete(id);
                }
            }
        }

        if (!preserveDpadDragEnabled) {
            for (const [id, bounds] of newBounds) {
                const existing = states.get(id);
                if (!existing) continue;
                if (prevBounds.get(id) !== bounds) {
                    states.delete(id);
                }
            }
        }

        const dpr = window.devicePixelRatio || 1;
        canvas.width = width * dpr;
        canvas.height = height * dpr;

        let bW = baseW;
        let bH = baseH;
        const rotation = getRotation(scheme);
        let rotated = false;
        if (rotation === ControlOrientation.Landscape && (bW < bH || forceRotate)) {
            rotated = true;
            if (bW < bH) {
                const t = bW; bW = bH; bH = t;
            }
        }

        const sliders = new Map<number, SliderControl>();
        for (const obj of scheme.displayObjects || []) {
            if (obj.type !== 'slider') continue;
            const slider = slidersRef.current.get(obj.id)
                ?? new SliderControl((...update) => onSliderUpdateRef.current(...update));
            slider.bind(obj, bW, bH);
            sliders.set(obj.id, slider);
        }
        for (const [id, slider] of slidersRef.current) {
            if (!sliders.has(id)) slider.release();
        }
        slidersRef.current = sliders;

        const scale = rotated
            ? Math.min(width / bH, height / bW)
            : Math.min(width / bW, height / bH);
        const offsetX = rotated
            ? (width - bH * scale) / 2
            : (width - bW * scale) / 2;
        const offsetY = rotated
            ? (height - bW * scale) / 2
            : (height - bH * scale) / 2;

        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.save();
        ctx.scale(dpr, dpr);

        if (rotated) {
            ctx.translate(offsetX + bH * scale, offsetY);
            ctx.rotate(Math.PI / 2);
            ctx.scale(scale, scale);
        } else {
            ctx.translate(offsetX, offsetY);
            ctx.scale(scale, scale);
        }

        inverseRef.current = ctx.getTransform().inverse();

        for (const obj of scheme.displayObjects || []) {
            if (obj.hidden) continue;
            const px = (obj.left ?? 0) * bW;
            const py = (obj.top ?? 0) * bH;
            const pw = (obj.width ?? 0) * bW;
            const ph = (obj.height ?? 0) * bH;

            if (obj.type === 'dpad') {
                drawDpad(ctx, obj, px, py, pw, ph, dpadStatesRef.current.get(obj.id ?? 0));
            } else if (obj.type === 'text') {
                drawText(ctx, obj, px, py, pw, ph, bH);
            } else if (obj.type === 'slider') {
                drawSlider(ctx, obj, sliders.get(obj.id));
            } else {
                const isPressed = currentlyPressedObjsRef.current.has(obj);
                const bmp = resolveBitmap(obj, isPressed ? 'down' : 'up') || resolveBitmap(obj, 'up');
                if (bmp) {
                    ctx.imageSmoothingEnabled = getSamplingMode(obj) === SamplingMode.Bilinear;
                    if (widescreenStretched && (obj.width ?? 0) > 0.95) {
                        drawSliced(ctx, bmp, px, py, pw, ph);
                    } else {
                        ctx.drawImage(bmp, px, py, pw, ph);
                    }
                }
            }
        }
        ctx.restore();

        const targets: HitTarget[] = [];
        for (const obj of scheme.displayObjects || []) {
            if (obj.hidden) continue;
            if (obj.type !== 'button' && obj.type !== 'dpad') continue;
            if (obj.type === 'button' && !obj.functionHandler) continue;
            let hx = (obj.left ?? 0) * bW, hy = (obj.top ?? 0) * bH;
            let hw = (obj.width ?? 0) * bW, hh = (obj.height ?? 0) * bH;
            if (obj.hasHitRect) {
                hx = (obj.hitLeft ?? obj.left ?? 0) * bW;
                hy = (obj.hitTop ?? obj.top ?? 0) * bH;
                hw = (obj.hitWidth ?? obj.width ?? 0) * bW;
                hh = (obj.hitHeight ?? obj.height ?? 0) * bH;
            }
            targets.push({
                id: obj.id ?? 0, type: obj.type ?? '',
                hitRect: { left: hx, top: hy, width: hw, height: hh },
                visualWidth: (obj.width ?? 0) * bW,
                functionHandler: obj.functionHandler, obj,
            });
        }
        hitTargetsRef.current = targets.reverse();
        if (pointerPositions.current.size > 0) {
            recalculateHitsRef.current?.();
        }
    }, [scheme, width, height, baseW, baseH, preserveDpadDragEnabled, forceRotate, widescreenStretched, dpadTick]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;

        const toDesign = (cx: number, cy: number) => {
            const rect = canvas.getBoundingClientRect();
            const dpr = window.devicePixelRatio || 1;
            const inv = inverseRef.current;
            if (inv) {
                const pt = inv.transformPoint(new DOMPoint((cx - rect.left) * dpr, (cy - rect.top) * dpr));
                return { x: pt.x, y: pt.y };
            }
            return { x: cx - rect.left, y: cy - rect.top };
        };

        const sendDpadDirection = (dpadId: number, stateIndex: number) => {
            const prevSent = lastDpadSentRef.current.get(dpadId) ?? 4;
            if (stateIndex !== prevSent) {
                lastDpadSentRef.current.set(dpadId, stateIndex);
                const nx = (stateIndex % 3) - 1;
                const ny = Math.floor(stateIndex / 3) - 1;
                onDpadUpdateRef.current(nx, ny);
            }
        };

        const recalculateHits = () => {
            const currentHits = new Set<string>();
            const currentHitObjs = new Set<DisplayObject>();

            for (const t of hitTargetsRef.current) {
                if (!t.functionHandler) continue;
                for (const [, pos] of pointerPositions.current.entries()) {
                    if (pos.x >= t.hitRect.left && pos.x < t.hitRect.left + t.hitRect.width &&
                        pos.y >= t.hitRect.top && pos.y < t.hitRect.top + t.hitRect.height) {
                        currentHits.add(t.functionHandler);
                        currentHitObjs.add(t.obj);
                        break;
                    }
                }
            }

            for (const h of currentHits) {
                if (!currentlyPressedRef.current.has(h)) {
                    currentlyPressedRef.current.add(h);
                    onButtonPressRef.current(h, true);
                }
            }
            for (const h of currentlyPressedRef.current) {
                if (!currentHits.has(h)) {
                    currentlyPressedRef.current.delete(h);
                    onButtonPressRef.current(h, false);
                }
            }

            let visualChanged = false;
            if (currentHitObjs.size !== currentlyPressedObjsRef.current.size) {
                visualChanged = true;
            } else {
                for (const o of currentHitObjs) {
                    if (!currentlyPressedObjsRef.current.has(o)) { visualChanged = true; break; }
                }
            }
            if (visualChanged) {
                currentlyPressedObjsRef.current = currentHitObjs;
                setDpadTick(t => t + 1);
            }

            let dpadChanged = false;
            for (const target of hitTargetsRef.current) {
                if (target.type !== 'dpad') continue;
                const dpadId = target.id;

                let activePos: { x: number; y: number } | null = null;
                for (const [, pos] of pointerPositions.current.entries()) {
                    if (pos.x >= target.hitRect.left && pos.x < target.hitRect.left + target.hitRect.width &&
                        pos.y >= target.hitRect.top && pos.y < target.hitRect.top + target.hitRect.height) {
                        activePos = pos;
                        break;
                    }
                }

                if (!activePos) {
                    const ds = dpadStatesRef.current.get(dpadId);
                    if (ds?.stateIndex !== 4) {
                        dpadStatesRef.current.set(dpadId, { stateIndex: 4, dragOffset: ds?.dragOffset ?? { x: 0, y: 0 } });
                        sendDpadDirection(dpadId, 4);
                        dpadChanged = true;
                    }
                    continue;
                }

                const cx = target.hitRect.left + target.hitRect.width / 2;
                const cy = target.hitRect.top + target.hitRect.height / 2;
                const ds = dpadStatesRef.current.get(dpadId);
                const dx = ds?.dragOffset?.x ?? 0;
                const dy = ds?.dragOffset?.y ?? 0;
                const aspectYScale = baseH > 0 ? baseW / baseH : 1.0;
                const state = computeDpadState(activePos.x, activePos.y, cx + dx, cy + dy, target.visualWidth, target.obj.deadzone ?? 0.25, target.obj.radial ?? true, aspectYScale);
                const drag = floatingDpadRef.current
                    ? computeDpadDrag(activePos.x, activePos.y, cx, cy, dx, dy, target.visualWidth, target.hitRect, aspectYScale)
                    : { x: 0, y: 0 };

                dpadStatesRef.current.set(dpadId, { stateIndex: state, dragOffset: drag });
                sendDpadDirection(dpadId, state);
                dpadChanged = true;
            }

            const slidersChanged = SliderControl.dispatch(slidersRef.current.values(), pointerPositions.current);
            if (dpadChanged || slidersChanged) setDpadTick(t => t + 1);
        };
        recalculateHitsRef.current = recalculateHits;

        const emitTouch = (id: number, x: number, y: number, state: number) => {
            onTouchEventRef.current?.({ id, x, y, state });
        };

        const onDown = (e: PointerEvent) => {
            e.preventDefault();
            const local = toDesign(e.clientX, e.clientY);
            pointerPositions.current.set(e.pointerId, local);
            recalculateHits();
            emitTouch(e.pointerId, local.x, local.y, 1);
        };

        const onMove = (e: PointerEvent) => {
            if (!pointerPositions.current.has(e.pointerId)) return;

            const rect = canvas.getBoundingClientRect();
            if (e.clientX < rect.left || e.clientX > rect.right ||
                e.clientY < rect.top || e.clientY > rect.bottom) {
                onUp(e);
                return;
            }

            const local = toDesign(e.clientX, e.clientY);
            pointerPositions.current.set(e.pointerId, local);
            recalculateHits();
            emitTouch(e.pointerId, local.x, local.y, 2);
        };

        const onUp = (e: PointerEvent) => {
            const local = toDesign(e.clientX, e.clientY);
            pointerPositions.current.delete(e.pointerId);
            recalculateHits();
            emitTouch(e.pointerId, local.x, local.y, 4);
        };

        // A gesture the browser took away is not a release, and a game that
        // acts on release must not act on it.
        const onCancel = (e: PointerEvent) => {
            const local = toDesign(e.clientX, e.clientY);
            pointerPositions.current.delete(e.pointerId);
            recalculateHits();
            emitTouch(e.pointerId, local.x, local.y, 5);
        };

        const noCtx = (e: Event) => e.preventDefault();

        canvas.addEventListener('pointerdown', onDown, { passive: false });
        canvas.addEventListener('pointermove', onMove, { passive: false });
        canvas.addEventListener('pointerup', onUp);
        canvas.addEventListener('pointercancel', onCancel);
        canvas.addEventListener('contextmenu', noCtx);
        canvas.addEventListener('touchstart', noCtx, { passive: false });
        canvas.addEventListener('touchmove', noCtx, { passive: false });

        return () => {
            canvas.removeEventListener('pointerdown', onDown);
            canvas.removeEventListener('pointermove', onMove);
            canvas.removeEventListener('pointerup', onUp);
            canvas.removeEventListener('pointercancel', onCancel);
            canvas.removeEventListener('contextmenu', noCtx);
            canvas.removeEventListener('touchstart', noCtx);
            canvas.removeEventListener('touchmove', noCtx);
            recalculateHitsRef.current = null;
        };
    }, []);

    return (
        <canvas
            ref={canvasRef}
            style={{ width: '100%', height: '100%', touchAction: 'none', display: 'block' }}
        />
    );
};

function resolveBitmap(obj: DisplayObject, suffix: string): ImageBitmap | undefined {
    const asset = (obj.assets || []).find(a => a.name === suffix);
    return asset ? assetManager.getBitmap(asset.resourceRef ?? -1) : undefined;
}

function drawDpad(
    ctx: CanvasRenderingContext2D, obj: DisplayObject,
    x: number, y: number, w: number, h: number,
    state: DpadLiveState | undefined,
) {
    const suffixes = ['left_up', 'up', 'right_up', 'left', 'inactive', 'right', 'left_down', 'down', 'right_down'];
    const suffix = suffixes[state?.stateIndex ?? 4] || 'inactive';
    // A d-pad that ships no assets of its own falls back to the built-in skin.
    const bmp = hasAssets(obj) ? resolveBitmap(obj, suffix) : getBuiltInDpadFrame(suffix);
    if (bmp) {
        ctx.imageSmoothingEnabled = getSamplingMode(obj) === SamplingMode.Bilinear;
        ctx.drawImage(bmp, x + (state?.dragOffset?.x ?? 0), y + (state?.dragOffset?.y ?? 0), w, h);
    }
}

function drawSlider(ctx: CanvasRenderingContext2D, obj: DisplayObject, slider: SliderControl | undefined) {
    if (!slider) return;
    ctx.imageSmoothingEnabled = getSamplingMode(obj) === SamplingMode.Bilinear;
    const held = slider.pressed ? resolveBitmap(obj, 'down') : undefined;
    for (const [bmp, rect] of [
        [resolveBitmap(obj, 'background'), slider.track],
        [held ?? resolveBitmap(obj, 'up'), slider.handle],
    ] as const) {
        if (bmp) ctx.drawImage(bmp, rect.left, rect.top, rect.width, rect.height);
    }
}

function drawText(
    ctx: CanvasRenderingContext2D, obj: DisplayObject,
    x: number, y: number, _w: number, h: number, designH: number,
) {
    const fontSize = (obj.textSize ?? 0) * designH;
    if (fontSize <= 0) return;
    ctx.font = `${fontSize}px sans-serif`;
    ctx.fillStyle = obj.color !== undefined
        ? `rgba(${(obj.color >>> 16) & 0xFF}, ${(obj.color >>> 8) & 0xFF}, ` +
        `${obj.color & 0xFF}, ${((obj.color >>> 24) & 0xFF) / 255})`
        : '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(obj.text || '', x, y + h);
}

function drawSliced(
    ctx: CanvasRenderingContext2D, bmp: ImageBitmap,
    x: number, y: number, w: number, h: number,
) {
    const srcW = bmp.width;
    const srcH = bmp.height;
    const srcX1 = srcW * 0.45;
    const srcX2 = srcW * 0.55;

    const scaleY = h / srcH;
    const dstX1 = srcX1 * scaleY;
    const rightPanelW = (srcW - srcX2) * scaleY;
    const dstX2 = w - rightPanelW;

    ctx.drawImage(bmp, 0, 0, srcX1, srcH, x, y, dstX1, h);
    ctx.drawImage(bmp, srcX1, 0, srcX2 - srcX1, srcH,
        x + dstX1 - 0.5, y, dstX2 - dstX1 + 1, h);
    ctx.drawImage(bmp, srcX2, 0, srcW - srcX2, srcH, x + dstX2, y, rightPanelW, h);
}
