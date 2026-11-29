#!/usr/bin/env node
/** CLI entry point for the markform command. */

import { bootstrapProxy } from './bootstrapProxy.js';
import { runCli } from './cli.js';

// Configure fetch using only the environment supplied by the caller.
bootstrapProxy();

runCli().catch((error: unknown) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
