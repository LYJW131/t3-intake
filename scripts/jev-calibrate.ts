#!/usr/bin/env node
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  DEFAULT_JEV_THRESHOLDS,
  callJevTriage,
  scoreDimensionCalibration,
  type EvalCase,
  type JevDimension,
} from "../src/jev-triage.ts";
import type { JevScores, JevThresholdsConfig } from "../src/types.ts";

const DIMENSIONS: readonly JevDimension[] = ["harm", "missingInfo", "forkPatch", "deepT3"];

async function main(argv: string[]): Promise<number> {
  const normalizedArgv = argv[0] === "--" ? argv.slice(1) : argv;
  const { values } = parseArgs({
    args: normalizedArgv,
    strict: true,
    options: {
      cases: { type: "string", default: "evals/triage-dataset.json" },
      thresholds: { type: "string", default: "config/jev-thresholds.json" },
      offline: { type: "boolean", default: false },
    },
  });

  const cases = JSON.parse(fs.readFileSync(values.cases, "utf8")) as EvalCase[];
  const config: JevThresholdsConfig = fs.existsSync(values.thresholds)
    ? (JSON.parse(fs.readFileSync(values.thresholds, "utf8")) as JevThresholdsConfig)
    : DEFAULT_JEV_THRESHOLDS;

  if (values.offline) {
    console.log(`Loaded ${cases.length} triage eval cases cleanly (${values.cases}).`);
    return 0;
  }

  const predictions: JevScores[] = [];
  for (const item of cases) {
    const result = await callJevTriage(
      {
        repo: item.repo,
        issueNumber: 1,
        title: item.title,
        body: item.body,
        author: item.author,
      },
      { config },
    );
    if (!result.ok) {
      console.error(`Jev failed on ${item.id}: ${result.error}`);
      return 1;
    }
    predictions.push(result.scores);
  }

  console.log(`Calibrated ${cases.length} cases with ${config.model}:`);
  for (const dim of DIMENSIONS) {
    const m = scoreDimensionCalibration(cases, predictions, dim, config.thresholds[dim]);
    console.log(
      `  ${dim.padEnd(12)} precision=${m.precision.toFixed(2)} recall=${m.recall.toFixed(2)} (tp=${m.tp} fp=${m.fp} fn=${m.fn} tn=${m.tn} uncertain=${m.uncertain})`,
    );
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    },
  );
}
