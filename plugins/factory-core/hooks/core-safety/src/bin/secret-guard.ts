#!/usr/bin/env node
import { runHook } from "../run.js";
import { secretGuard } from "../secrets.js";

await runHook((input) => secretGuard(input));
