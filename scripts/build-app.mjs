import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

async function bundle(entry, define) {
    const result = await build({
        entryPoints: [entry], bundle: true, minify: true, write: false,
        target: 'es2022', format: 'esm', define, loader: { '.woff2': 'dataurl' }
    });
    return result.outputFiles[0].text.trim();
}

const [template, css, fontLicense, art, worklet] = await Promise.all([
    readFile('index.htm', 'utf8'),
    bundle('styles.css'),
    readFile('assets/press-start-2p-LICENSE.txt', 'utf8'),
    readFile('assets/standby.webp', 'base64'),
    bundle('dist/audio-worklet.js')
]);
const app = await bundle('dist/main.js', {
    GB_AUDIO_WORKLET_URL: JSON.stringify('data:text/javascript;base64,' + Buffer.from(worklet).toString('base64'))
});

let html = template;
for (const [tag, contents] of [
    ['<link rel="stylesheet" href="styles.css">', `<style>/*\n${fontLicense.trim()}\n*/\n${css}</style>`],
    ['src="assets/standby.webp"', `src="data:image/webp;base64,${art}"`],
    ['<script type="module" src="./dist/main.js"></script>', `<script type="module">${app}</script>`]
]) {
    if (!html.includes(tag)) throw new Error('Missing entry in index.htm: ' + tag);
    html = html.replace(tag, () => contents);
}

await mkdir('dist/app', { recursive: true });
await writeFile('dist/app/index.html', html);
console.log(`Built dist/app/index.html (${Buffer.byteLength(html)} bytes)`);
