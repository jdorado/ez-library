#!/usr/bin/env node
import { main } from "../src/cli.mjs";
import { UMASK } from "../src/store.mjs";
process.umask(UMASK);
await main();
