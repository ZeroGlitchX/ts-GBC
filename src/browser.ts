import { Button, Gameboy, TARGET_FPS } from './gameboy.js';
import { Display, presets, type DisplayMode } from './display.js';
import { BrowserAudio } from './audio.js';
import { BrowserGamepads } from './gamepads.js';
import type { BatteryStore, CartridgeBattery } from './cartridge.js';

// Access localStorage lazily. Even reading window.localStorage can throw.
// Track reads separately so an inaccessible save is never overwritten.
export class BrowserBattery implements BatteryStore {
    private ramReadFailed = false;
    private clockReadFailed = false;

    constructor(private readonly storage: () => Pick<Storage, 'getItem' | 'setItem'>) {}

    load({ title, ram, rtc }: CartridgeBattery) {
        this.ramReadFailed = this.clockReadFailed = false;
        if (ram) {
            try {
                const data = this.storage().getItem(`gb_sram_${title}`);
                if (data) {
                    const bytes = atob(data);
                    for (let i = 0; i < bytes.length && i < ram.length; i++) ram[i] = bytes.charCodeAt(i);
                }
            } catch (error) {
                this.ramReadFailed = true;
                console.error('Failed to load battery save', error);
            }
        }
        if (!rtc) return;
        let state;
        try {
            state = this.storage().getItem(`gb_rtc_${title}`);
        } catch (error) {
            this.clockReadFailed = true;
            console.error('Failed to read cartridge clock', error);
            return;
        }
        try {
            if (state) rtc.restore(state);
        } catch (error) {
            console.error('Invalid cartridge clock', error);
        }
    }

    save(battery: CartridgeBattery) {
        const { title, ram, rtc } = battery;
        try {
            if (battery.ramDirty && ram) {
                if (this.ramReadFailed) return false;
                let data = '';
                for (let i = 0; i < ram.length; i += 8192) {
                    data += String.fromCharCode(...ram.subarray(i, i + 8192));
                }
                this.storage().setItem(`gb_sram_${title}`, btoa(data));
                battery.ramDirty = false;
            }
            if (rtc?.dirty) {
                if (this.clockReadFailed) return false;
                this.storage().setItem(`gb_rtc_${title}`, rtc.serialize());
                rtc.markSaved();
            }
            return true;
        } catch (error) {
            console.error('Failed to save battery', error);
            return false;
        }
    }
}

const frameTime = 1000 / TARGET_FPS;
const keys: Record<string, number> = {
    ArrowRight: Button.right, ArrowLeft: Button.left, ArrowUp: Button.up, ArrowDown: Button.down,
    KeyZ: Button.a, z: Button.a, Z: Button.a, KeyX: Button.b, x: Button.b, X: Button.b,
    Enter: Button.start, NumpadEnter: Button.start, Shift: Button.select,
    ShiftRight: Button.select, ShiftLeft: Button.select, Backspace: Button.select,
    37: Button.left, 38: Button.up, 39: Button.right, 40: Button.down,
    90: Button.a, 88: Button.b, 13: Button.start, 16: Button.select, 8: Button.select
};

// Binary slots live outside localStorage, leaving its small quota for battery
// saves. A write is successful only once its transaction has committed.
function accessSlot(db: IDBFactory, key: string, bytes?: Uint8Array) {
    return new Promise<Uint8Array | undefined>((resolve, reject) => {
        const open = db.open('ts-gbc', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('states');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const connection = open.result;
            try {
                const tx = connection.transaction('states', bytes ? 'readwrite' : 'readonly');
                const store = tx.objectStore('states');
                const request = bytes ? store.put(bytes, key) : store.get(key);
                tx.onabort = () => reject(tx.error);
                tx.oncomplete = () => resolve(bytes ? undefined : request.result);
            } catch (error) {
                reject(error);
            } finally {
                // Existing transactions finish before the connection closes.
                connection.close();
            }
        };
    });
}

