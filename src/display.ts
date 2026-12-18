import { standbyShades } from './standby.js';
import { manualPalette } from './bootRoms.js';
import { SCREEN_HEIGHT, SCREEN_WIDTH } from './gameboy.js';

// Build through a byte view so the native 32-bit stores preserve RGBA order
// on either endianness. One shared table, one ImageData per canvas.
function makePalette() {
    const colors = new Uint32Array(32768);
    const bytes = new Uint8Array(colors.buffer);
    for (let i = 0; i < colors.length; i++) {
        for (let channel = 0; channel < 3; channel++) {
            const value = (i >> (channel * 5)) & 31;
            bytes[i * 4 + channel] = (value << 3) | (value >> 2);
        }
        bytes[i * 4 + 3] = 255;
    }
    return colors;
}

const palette = makePalette();
// RGB555 shades used by the monochrome PPU, ordered from dark to light.
const grays = [0x0000, 0x294a, 0x56b5, 0x7fff];
const olive = new Uint32Array(new Uint8Array([
    33, 53, 42, 255, 76, 104, 64, 255, 147, 170, 90, 255, 200, 216, 128, 255
]).buffer);

export type DisplayMode = 'color' | 'olive' | 'gray';

// The order follows the CGB direction and button combinations in bootRoms.ts.
export const presets = [
    'Automatic', 'Green', 'Blue', 'Brown', 'Pastel',
    'Dark green', 'Dark blue', 'Red', 'Orange',
    'Inverted', 'Grayscale', 'Dark brown', 'Yellow'
];

export class Display {
    private readonly context: CanvasRenderingContext2D;
    private readonly image: ImageData;
    private readonly pixels: Uint32Array;
    private readonly override = new Uint32Array(13);
    private preview?: ImageData;
    private previewShades?: Uint8Array;
    private lastFrame: Uint16Array | null = null;
    private lastShades: Uint8Array | null = null;
    private recolor = false;

    constructor(canvas: HTMLCanvasElement) {
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas 2D unavailable');
        this.context = context;
        this.image = context.createImageData(SCREEN_WIDTH, SCREEN_HEIGHT);
        this.pixels = new Uint32Array(this.image.data.buffer, this.image.data.byteOffset, SCREEN_WIDTH * SCREEN_HEIGHT);
    }

    setStandby(image: ImageData) {
        this.preview = image;
        this.previewShades = standbyShades(image.data);
    }

    setPalette(mode: DisplayMode, preset: number) {
        this.recolor = mode !== 'color' || preset !== 0;
        if (this.recolor) {
            const selected = mode === 'color' ? manualPalette(preset - 1) : null;
            for (let i = 0; i < 12; i++) {
                const shade = 3 - (i & 3);
                this.override[i] = selected ? palette[selected[i]]
                    : mode === 'olive' ? olive[shade] : palette[grays[shade]];
            }
            this.override[12] = palette[0x7fff];
        }
    }

    showStandby() {
        this.lastFrame = this.lastShades = null;
        this.redraw();
    }

    redraw() {
        if (this.lastFrame) this.present(this.lastFrame, this.lastShades);
        else if (this.preview && this.previewShades) {
            if (this.recolor) this.drawShades(this.previewShades);
            else this.context.putImageData(this.preview, 0, 0);
        }
    }

    private drawShades(shades: Uint8Array) {
        for (let i = 0; i < shades.length; i++) this.pixels[i] = this.override[shades[i]];
        this.context.putImageData(this.image, 0, 0);
    }

    present(frame: Uint16Array, shades: Uint8Array | null) {
        this.lastFrame = frame;
        this.lastShades = shades;
        if (shades && this.recolor) return this.drawShades(shades);
        for (let i = 0; i < frame.length; i++) this.pixels[i] = palette[frame[i]];
        this.context.putImageData(this.image, 0, 0);
    }
}
