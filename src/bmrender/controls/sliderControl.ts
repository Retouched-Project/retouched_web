// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright(C) 2026 ddavef/KinteLiX retouched_web

import type { DisplayObject } from '../proto/scheme';
import type { Rect } from '../proto/schemeExtensions';

interface Point {
    x: number;
    y: number;
}

export type SliderListener = (sliderId: number, value: number, pressed: boolean) => void;

/// One slider, from the scheme that first shows it until one leaves it out.
export class SliderControl {
    pressed = false;
    track: Rect = { left: 0, top: 0, width: 0, height: 0 };
    handle: Rect = { left: 0, top: 0, width: 0, height: 0 };

    /// The box around the track and the handle, both of which can be grabbed.
    private bounds: Rect = { left: 0, top: 0, width: 0, height: 0 };
    private readonly onUpdate: SliderListener;
    private disabled = false;
    private horizontal = false;
    private sliderId = 0;
    private value = 0;
    private schemeValue = 0;
    private pointer: number | null = null;
    private pressedBefore = false;
    private valueBefore = 0;

    constructor(onUpdate: SliderListener) {
        this.onUpdate = onUpdate;
    }

    bind(obj: DisplayObject, baseW: number, baseH: number) {
        this.track = {
            left: obj.left * baseW,
            top: obj.top * baseH,
            width: obj.width * baseW,
            height: obj.height * baseH,
        };
        this.disabled = obj.hidden;
        // Ahead of the id on purpose. Every controller reports the value a new
        // slider starts at under id 0, so that is what a game gets to see.
        this.setSchemeValue(obj.value);
        this.sliderId = obj.sliderId;
        this.horizontal = obj.horizontal;
        this.handle = { ...this.handle, width: obj.handleWidth * baseW, height: obj.handleHeight * baseH };
        this.layoutHandle();
    }

    /// Lets go of a slider that a scheme left out.
    release() {
        if (!this.pressed) return;
        this.pressed = false;
        this.send();
    }

    /// Hands every finger to a slider. One that is under a finger and not yet
    /// its own comes first, so a finger dragged onto another slider takes it.
    /// Returns whether anything has to be drawn again.
    static dispatch(sliders: Iterable<SliderControl>, pointers: Map<number, Point>): boolean {
        const all = [...sliders];
        for (const slider of all) slider.beginFrame();
        for (const [id, point] of pointers) {
            const enabled = all.filter(slider => !slider.disabled);
            if (!enabled.some(slider => slider.pointer !== id && slider.take(id, point))) {
                enabled.some(slider => slider.take(id, point));
            }
        }
        return all.filter(slider => slider.finishFrame()).length > 0;
    }

    /// Only a value other than the last one a scheme gave moves the handle,
    /// wherever the player has moved it since.
    private setSchemeValue(value: number) {
        if (value === this.schemeValue) return;
        this.schemeValue = value;
        this.value = value;
        this.send();
    }

    private beginFrame() {
        this.pressedBefore = this.pressed;
        this.valueBefore = this.value;
        this.pressed = false;
    }

    /// A finger keeps the slider it holds when it slides off it.
    private take(id: number, point: Point): boolean {
        const holds = id === this.pointer && !this.pressed;
        if (!holds && !contains(this.bounds, point)) return false;
        this.pressed = true;
        this.pointer = id;
        this.follow(point);
        return true;
    }

    private finishFrame(): boolean {
        if (!this.pressed) this.pointer = null;
        const moved = this.value !== this.valueBefore;
        if (moved) this.layoutHandle();
        if (!moved && this.pressed === this.pressedBefore) return false;
        this.send();
        return true;
    }

    private follow(point: Point) {
        const { track, handle } = this;
        const [start, travel, size] = this.horizontal
            ? [point.x - track.left, track.width - handle.width, handle.width]
            : [point.y - track.top, track.height - handle.height, handle.height];
        // A handle as long as its track has nowhere to go.
        if (!(travel > 0)) return;
        this.value = Math.min(1, Math.max(0, (start - size / 2) / travel));
    }

    private layoutHandle() {
        const { track, handle, value } = this;
        const [alongX, alongY] = this.horizontal ? [value, 0.5] : [0.5, value];
        this.handle = {
            ...handle,
            left: track.left + (track.width - handle.width) * alongX,
            top: track.top + (track.height - handle.height) * alongY,
        };
        this.bounds = around(track, this.handle);
    }

    private send() {
        this.onUpdate(this.sliderId, this.value, this.pressed);
    }
}

function around(a: Rect, b: Rect): Rect {
    const left = Math.min(a.left, b.left);
    const top = Math.min(a.top, b.top);
    return {
        left,
        top,
        width: Math.max(a.left + a.width, b.left + b.width) - left,
        height: Math.max(a.top + a.height, b.top + b.height) - top,
    };
}

function contains(rect: Rect, point: Point): boolean {
    return point.x >= rect.left && point.x < rect.left + rect.width &&
        point.y >= rect.top && point.y < rect.top + rect.height;
}
