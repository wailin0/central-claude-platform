#!/usr/bin/env node
import { runCli } from "./main.js";

runCli(process.argv.slice(2))
  .then((code) => {
    if (code !== 0 && code !== undefined) {
      process.exitCode = code;
      if (process.argv[2] !== "serve") process.exit(code);
    }
  })
  .catch((err) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  });
