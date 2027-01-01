// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright(C) 2026 ddavef/KinteLiX retouched_web

import { ControlScheme } from '../../bmrender/proto/scheme';
import type { BmEngine } from '../../bmEngine';
import { SchemeAssembler } from '../../wasm/bronze_monkey';

export class SchemeService {
    private engine: BmEngine;
    private assembler: SchemeAssembler | null = null;

    constructor(engine: BmEngine) {
        this.engine = engine;
    }

    private get(): SchemeAssembler {
        return (this.assembler ??= new SchemeAssembler());
    }

    offer(setId: string, blob: Uint8Array): { scheme: ControlScheme | null, initial: boolean } {
        const assembler = this.get();
        const result = this.engine.guard(() => assembler.offer(setId, blob));
        if (result.type === 'Updated') {
            return { scheme: ControlScheme.decode(result.scheme), initial: result.initial };
        }
        return { scheme: null, initial: false };
    }

    reset() {
        this.assembler = null;
    }
}