export class BrowserHost {
    readonly machine: Gameboy;
    readonly gamepads: BrowserGamepads;
    readonly audio: BrowserAudio | undefined;
    readonly display: Display;
    onButtonsChanged?: (mask: number) => void;
    private readonly pointers = new Map<number, number>();
    private readonly heldKeys = new Map<string, number>();
    private padMask = 0;
    private preferenceKey: string | null = null;
    private mode: DisplayMode = 'color';
    private preset = 0;
    private quickState?: Uint8Array;
    private stateRequest = 0;
    private timer?: number;
    private deadline = 0;
    running = false;
    paused = false;

    constructor(canvas: HTMLCanvasElement, private readonly host: Window = window) {
        this.display = new Display(canvas);
        this.audio = BrowserAudio.create(host);
        this.machine = new Gameboy({
            hardware: 'cgb',
            audio: this.audio,
            battery: new BrowserBattery(() => host.localStorage)
        });
        this.gamepads = new BrowserGamepads(host, mask => {
            this.padMask = mask;
            this.updateInput();
        });
        const pressKey = (event: KeyboardEvent) => {
            const mask = keys[event.code] || keys[event.key] || keys[event.keyCode];
            if (!mask) return;
            event.preventDefault();
            this.heldKeys.set(event.code || event.key, mask);
            this.updateInput();
        };
        const releaseKey = (event: KeyboardEvent) => {
            if (!this.heldKeys.delete(event.code || event.key)) return;
            event.preventDefault();
            this.updateInput();
        };
        canvas.addEventListener('keydown', pressKey);
        canvas.addEventListener('keyup', releaseKey);
        // Let visitors try the keys at standby without capturing page controls.
        host.addEventListener('keydown', event => {
            if (!this.running && event.target === host.document?.body && !event.ctrlKey && !event.metaKey && !event.altKey) {
                pressKey(event);
            }
        });
        host.addEventListener('keyup', releaseKey);
        const release = () => this.releaseInput();
        canvas.addEventListener('blur', release);
        host.addEventListener('blur', release);
        host.addEventListener('pagehide', release);
        const save = () => this.machine.saveBattery();
        host.addEventListener('beforeunload', save);
        host.addEventListener('pagehide', save);
    }

    // Track each contact, including two fingers on the same button.
    setPointer(id: number, mask: number, moving = false) {
        // A neutral D-pad contact can slide back into play. A cancelled
        // contact must wait for another press, even if capture survived blur.
        if (moving && !this.pointers.has(id)) return;
        if (this.pointers.get(id) === mask) return;
        this.pointers.set(id, mask);
        this.updateInput();
    }

    releasePointer(id: number) {
        if (this.pointers.delete(id)) this.updateInput();
    }

    private releaseInput() {
        this.pointers.clear();
        this.heldKeys.clear();
        this.updateInput();
    }

    private updateInput() {
        let mask = this.padMask;
        for (const button of this.heldKeys.values()) mask |= button;
        for (const button of this.pointers.values()) mask |= button;
        if (mask === this.machine.buttons) return;
        this.machine.setButtons(mask);
        this.onButtonsChanged?.(mask);
    }

    get displayMode() { return this.mode; }
    get paletteIndex() { return this.preset; }

    setDisplay(mode: DisplayMode, preset = this.preset) {
        if (this.machine.isCgb() || !Number.isInteger(preset) || !presets[preset]) return;
        this.mode = mode;
        this.preset = preset;
        this.display.setPalette(mode, preset);
        this.display.redraw();
        this.saveDisplay();
    }

    private saveDisplay() {
        if (!this.preferenceKey) return;
        try {
            const { mode, preset } = this;
            this.host.localStorage.setItem(this.preferenceKey, JSON.stringify({ mode, preset }));
        } catch { /* The current session still uses the selected display. */ }
    }

