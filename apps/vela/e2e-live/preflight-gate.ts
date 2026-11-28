/**
 * CLI entry for the authoritative pre-startup gate. Executed by the
 * test:e2e:byok package script BEFORE playwright is invoked — a non-zero
 * exit means no server ever starts. Prints problem descriptions only.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runOfflineGate } from './gateChecks';

let sharedConfig: string | null = null;
try {
  sharedConfig = readFileSync(join(homedir(), '.aws', 'config'), 'utf8');
} catch {
  sharedConfig = null;
}

const result = runOfflineGate(process.env, sharedConfig);
if (!result.ok) {
  console.error('live BYOK pre-startup gate FAILED — no servers will start:');
  for (const problem of result.problems) {
    console.error(`- ${problem}`);
  }
  process.exit(1);
}
console.log('live BYOK pre-startup gate passed');
