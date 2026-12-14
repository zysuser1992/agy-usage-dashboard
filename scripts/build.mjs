import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const UI_SRC = join(ROOT, 'ui-src');
const DIST = join(ROOT, 'dist');

async function build() {
  mkdirSync(DIST, { recursive: true });

  const bundled = await esbuild.build({
    entryPoints: [join(UI_SRC, 'main.js')],
    bundle: true,
    write: false,
    format: 'iife',
    target: ['es2020'],
    minify: true,
    legalComments: 'none',
  });

  // Escape any accidental </script sequence inside bundled JS string literals
  const jsCode = bundled.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const cssCode = readFileSync(join(UI_SRC, 'styles.css'), 'utf-8');
  const htmlTemplate = readFileSync(join(UI_SRC, 'index.html'), 'utf-8');

  // Use function replacers so $&, $', $$ inside minified JS/CSS are never interpreted as replace patterns
  const finalHtml = htmlTemplate
    .replace('<!-- INLINE_CSS -->', () => `<style>\n${cssCode}\n</style>`)
    .replace('<!-- INLINE_JS -->', () => `<script>\n${jsCode}\n</script>`);

  const outPath = join(DIST, 'usage-dashboard.html');
  writeFileSync(outPath, finalHtml, 'utf-8');

  const kb = (Buffer.byteLength(finalHtml, 'utf-8') / 1024).toFixed(1);
  console.log(`[build] wrote ${outPath} (${kb} KB)`);
}

build().catch((err) => {
  console.error('[build] failed:', err);
  process.exit(1);
});
