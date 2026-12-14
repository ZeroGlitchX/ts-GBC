import { BrowserHost } from './browser.js';
import { presets } from './display.js';
import { Button } from './gameboy.js';
import { buttonMask, padButtons } from './gamepads.js';
import { MapperType } from './mappers/mapperTypes.js';

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
    const node = document.querySelector<T>(selector);
    if (!node) throw new Error(`Missing element ${selector}`);
    return node;
}

class EmulatorUI {
    private readonly canvas = element<HTMLCanvasElement>('#gameboy-canvas');
    private readonly host = new BrowserHost(this.canvas);
    private readonly pause = element<HTMLButtonElement>('#pause-btn');
    private readonly reset = element<HTMLButtonElement>('#reset-btn');
    private readonly eject = element<HTMLButtonElement>('#eject');
    private readonly status = element('#info-status');
    private readonly debug = element('#debug-toggle');
    private readonly overlay = element('#joypad-debug');
    private readonly slot = element<HTMLSelectElement>('#save-slot');
    private readonly save = element<HTMLButtonElement>('#btn-save');
    private readonly restore = element<HTMLButtonElement>('#btn-load');
    private readonly feedback = element('#state-message');
    private readonly shortcuts = this.feedback.textContent;
    private stateAction = 0;
    private debugFrame = 0;
    private loadRequest = 0;

    constructor() {
        this.setupTheme();
        this.canvas.addEventListener('blur', () => this.canvas.classList.remove('play-focus'));
        this.setupButtons();
        this.setupPalette();
        this.setupFilters();
        this.setupVolume();
        this.setupStates();
        this.setupGamepads();

        const input = element<HTMLInputElement>('#rom-file');
        for (const selector of ['#load-rom', '#open-screen']) {
            element(selector).addEventListener('click', () => input.click());
        }
        input.addEventListener('change', () => {
            const file = input.files?.[0];
            input.value = '';
            if (file) void this.load(file);
        });

        const bezel = element('.screen-bezel');
        bezel.addEventListener('dragover', event => {
            event.preventDefault();
            bezel.classList.add('drag-over');
        });
        bezel.addEventListener('dragleave', () => bezel.classList.remove('drag-over'));
        bezel.addEventListener('drop', event => {
            event.preventDefault();
            bezel.classList.remove('drag-over');
            const file = event.dataTransfer?.files[0];
            if (!file) return;
            if (/\.(gb|gbc|gbx|gbs)$/i.test(file.name)) void this.load(file);
            else this.setStatus('Invalid file type', true);
        });

        this.eject.addEventListener('click', () => {
            this.loadRequest++;
            if (!this.host.eject()) {
                this.setStatus('Could not save the current cartridge. Eject cancelled.', true);
                return;
            }
            this.eject.hidden = this.pause.disabled = this.reset.disabled = true;
            element('#open-screen').hidden = element('#hint').hidden = false;
            element('#metadata').hidden = true;
            const title = element('#info-title');
            title.textContent = 'No ROM loaded';
            title.removeAttribute('title');
            element('#info-mode').textContent = element('#info-type').textContent = '';
            this.slot.value = '1';
            this.clearStateMessage();
            this.updatePalette();
            this.updatePlayback();
            element('#load-rom').focus({ preventScroll: true });
        });
        this.pause.addEventListener('click', () => {
            this.host.togglePause();
            this.updatePlayback();
        });
        this.reset.addEventListener('click', () => {
            this.host.reset();
            this.clearStateMessage();
            this.updatePlayback();
        });
        this.debug.addEventListener('click', () => {
            const enabled = !this.overlay.classList.toggle('hidden');
            this.debug.setAttribute('aria-pressed', String(enabled));
            this.debug.classList.toggle('active', enabled);
            if (enabled) this.debugTick();
            else cancelAnimationFrame(this.debugFrame);
            this.focusGame();
        });
    }

    private focusCanvas() {
        this.canvas.classList.add('play-focus');
        this.canvas.focus({ preventScroll: true });
    }

    private focusGame() {
        if (this.host.running && !this.host.paused) this.focusCanvas();
    }

    private setStatus(text: string, error = false) {
        this.status.textContent = text;
        this.status.classList.toggle('error', error);
    }

    private updatePlayback() {
        const paused = this.host.paused;
        element('#pause-btn span').textContent = paused ? 'Resume' : 'Pause';
        element('#pause-btn path').setAttribute('d', paused ? 'M7 5l11 7-11 7z' : 'M8 5v14M16 5v14');
        const state = !this.host.running ? 'idle' : paused ? 'paused' : 'running';
        this.setStatus(state[0].toUpperCase() + state.slice(1));
        element('.station').dataset.state = state;
        this.focusGame();
        if (state === 'running') element('.handheld').scrollIntoView({ block: 'nearest' });
    }

