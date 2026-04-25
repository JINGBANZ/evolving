#!/usr/bin/env node

import { createRequire } from "node:module";

const { version: VERSION } = createRequire(import.meta.url)("../package.json") as {
  version: string;
};
const REPO = "https://github.com/JINGBANZ/evolving";

const args = process.argv.slice(2);
const command = args[0];

if (!command || command === "--help" || command === "-h") {
  printHelp();
  process.exit(0);
}

if (command === "--version" || command === "-v") {
  console.log(VERSION);
  process.exit(0);
}

console.error(`evolving: '${command}' is not implemented yet.`);
console.error(`Early preview release — see ${REPO} for design and status.`);
process.exit(1);

function printHelp(): void {
  process.stdout.write(
    `evolving v${VERSION}\n` +
      `\n` +
      `Autonomously iterate on a codebase with a Scout -> Worker -> Gatekeeper loop.\n` +
      `\n` +
      `Under construction. See ${REPO} for design and status.\n` +
      `\n` +
      `Planned commands:\n` +
      `  evolving init          scaffold config and branch\n` +
      `  evolving run           run the cycle loop\n` +
      `  evolving history       show per-cycle outcomes\n` +
      `  evolving retrospect    analyze recent cycles, propose prompt edits\n` +
      `  evolving merge         merge evolving branch back into main\n`,
  );
}
