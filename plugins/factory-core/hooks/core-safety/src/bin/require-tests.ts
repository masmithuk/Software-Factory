#!/usr/bin/env node
import { runHook } from "../run.js";
import { requireTests } from "../tests-run.js";

await runHook((input) => requireTests(input));
