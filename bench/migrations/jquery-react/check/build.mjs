import { build } from 'esbuild';

const [from, to] = process.argv.slice(2);
await build({
  entryPoints: [from],
  outfile: to,
  bundle: true,
  minify: true,
  jsx: 'automatic',
  nodePaths: [new URL('./node_modules', import.meta.url).pathname],
  define: { 'process.env.NODE_ENV': '"production"' },
});