    loadRom(bytes: ArrayBuffer | Uint8Array) {
        const first = !this.machine.cartridge;
        if (!this.machine.loadRom(bytes)) return false;
        this.stop();
        const cart = this.machine.cartridge;
        this.quickState = undefined;
        this.preferenceKey = cart?.compatibility ? 'gbc_display_' + cart.romHash : null;
        if (!first || !this.preferenceKey) {
            this.mode = 'color';
            this.preset = 0;
        }
        if (this.preferenceKey) {
            try {
                const saved = JSON.parse(this.host.localStorage.getItem(this.preferenceKey) ?? 'null');
                if (saved && ['color', 'olive', 'gray'].includes(saved.mode)
                    && Number.isInteger(saved.preset) && presets[saved.preset]) {
                    this.mode = saved.mode;
                    this.preset = saved.preset;
                } else if (first && (this.mode !== 'color' || this.preset !== 0)) {
                    // A standby preview becomes the first game's initial choice.
                    this.saveDisplay();
                }
            } catch { /* Malformed or unavailable preferences. */ }
        }
        this.display.setPalette(this.mode, this.preset);
        this.start();
        return true;
    }

    // Slot zero is the in-memory checkpoint. Numbered slots survive reloads.
    private slotKey(slot: number) {
        if (!Number.isInteger(slot) || slot < 1 || slot > 9) throw new Error('Invalid state slot');
        return this.machine.stateId + ':' + slot;
    }

    async saveState(slot = 0) {
        const data = this.machine.saveState();
        if (slot === 0) {
            this.quickState = data;
            return;
        }
        const key = this.slotKey(slot);
        try {
            await accessSlot(this.host.indexedDB, key, data);
        } catch {
            throw new Error('Could not save slot ' + slot + '. Check browser storage.');
        }
    }

    async loadState(slot = 0) {
        const request = ++this.stateRequest;
        let data = this.quickState;
        if (slot !== 0) {
            const key = this.slotKey(slot);
            try {
                data = await accessSlot(this.host.indexedDB, key);
            } catch {
                throw new Error('State storage unavailable');
            }
        }
        // The user may have reset, replaced the ROM or loaded another slot.
        if (request !== this.stateRequest) return false;
        if (data === undefined) throw new Error(slot ? 'Slot ' + slot + ' is empty' : 'No quick save yet');
        if (!(data instanceof Uint8Array)) throw new Error('Damaged save state');
        this.machine.loadState(data);
        const { ppu } = this.machine;
        this.display.present(ppu.getDisplayBuffer(), ppu.displayShades);
        if (this.running && !this.paused) {
            if (this.timer !== undefined) this.host.clearTimeout(this.timer);
            this.deadline = this.host.performance.now() + frameTime;
            this.timer = this.host.setTimeout(this.tick, frameTime);
        }
        return true;
    }

    eject() {
        if (!this.machine.eject()) return false;
        this.stop();
        this.quickState = undefined;
        this.preferenceKey = null;
        this.mode = 'color';
        this.preset = 0;
        this.display.setPalette(this.mode, this.preset);
        this.display.showStandby();
        return true;
    }

    reset() {
        if (!this.machine.cartridge) return;
        this.stop();
        this.machine.powerOn();
        this.start();
    }

    start() {
        if (this.running || !this.machine.cartridge) return;
        this.running = true;
        this.resume();
    }

    stop() {
        this.stateRequest++;
        this.cancelFrame();
        this.running = this.paused = false;
    }

    togglePause() {
        if (!this.running) return;
        if (this.paused) this.resume();
        else {
            this.paused = true;
            this.cancelFrame();
        }
    }

    private cancelFrame() {
        this.gamepads.release();
        this.releaseInput();
        if (this.timer !== undefined) this.host.clearTimeout(this.timer);
        this.timer = undefined;
        this.audio?.clear();
    }

    private resume() {
        this.paused = false;
        this.audio?.resume();
        this.deadline = this.host.performance.now();
        this.tick();
    }

    private readonly tick = () => {
        if (!this.running || this.paused) return;
        this.gamepads.poll();
        const frame = this.machine.runFrame();
        this.display.present(frame, this.machine.ppu.displayShades);

        // Preserve fractional milliseconds, but drop accumulated lag after a stall.
        const now = this.host.performance.now();
        this.deadline += frameTime;
        if (this.deadline < now - frameTime) this.deadline = now;
        this.timer = this.host.setTimeout(this.tick, Math.max(0, this.deadline - now));
    };
}
