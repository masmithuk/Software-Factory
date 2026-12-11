#!/usr/bin/env node
import { runHook } from "../run.js";
import { protectedPaths } from "../protected-paths.js";

await runHook((input) => protectedPaths(input));
