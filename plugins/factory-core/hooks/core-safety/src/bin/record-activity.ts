#!/usr/bin/env node
import { runHook } from "../run.js";
import { recordActivity } from "../tests-run.js";

await runHook((input) => recordActivity(input));
