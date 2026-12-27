// Selat Options Desk — sandbox entrypoint for predicted-options-all-week-01.
// The make.fun sandbox is network-isolated and takes no secrets; its only job
// is to hand the bind receipt to the grader byte for byte. The live bot that
// trades the five NYSE sessions is node/bot.mjs, run on our own machine.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
console.log('PREDICTED.json copied for Selat Options Desk');
