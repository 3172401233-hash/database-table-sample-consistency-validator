#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { computeMergeableStats } from './index.js';

const target = process.argv[2];
if (!target) {
  process.stderr.write('Usage: node cli.js <input.json>\n');
  process.exit(1);
}

const input = JSON.parse(readFileSync(target, 'utf8'));
const result = computeMergeableStats(input);
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
