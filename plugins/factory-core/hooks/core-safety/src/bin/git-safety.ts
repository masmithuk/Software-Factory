#!/usr/bin/env node
import { runHook } from "../run.js";
import { gitSafety } from "../git-safety.js";

await runHook((input) => gitSafety(input));
