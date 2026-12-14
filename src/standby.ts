import { SCREEN_HEIGHT, SCREEN_WIDTH } from './gameboy.js';

// Paint the headland at LCD resolution. Each ink has a native RGB555 value
// and a palette index so the same scene previews DMG colors before a load.
export function standby() {
    const frame = new Uint16Array(SCREEN_WIDTH * SCREEN_HEIGHT);
    const shades = new Uint8Array(frame.length);
    // Indices 0–3, 4–7 and 8–11 select the background and two sprite palettes.
    const ink = (hex: number, shade: number) => {
        const rgb = ((hex >> 19) & 31) | ((hex >> 6) & 0x3e0) | ((hex << 7) & 0x7c00);
        return (x: number, y: number, w = 1, h = 1) => {
            const left = Math.max(0, x);
            const right = Math.min(x + w, SCREEN_WIDTH);
            if (left >= right) return;
            for (let row = Math.max(0, y); row < Math.min(y + h, SCREEN_HEIGHT); row++) {
                const start = row * SCREEN_WIDTH;
                frame.fill(rgb, start + left, start + right);
                shades.fill(shade, start + left, start + right);
            }
        };
    };
    // Fixed seed for the star field, stippling and ripples.
    let seed = 67;
    const rand = (n: number) => {
        seed = (seed * 16807) % 2147483647;
        return seed % n;
    };

    const sky = [
        0x141541, 0x1d205e, 0x30297e, 0x443191, 0x603ca8, 0x8149b0,
        0xa751b1, 0xc958a5, 0xec6996, 0xff8083, 0xff9d7e, 0xffc684, 0xffdf96
    ];
    sky.forEach((hex, i) => {
        const band = ink(hex, i < 2 ? 3 : i < 5 ? 2 : i < 10 ? 1 : 0);
        band(0, i * 6, SCREEN_WIDTH, 6);
        for (let x = 0; x < SCREEN_WIDTH; x += 2) if (rand(3)) band(x, i * 6 - 1);
    });
    const glint = ink(0xfff6dc, 0);
    const violet = ink(0xbba2ed, 1);
    for (let i = 0; i < 95; i++) (rand(4) ? violet : glint)(rand(160), rand(35));
    for (const [x, y] of [[13, 18], [49, 8], [83, 25], [114, 13], [144, 6]]) {
        glint(x - 1, y, 3);
        glint(x, y - 1, 1, 3);
    }
    for (let i = 0; i < 9; i++) violet(62 + i * 2, 16 - i, 2);
    glint(61, 17, 2);

    // Sunset and long clouds catching the last light.
    const sun = ink(0xfffbc1, 4);
    const gold = ink(0xffdb7e, 5);
    const rose = ink(0xff8b88, 5);
    for (let y = -19; y <= 19; y++) {
        const r = Math.floor(Math.sqrt(380 - y * y));
        (y < 6 ? sun : gold)(104 - r, 49 + y, 2 * r + 1);
    }
    for (const y of [53, 58, 62, 65]) rose(85, y, 39);
    for (const [x, y, w] of [[-7, 33, 34], [117, 39, 52], [5, 45, 44], [60, 48, 33], [129, 51, 29], [41, 57, 39]]) {
        const cloud = ink(y < 45 ? 0x9951aa : 0xed698e, 1);
        for (let i = 0; i < w; i += 2) {
            const h = Math.round(3 * Math.sin(i / w * Math.PI) + Math.sin(i / 3)) + rand(2);
            cloud(x + i, y - h, 2, h);
        }
        rose(x - 5, y, w + 9);
        rose(x + 8, y + 2, Math.floor(w / 2));
        if (y > 42) gold(x + 11, y, w - 16);
    }

    // Distant islands and a path of light across the strait.
    const hills = ink(0xb25a97, 2);
    const cape = ink(0x664493, 2);
    const rock = ink(0x352965, 2);
    const dark = ink(0x171637, 3);
    for (let x = 0; x < SCREEN_WIDTH; x++) {
        const high = Math.abs(x - 100) / 5 + 4 * Math.sin(x / 9) + 2 * Math.sin(x / 3);
        const h = Math.max(0, Math.round(high) + rand(2));
        hills(x, 73 - h, 1, h);
        const near = Math.max(0, Math.floor(h / 2 + 3 * Math.cos(x / 6)));
        cape(x, 73 - near, 1, near);
    }
    const sea = [0xf5909d, 0xbe629e, 0x8354ae, 0x5943a2, 0x414092, 0x342b70, 0x252053];
    const water = sea.map((hex, i) => ink(hex, i < 2 ? 1 : i < 5 ? 2 : 3));
    for (let i = 0; i < 42; i++) {
        const y = 73 + i;
        const band = Math.floor(i / 6);
        water[band](0, y, 160);
        for (let j = 0; j < 14; j++) water[Math.max(0, band - rand(3))](rand(160), y, 1 + rand(10));
        const r = 17 - Math.floor(i / 3);
        if (i < 28) rose(104 - r + rand(6), y, 2 * r - rand(8));
        if (i < 33) (i < 20 ? gold : rose)(104 - rand(r) - 2, y, r + rand(5));
        if (i < 14 || (i < 23 && rand(2))) sun(102 - rand(6), y, 3 + rand(8));
        if (i < 30) (rand(2) ? rose : gold)(78 + rand(54), y, 1 + rand(4));
    }
    for (const [x, y] of [[71, 36], [61, 40], [78, 43]]) {
        rock(x - 2, y, 2);
        rock(x, y + 1);
        rock(x + 1, y, 2);
    }

    // Two promontories with broken cliffs below the lighthouse.
    const heather = ink(0xc3558e, 9);
    const rim = ink(0xfc887c, 8);
    let ledge = 0;
    for (let x = 0; x < SCREEN_WIDTH; x++) {
        const left = x < 70;
        if (!left && x < 118) continue;
        const distance = left ? Math.max(0, x - 38) : 160 - x;
        const top = Math.round((left ? 63 : 56) + distance / 2 + 1.5 * Math.sin(x / 4)) + rand(2);
        const bottom = (left ? 87 : 80) - Math.floor(distance / 5) + rand(2);
        if (top >= bottom) continue;
        dark(x, top, 1, bottom - top);
        if (x % 5 === 0) ledge = 3 + rand(12);
        const shelf = Math.min(ledge + rand(3) - x % 5, bottom - top);
        rock(x, top, 1, shelf);
        cape(x, top, 1, rand(4));
        heather(x, top, 1, rand(2));
        if (rand(4) === 1) rim(x, top);
        if (rand(3)) cape(x, bottom + rand(4), 2 + rand(4));
    }

    // Tapered stone tower, striped masonry, lantern room and rail.
    const coral = ink(0xd4365f, 6);
    const brick = ink(0x752654, 7);
    const stone = ink(0xb29aca, 9);
    const white = ink(0xffe4c4, 8);
    for (let y = 39; y <= 63; y++) {
        const r = 4 + Math.floor((y - 39) / 9);
        const stripe = (y >= 45 && y <= 50) || y >= 58;
        dark(36 - r, y, 2 * r + 1);
        (stripe ? brick : cape)(37 - r, y, r);
        (stripe ? coral : stone)(35, y, r + 1);
        (stripe ? rim : white)(38, y, r - 2);
    }
    dark(37, 41, 1, 3);
    dark(37, 53, 2, 3);
    dark(36, 60, 3, 4);
    dark(29, 37, 15, 2);
    for (let x = 29; x < 44; x += 2) dark(x, 35, 1, 2);
    dark(29, 34, 15);
    dark(31, 30, 11, 7);
    gold(32, 30, 9, 5);
    glint(35, 30, 3, 5);
    for (const x of [34, 38]) brick(x, 30, 1, 5);
    dark(36, 21, 1, 6);
    for (let i = 0; i < 5; i++) {
        dark(35 - i, 25 + i, i * 2 + 3);
        if (i > 0 && i < 4) coral(36, 25 + i, i + 1);
    }
    rim(36, 21);

    // Keeper's cottage.
    dark(13, 56, 17, 8);
    stone(24, 56, 6, 7);
    dark(21, 49, 2, 5);
    for (let i = 0; i < 6; i++) {
        dark(16 - i, 51 + i, 11 + 2 * i);
        coral(17 - i, 52 + i, 9);
    }
    for (const x of [15, 19, 26]) gold(x, 58, 2, 3);

    // Windblown grasses and flowers frame the water above the prompt.
    for (let x = 0; x < SCREEN_WIDTH; x++) {
        const edge = Math.abs(x - 80) / 80;
        const y = 113 - Math.floor(27 * edge * edge + 2 * Math.sin(x / 7)) - rand(3);
        dark(x, y, 1, SCREEN_HEIGHT - y);
        if (edge < .32) continue;
        const height = 1 + Math.floor(rand(14) * edge);
        const blade = rand(3) ? dark : rock;
        for (let i = 0; i < height; i++) blade(x - Math.floor(i / 4), y - i, 2);
        if (rand(3) === 0) cape(x, y - height);
    }
    for (const [x, y] of [[0, 91], [15, 89], [28, 100], [44, 104], [127, 99], [144, 91], [156, 86]]) {
        for (let i = 0; i < 9; i++) {
            const left = x + rand(15) - 7;
            const top = y + rand(10) - 5;
            rock(left - 1, top + 1, 2, 4);
            heather(left - 1, top, 3);
            heather(left, top - 1, 1, 3);
            if (rand(2)) rim(left, top);
        }
    }
    return { frame, shades };
}
