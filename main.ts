// Selat Options Desk — sandbox entrypoint for predicted-options-all-week-01.
// The make.fun sandbox is network-isolated and takes no secrets; its only job
// is to hand the bind receipt to the grader byte for byte. The live bot that
// trades the five NYSE sessions is node/bot.mjs, run on our own machine.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Fail loudly rather than hand the grader a malformed bind file: the receipt
// must parse and carry the agent handle plus a signed receipt.
const bindPath = join(botDir, 'PREDICTED.json');
const bind = JSON.parse(readFileSync(bindPath, 'utf8')) as {
  handle?: string;
  receipt?: { signature?: string };
};
if (!bind.handle || !bind.receipt?.signature) {
  throw new Error('PREDICTED.json is missing its handle or signed receipt');
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(bindPath, join(outputDir, 'PREDICTED.json'));
console.log(`PREDICTED.json copied for Selat Options Desk (@${bind.handle})`);
