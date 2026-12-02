#!/usr/bin/env node
/**
 * Tico Town over HTTP.
 * - Default: the market (see marketHttpCli.ts for flags).
 * - `--town joseph-or`: the Joseph, Oregon living town (see townHttpCli.ts for flags).
 */
const args = process.argv.slice(2);
const town = args.some((arg) => arg === "--town" || arg.startsWith("--town="));
await import(town ? "./townHttpCli.js" : "./marketHttpCli.js");
