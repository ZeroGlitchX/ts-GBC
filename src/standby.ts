// The lighthouse used separate background and sprite inks. Keep their original
// DMG indices so each preset previews the same colors as the cartridge display.
const inks = [
    [0x6fdf, 0x3e7f, 0x431f, 0x4b7f],
    [0x7697, 0x5930, 0x5553, 0x5954, 0x45bd, 0x5179, 0x49bd, 0x421f, 0x4e5e, 0x4d97],
    [0x3ca6, 0x48c8, 0x54ec, 0x30a6, 0x490c, 0x4976, 0x5550, 0x510b, 0x4908],
    [0x2042, 0x2c83, 0x1842, 0x38a6, 0x2884],
    [0x63ff], [0x3f7f, 0x463f], [0x2cda], [0x288e],
    [0x3e3f, 0x639f], [0x6676, 0x4558]
];

export function standbyShades(rgba: Uint8ClampedArray) {
    const colors = new Map<number, number>();
    inks.forEach((group, shade) => group.forEach(color => colors.set(color, shade)));
    const shades = new Uint8Array(rgba.length / 4);
    for (let i = 0; i < shades.length; i++) {
        const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
        const rgb555 = (r >>> 3) | ((g >>> 3) << 5) | ((b >>> 3) << 10);
        // A replacement scene can use arbitrary colors. Map new inks by brightness.
        const brightness = (77 * r + 150 * g + 29 * b) >>> 14;
        shades[i] = colors.get(rgb555) ?? (3 - brightness);
    }
    return shades;
}
