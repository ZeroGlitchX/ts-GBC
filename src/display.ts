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
    private lastFrame: Uint16Array;
    private lastShades: Uint8Array | null;
    private recolor = false;

    constructor(canvas: HTMLCanvasElement) {
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas 2D unavailable');
        this.context = context;
        this.image = context.createImageData(SCREEN_WIDTH, SCREEN_HEIGHT);
        this.pixels = new Uint32Array(this.image.data.buffer, this.image.data.byteOffset, SCREEN_WIDTH * SCREEN_HEIGHT);
        const preview = standby();
        this.lastFrame = preview.frame;
        this.lastShades = preview.shades;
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

    redraw() {
        this.present(this.lastFrame, this.lastShades);
    }

    present(frame: Uint16Array, shades: Uint8Array | null) {
        this.lastFrame = frame;
        this.lastShades = shades;
        if (shades && this.recolor) {
            for (let i = 0; i < frame.length; i++) this.pixels[i] = this.override[shades[i]];
        } else {
            for (let i = 0; i < frame.length; i++) this.pixels[i] = palette[frame[i]];
        }
        this.context.putImageData(this.image, 0, 0);
    }
}

// Original startup scene. Keep a shade map so the display controls work before loading a game.
function standby() {
    const frame = new Uint16Array(SCREEN_WIDTH * SCREEN_HEIGHT);
    const shades = new Uint8Array(frame.length);
    const rgb = (hex: number) => ((hex >> 19) & 31) | ((hex >> 6) & 0x3e0) | ((hex << 7) & 0x7c00);
    const inks = [0x24204e, 0x515298, 0x96a2ef, 0xfff6d9];
    const box = (x: number, y: number, w: number, h: number, shade: number, hex = inks[shade], group = 0) => {
        const color = rgb(hex);
        for (let row = Math.max(0, y); row < Math.min(y + h, SCREEN_HEIGHT); row++) {
            const start = row * SCREEN_WIDTH;
            const left = start + Math.max(x, 0);
            const right = start + Math.min(x + w, SCREEN_WIDTH);
            frame.fill(color, left, right);
            shades.fill(group + 3 - shade, left, right);
        }
    };
    const sky = [0x6f89ec, 0x819df9, 0x99b8ff, 0xb5ccff, 0xd1daff, 0xebdfff, 0xffe1ed, 0xffdebb];
    sky.forEach((ink, i) => box(0, i * 13, 160, 13, 3, ink));
    box(0, 104, 160, 40, 3);
    // Clouds and glints
    for (const [x, y] of [[-6, 24], [122, 39], [7, 52], [142, 14]]) {
        box(x, y, 29, 2, 2, 0xffecff);
        box(x + 4, y - 3, 20, 3, 2, 0xfffaff);
        box(x + 8, y - 6, 11, 3, 2, 0xfffaff);
        box(x + 10, y - 8, 7, 2, 2, 0xfffaff);
        box(x + 3, y + 4, 9, 1, 2, 0xe2ddff);
    }
    for (const [x, y, r] of [[46, 40, 4], [112, 25, 4], [121, 60, 2], [51, 15, 2], [37, 60, 1]]) {
        box(x - r, y, r * 2 + 1, 1, 1, 0xfff9be);
        box(x, y - r, 1, r * 2 + 1, 1, 0xfff9be);
        if (r > 2) box(x - 1, y - 1, 3, 3, 1, 0xffffff);
    }

    // A cartridge with a notched corner, connector and a smiling label.
    box(64, 25, 36, 38, 2, 0x8681d9);
    const cart = (x: number, y: number, w: number, h: number, shade: number) =>
        box(x, y, w, h, shade, [0x282050, 0xb54169, 0xff7671, 0xffed94][shade], 4);
    cart(62, 21, 32, 40, 0);
    cart(94, 26, 4, 35, 0);
    cart(64, 23, 28, 5, 2);
    cart(66, 25, 24, 1, 1);
    cart(64, 30, 32, 29, 1);
    cart(64, 30, 30, 27, 2);
    cart(67, 32, 26, 20, 0);
    cart(69, 34, 22, 16, 3);
    for (const x of [74, 84]) cart(x, 38, 2, 4, 0);
    for (const x of [76, 83]) cart(x, 44, 1, 1, 0);
    cart(77, 45, 6, 1, 0);
    cart(70, 55, 20, 5, 0);
    for (let x = 72; x < 90; x += 3) cart(x, 57, 1, 3, 3);

    const letters = [
        [16,16,16,16,16,16,31], [14,17,17,17,17,17,14], [14,17,17,31,17,17,17],
        [30,17,17,17,17,17,30], [30,17,17,30,20,18,17], [14,17,17,17,17,17,14],
        [17,27,21,21,17,17,17]
    ];
    letters.forEach((rows, i) => rows.forEach((bits, y) => {
        for (let x = 0; x < 5; x++) {
            if (bits & (16 >> x)) {
                const left = 34 + i * 12 + (i >= 4 ? 10 : 0) + x * 2;
                box(left, 77 + y * 2, 2, 2, 3, 0xfffbdf);
                box(left, 75 + y * 2, 2, 2, 0);
            }
        }
    }));

    // Stepped ridges, a winding stream and two lines of evergreens.
    for (let x = 0; x < SCREEN_WIDTH; x += 2) {
        const ridge = 103 + Math.round(6 * Math.sin(x / 11) + 3 * Math.sin(x / 4));
        box(x, ridge, 2, 48, 2, 0xc487c5);
        const hill = 111 + Math.round(6 * Math.sin((x - 35) / 18) + 2 * Math.cos(x / 4));
        box(x, hill, 2, 40, 1, 0x6961af);
        if (x % 6 === 0) box(x, hill - 3, 1, 1, 1);
    }
    for (let i = 0; i < 28; i++) {
        const x = 80 + Math.round((i / 2 + 3) * Math.sin(i / 4));
        box(x - i, 117 + i, i * 2 + 3, 1, 2, 0x54cfe5);
        if (i % 3 === 0) box(x - i + 2, 117 + i, i + 2, 1, 3);
    }
    for (const [x, y, size] of [[16,88,9],[41,107,5],[133,100,7],[155,85,10],[3,100,9],[27,111,8],[145,104,9]]) {
        const ink = y < 100 ? 1 : 0;
        const pine = ink ? 0x217987 : 0x17466d;
        for (let i = 0; i < size * 3; i++) {
            const w = Math.floor(i * 0.42) - (i % size < 3 && i >= size ? 3 : 0);
            box(x - w, y + i, w * 2 + 1, 1, ink, pine, 8);
        }
        box(x - 1, y + size * 3, 3, 8, ink, pine, 8);
    }
    for (let x = 0; x < SCREEN_WIDTH; x += 2) {
        const y = 151 - Math.round(Math.abs(x - 80) * 0.36 + 2 * Math.sin(x / 5));
        box(x, y, 2, 30, 0);
        if (x % 4 === 0) box(x, y - 2, 1, 2, 0);
    }
    return { frame, shades };
}
