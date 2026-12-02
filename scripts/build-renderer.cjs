'use strict';
const fs = require('node:fs');
const path = require('node:path');
delete process.env.ESBUILD_BINARY_PATH;
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
(async () => {
  const out = path.join(root, 'dist', 'renderer');
  fs.mkdirSync(out, {recursive:true});
  await esbuild.build({entryPoints:[path.join(root,'src','renderer','main.jsx')],bundle:true,outfile:path.join(out,'app.js'),minify:true,sourcemap:false,platform:'browser',target:'chrome140',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"',__MUSE_VERSION__:JSON.stringify(require('../package.json').version)},legalComments:'eof'});
  fs.writeFileSync(path.join(out,'index.html'),fs.readFileSync(path.join(root,'index.html'),'utf8').replaceAll('__MUSE_VERSION__',require('../package.json').version));
  console.log('React interface bundled locally: dist/renderer');
})().catch(e=>{console.error(e.message);process.exitCode=1;});
