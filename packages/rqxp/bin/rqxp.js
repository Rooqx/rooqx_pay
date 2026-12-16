#!/usr/bin/env node
import { runCli } from "@rooqx-pay/cli";
process.exitCode = runCli(process.argv.slice(2));