    private setupTheme() {
        const button = element<HTMLButtonElement>('#theme-toggle');
        const themeColor = element<HTMLMetaElement>('meta[name="theme-color"]');
        function apply(dark: boolean) {
            document.documentElement.dataset.theme = dark ? 'dark' : 'light';
            button.setAttribute('aria-pressed', String(dark));
            button.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
            themeColor.content = dark ? '#22242c' : '#e5e6ea';
        }
        try { apply(localStorage.getItem('gb_theme') === 'dark'); } catch { /* Keep the page default. */ }
        button.addEventListener('click', event => {
            const dark = document.documentElement.dataset.theme !== 'dark';
            apply(dark);
            try { localStorage.setItem('gb_theme', dark ? 'dark' : 'light'); } catch { /* Session only. */ }
            if (event.detail) this.focusGame();
        });
    }

    private setupFilters() {
        const lcd = element('.lcd');
        const filters = document.querySelectorAll<HTMLButtonElement>('[data-mode]');
        filters.forEach(button => button.addEventListener('click', event => {
            lcd.dataset.display = button.dataset.mode;
            filters.forEach(option => option.setAttribute('aria-pressed', String(option === button)));
            if (event.detail) this.focusGame();
        }));
    }

    private setupPalette() {
        this.host.display.redraw();
        const palette = element<HTMLSelectElement>('#color-palette');
        presets.forEach((name, index) => palette.add(new Option(name, String(index))));
        const change = () => {
            this.updatePalette();
            this.focusGame();
        };
        for (const mode of ['color', 'olive', 'gray'] as const) {
            element('#' + mode).addEventListener('click', () => {
                this.host.setDisplay(mode);
                change();
            });
        }
        palette.addEventListener('change', () => {
            this.host.setDisplay('color', Number(palette.value));
            change();
        });
        this.updatePalette();
    }

    private updatePalette() {
        const native = this.host.machine.isCgb();
        element('.palette').hidden = native;
        element('#native-color').hidden = !native;
        element('#palette-row').hidden = native || this.host.displayMode !== 'color';
        for (const mode of ['color', 'olive', 'gray']) {
            element('#' + mode).setAttribute('aria-pressed', String(this.host.displayMode === mode));
        }
        element<HTMLSelectElement>('#color-palette').value = String(this.host.paletteIndex);
    }

