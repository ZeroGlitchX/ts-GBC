import { Button } from './gameboy.js';
import { bindings, maskFor, readInputs } from './padBindings.js';

export type PadLayout = 'gameboy' | 'nes';

// Bit positions match P1's two four-button groups, in hardware order.
export const padButtons = Object.keys(Button) as (keyof typeof Button)[];

export function buttonMask(pad: Gamepad, layout: PadLayout, swapPrimary = false) {
    return maskFor(bindings(pad, "", layout === 'nes' || swapPrimary), readInputs(pad));
}

export class BrowserGamepads extends EventTarget {
    readonly devices = new Map<number, string>();
    active: number | null = null;
    layout: PadLayout = 'gameboy';
    swapPrimary = false;
    private mask = 0;
    // The handheld supplies the filtered mask while its setup UI owns the device.
    readConfigured?: () => number;

    constructor(private host: Window, private onInput: (mask: number) => void) {
        super();
        for (const pad of this.listPads()) {
            if (pad?.connected) this.connect(pad);
        }
        host.addEventListener('gamepadconnected', event => event.gamepad ? this.connect(event.gamepad) : this.sample());
        host.addEventListener('gamepaddisconnected', event => event.gamepad ? this.disconnect(event.gamepad.index) : this.sample());
    }

    private listPads(): (Gamepad | null)[] {
        try {
            return this.host.navigator?.getGamepads?.() ?? [];
        } catch {
            // An embedding page can disable the Gamepad API.
            return [];
        }
    }

    private connect(pad: Gamepad) {
        if (this.devices.get(pad.index) === pad.id) return;
        this.devices.set(pad.index, pad.id);
        if (this.active === null || this.active === pad.index) this.select(pad.index);
        else this.dispatchEvent(new Event('change'));
    }

    private disconnect(index: number) {
        if (!this.devices.delete(index)) return;
        if (this.active === index) this.select(this.devices.keys().next().value ?? null);
        else this.dispatchEvent(new Event('change'));
    }

    select(index: number | null) {
        if (index !== null && !this.devices.has(index)) return;
        this.applyMask(0);
        this.active = index;
        this.layout = 'gameboy';
        this.swapPrimary = false;
        if (index !== null) {
            // The reported 8BitDo mode sends A on 0 and B on 1. Other
            // modes can override that choice without affecting the NES layout.
            const id = this.devices.get(index) ?? '';
            this.swapPrimary = /8bitdo/i.test(id);
            try {
                if (this.host.localStorage.getItem(this.preferenceKey(index)) === 'nes') this.layout = 'nes';
                const swap = this.host.localStorage.getItem('gb_pad_swap_' + id);
                if (swap !== null) this.swapPrimary = swap === '1';
            } catch { /* Storage is optional. */ }
        }
        this.dispatchEvent(new Event('change'));
    }

    private preferenceKey(index: number) {
        return 'gb_pad_layout_' + this.devices.get(index);
    }

    setLayout(layout: PadLayout) {
        if (this.active === null) return;
        this.layout = layout;
        try {
            this.host.localStorage.setItem(this.preferenceKey(this.active), layout);
        } catch { /* Keep the selection for this session. */ }
        this.poll();
        this.dispatchEvent(new Event('change'));
    }

    setSwapPrimary(swap: boolean) {
        if (this.active === null || this.layout !== 'gameboy') return;
        this.swapPrimary = swap;
        try {
            this.host.localStorage.setItem('gb_pad_swap_' + this.devices.get(this.active), swap ? '1' : '0');
        } catch { /* Keep the selection for this session. */ }
        this.poll();
        this.dispatchEvent(new Event('change'));
    }

    sample() {
        const pads = this.listPads();
        for (const index of this.devices.keys()) {
            if (!pads[index]?.connected) this.disconnect(index);
        }
        for (const pad of pads) {
            if (pad?.connected) this.connect(pad);
        }
        return this.active === null ? null : pads[this.active] ?? null;
    }

    poll() {
        if (this.readConfigured) return this.applyMask(this.readConfigured());
        const pad = this.sample();
        this.applyMask(pad ? buttonMask(pad, this.layout, this.swapPrimary) : 0);
    }

    release() {
        this.applyMask(0);
    }

    private applyMask(mask: number) {
        if (mask !== this.mask) {
            this.mask = mask;
            this.onInput(mask);
        }
    }
}
