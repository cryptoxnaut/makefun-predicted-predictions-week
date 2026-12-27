// Lantern Oracle sandbox entrypoint (Node 22, standard library only).
// The grading sandbox has no network and no secrets: this program's whole
// job is to hand the bind receipt to the scorer, byte for byte.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
copyFileSync(join(sourceDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
console.log(`PREDICTED.json copied from ${sourceDir} to ${outputDir}`);