    private setupButtons() {
        const pad = element('.dpad');
        const buttons = padButtons.map(name => ({
            node: element<HTMLButtonElement>(`[data-key="${name}"]`),
            key: element(`kbd[data-control="${name}"]`),
            mask: Button[name]
        }));
        this.host.onButtonsChanged = pressed => {
            if (pressed && document.activeElement === this.canvas) this.canvas.classList.add('play-focus');
            for (const { node, key, mask } of buttons) {
                const held = !!(pressed & mask);
                node.setAttribute('aria-pressed', String(held));
                key.classList.toggle('held', held);
            }
        };
        this.host.onButtonsChanged(0);

        const release = (event: PointerEvent) => this.host.releasePointer(event.pointerId);
        const bind = (node: HTMLElement, read: (event: PointerEvent) => number) => {
            node.addEventListener('pointerdown', event => {
                if (event.button !== 0) return;
                event.preventDefault();
                this.focusCanvas();
                node.setPointerCapture(event.pointerId);
                this.host.setPointer(event.pointerId, read(event));
            });
            node.addEventListener('pointerup', release);
            node.addEventListener('pointercancel', release);
            node.addEventListener('lostpointercapture', release);
            node.addEventListener('contextmenu', event => event.preventDefault());
        };

        // Capture the whole pad so one thumb can roll through diagonals.
        const direction = (event: PointerEvent) => {
            const box = pad.getBoundingClientRect();
            const x = (event.clientX - box.left) / box.width - 0.5;
            const y = (event.clientY - box.top) / box.height - 0.5;
            const radius = Math.max(Math.abs(x), Math.abs(y));
            if (radius < 0.09 || radius > 0.62) return 0;
            const horizontal = Math.abs(x) > radius * 0.45 ? (x < 0 ? Button.left : Button.right) : 0;
            const vertical = Math.abs(y) > radius * 0.45 ? (y < 0 ? Button.up : Button.down) : 0;
            return horizontal | vertical;
        };
        bind(pad, direction);
        pad.addEventListener('pointermove', event => {
            if (pad.hasPointerCapture(event.pointerId) && event.buttons) {
                this.host.setPointer(event.pointerId, direction(event), true);
            }
        });
        for (const { node, mask } of buttons) {
            if (!pad.contains(node)) bind(node, () => mask);
            // Native controls remain playable by tabbing to them.
            const activate = (event: KeyboardEvent) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                if (event.type === 'keydown') this.host.setPointer(-mask, mask);
                else this.host.releasePointer(-mask);
            };
            node.addEventListener('keydown', activate);
            node.addEventListener('keyup', activate);
            node.addEventListener('blur', () => this.host.releasePointer(-mask));
        }
    }

    private setupStates() {
        for (let n = 1; n <= 9; n++) this.slot.add(new Option('Slot ' + n, String(n)));
        this.slot.add(new Option('Quick', '0'));
        this.save.addEventListener('click', () => void this.useState(true, Number(this.slot.value)));
        this.restore.addEventListener('click', () => void this.useState(false, Number(this.slot.value)));
        this.slot.addEventListener('change', () => this.clearStateMessage());

        document.addEventListener('keydown', event => {
            if (!this.host.running || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
            const quick = event.code === 'F5' || event.code === 'F8';
            if (!quick && (!/^Digit[1-9]$/.test(event.code) ||
                (event.target instanceof HTMLElement && event.target.matches('input, select, textarea, [contenteditable]')))) return;
            event.preventDefault();
            if (event.repeat || this.save.disabled) return;
            const slot = quick ? 0 : Number(event.code.slice(-1));
            if (!quick) this.slot.value = String(slot);
            void this.useState(quick ? event.code === 'F5' : event.shiftKey, slot);
        });
    }

    private clearStateMessage() {
        this.stateAction++;
        this.slot.disabled = this.save.disabled = this.restore.disabled = !this.host.running;
        this.feedback.textContent = this.shortcuts;
        this.feedback.classList.remove('error');
    }

    private async useState(save: boolean, slot: number) {
        const action = ++this.stateAction;
        this.slot.disabled = this.save.disabled = this.restore.disabled = true;
        this.feedback.classList.remove('error');
        this.feedback.textContent = save ? 'Saving…' : 'Loading…';
        try {
            if (save) await this.host.saveState(slot);
            else if (!await this.host.loadState(slot)) return;
            if (action !== this.stateAction) return;
            const name = slot ? 'Slot ' + slot : 'Quick state';
            this.feedback.textContent = name + (save ? ' saved' : ' loaded');
            this.focusGame();
        } catch (error) {
            if (action !== this.stateAction) return;
            this.feedback.classList.add('error');
            this.feedback.textContent = error instanceof Error ? error.message : 'State unavailable';
        } finally {
            if (action === this.stateAction) {
                this.slot.disabled = this.save.disabled = this.restore.disabled = false;
                window.setTimeout(() => {
                    if (action === this.stateAction) this.clearStateMessage();
                }, 3500);
            }
        }
    }

    private setupVolume() {
        const { audio } = this.host;
        const slider = element<HTMLInputElement>('#volume');
        const output = element<HTMLOutputElement>('#volume-level');
        const mute = element<HTMLButtonElement>('#mute');
        let muted = false;
        if (!audio) {
            mute.disabled = slider.disabled = true;
            output.value = 'Off';
            return;
        }
        try {
            const saved = localStorage.getItem('gb_volume');
            if (saved !== null) slider.value = saved;
        } catch { /* Storage is optional. */ }
        const update = () => {
            audio.setVolume(muted ? 0 : slider.valueAsNumber / 100);
            const percent = slider.value + '%';
            output.value = muted ? 'Off' : percent;
            slider.style.setProperty('--level', percent);
            mute.setAttribute('aria-pressed', String(muted));
            mute.title = muted ? 'Unmute audio' : 'Mute audio';
        };
        update();
        mute.addEventListener('click', event => {
            muted = !muted;
            update();
            if (event.detail) this.focusGame();
        });
        slider.addEventListener('input', () => {
            muted = false;
            update();
        });
        slider.addEventListener('change', () => {
            try { localStorage.setItem('gb_volume', slider.value); } catch { /* Session only. */ }
        });
        slider.addEventListener('pointerup', () => this.focusGame());
    }

    private setupGamepads() {
        const pads = this.host.gamepads;
        const device = element<HTMLSelectElement>('#gamepad-device');
        const layout = element<HTMLSelectElement>('#gamepad-layout');
        const swap = element<HTMLInputElement>('#swap-primary');
        const refresh = () => {
            device.replaceChildren();
            for (const [index, name] of pads.devices) {
                const slot = `Gamepad ${index + 1}`;
                const label = name && pads.devices.size > 1 ? `${slot} · ${name}` : name || slot;
                device.add(new Option(label, String(index)));
            }
            if (pads.active === null) device.add(new Option('Not connected', ''));
            else device.value = String(pads.active);
            device.disabled = pads.devices.size < 2;
            element('#layout-row').hidden = pads.active === null;
            element('#swap-row').hidden = pads.active === null || pads.layout !== 'gameboy';
            swap.checked = pads.swapPrimary;
            layout.value = pads.layout;
        };
        device.addEventListener('change', () => {
            pads.select(Number(device.value));
            this.focusGame();
        });
        layout.addEventListener('change', () => {
            pads.setLayout(layout.value === 'nes' ? 'nes' : 'gameboy');
            this.focusGame();
        });
        swap.addEventListener('change', () => {
            pads.setSwapPrimary(swap.checked);
            this.focusGame();
        });
        pads.addEventListener('change', refresh);
        refresh();
    }

    private async load(file: File) {
        const request = ++this.loadRequest;
        this.setStatus('Loading…');
        try {
            const bytes = await file.arrayBuffer();
            if (request !== this.loadRequest) return;
            const { machine } = this.host;
            if (!this.host.loadRom(bytes) || !machine.cartridge) {
                this.setStatus(machine.lastLoadError ?? 'Failed to load ROM', true);
                return;
            }
            const { header, mapperType, unsupportedMapperId, isM161 } = machine.cartridge;
            if (unsupportedMapperId) console.warn('Unsupported GBX mapper, using header mapping', unsupportedMapperId);
            if (mapperType === MapperType.Unknown) console.warn('Unknown mapper, using generic banking');
            if (isM161) console.warn('M161 mapper detected (TETRIS SET). Using MBC1 mapping.');
            element('#open-screen').hidden = true;
            element('#hint').hidden = true;
            element('#metadata').hidden = false;
            this.updatePalette();
            const title = element('#info-title');
            title.textContent = title.title = header.title || 'Unknown';
            element('#info-type').textContent = header.getCartTypeName();
            element('#info-mode').textContent = header.isCgbExclusive() ? 'GBC only' : machine.isCgb() ? 'GB + GBC' : 'Game Boy';
            this.eject.hidden = this.pause.disabled = this.reset.disabled = false;
            this.slot.value = '1';
            this.clearStateMessage();
            this.updatePlayback();
        } catch (error) {
            if (request !== this.loadRequest) return;
            this.setStatus(error instanceof Error ? error.message : 'Failed to load ROM', true);
        }
    }

    private readonly debugTick = () => {
        const { gamepads, machine } = this.host;
        const pad = gamepads.sample();
        const joyp = machine.readJoypad();
        const dir = joyp & 0x10 ? 'off' : 'on';
        const btn = joyp & 0x20 ? 'off' : 'on';
        const pressed = (button: number) => machine.buttons & button ? 1 : 0;
        const buttons = pad?.buttons.flatMap((button, i) => button.pressed ? [i] : []);
        const axes = pad?.axes.map((value, i) => `${i}=${value.toFixed(2)}`);
        const mask = pad ? buttonMask(pad, gamepads.layout, gamepads.swapPrimary) : 0;
        const mapped = padButtons.filter(name => mask & Button[name]);
        const text = [
            pad ? `Raw buttons: ${buttons?.join(', ') || '—'}   Axes: ${axes?.join(', ') || '—'}` : 'No gamepad detected',
            `Mapped: ${mapped.join(' + ') || '—'}`,
            `JOYP: 0x${joyp.toString(16).padStart(2, '0').toUpperCase()} sel D:${dir} B:${btn}`,
            `U:${pressed(Button.up)} D:${pressed(Button.down)} L:${pressed(Button.left)} R:${pressed(Button.right)}`,
            `A:${pressed(Button.a)} B:${pressed(Button.b)} Sel:${pressed(Button.select)} Sta:${pressed(Button.start)}`
        ].join('\n');
        if (text !== this.overlay.textContent) this.overlay.textContent = text;
        this.debugFrame = requestAnimationFrame(this.debugTick);
    };
}

document.addEventListener('DOMContentLoaded', () => new EmulatorUI());
