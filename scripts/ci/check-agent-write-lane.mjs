#!/usr/bin/env node
// Two checks the agent-write-serialization job calls (flair#3489), in
// .github/workflows/test.yml:1048-1105. No test pins the workflow's content
// (follow-up).
//   env <version> <bin-dir>          both lane variables are set to exactly these values
//   report <junit.xml> <case>...     reads testcase child elements and the root totals:
//                                    each named case appears once; no testcase lacks a
//                                    name or has a <skipped>, <failure> or <error> child;
//                                    the root <testsuites> element is present and its
//                                    failures, errors and skipped are absent or "0".
//                                    Inner <testsuite> counters are not read.
// Each prints one line per problem and exits 1 when there is any.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION_ENV = "FLAIR_TEST_EXPECT_HARPER_VERSION";
export const BIN_DIR_ENV = "FLAIR_TEST_HARPER_BIN_DIR";

/** Problems with the lane's env against the exact expected values; [] when both match. */
export function checkLaneEnv(env, expectedVersion, expectedBinDir) {
  const problems = [];
  for (const [name, expected] of [[VERSION_ENV, expectedVersion], [BIN_DIR_ENV, expectedBinDir]]) {
    const actual = env[name];
    if (!expected) problems.push(`no expected value given for ${name}`);
    else if (actual === undefined) problems.push(`${name} is not set`);
    else if (actual === "") problems.push(`${name} is empty`);
    else if (actual !== expected) problems.push(`${name} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
  return problems;
}

function decode(text) {
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Problems with a JUnit report against the cases that must have passed; [] when it is clean. */
export function checkJunitReport(xml, expectedCases) {
  const problems = [];
  if (expectedCases.length === 0) problems.push("no expected case names given");
  const cases = new Map();
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const name = /\bname="([^"]*)"/.exec(match[1]);
    if (!name) {
      problems.push("a testcase has no name");
      continue;
    }
    const body = match[3] ?? "";
    const outcome = /<skipped\b/.test(body) ? "skipped" : /<(failure|error)\b/.test(body) ? "failed" : "passed";
    const caseName = decode(name[1]);
    cases.set(caseName, [...(cases.get(caseName) ?? []), outcome]);
    if (outcome !== "passed") problems.push(`case ${JSON.stringify(caseName)} ${outcome}`);
  }
  for (const expected of expectedCases) {
    const outcomes = cases.get(expected);
    if (!outcomes) problems.push(`case ${JSON.stringify(expected)} is missing from the report`);
    else if (outcomes.length !== 1) problems.push(`case ${JSON.stringify(expected)} appears ${outcomes.length} times`);
  }
  const root = /<testsuites\b([^>]*)>/.exec(xml);
  if (!root) problems.push("the report has no <testsuites> element");
  else {
    const attrs = new Map([...root[1].matchAll(/\b([a-z]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    for (const attr of ["failures", "errors", "skipped"]) {
      const value = attrs.get(attr);
      if (value !== undefined && value !== "0") problems.push(`the report counts ${attr}="${value}"`);
    }
  }
  return problems;
}

const isEntryPoint =
  process.argv[1] &&
  (() => {
    try {
      return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    } catch {
      return false;
    }
  })();

if (isEntryPoint) {
  const [mode, ...args] = process.argv.slice(2);
  let problems;
  if (mode === "env" && args.length === 2) {
    problems = checkLaneEnv(process.env, args[0], args[1]);
  } else if (mode === "report" && args.length >= 2) {
    let xml;
    try {
      xml = readFileSync(args[0], "utf8");
    } catch (error) {
      xml = undefined;
      problems = [`cannot read the report ${args[0]}: ${error?.message ?? error}`];
    }
    if (xml !== undefined) problems = checkJunitReport(xml, args.slice(1));
  } else {
    problems = ["usage: check-agent-write-lane.mjs env <version> <bin-dir> | report <junit.xml> <case>..."];
  }
  for (const problem of problems) process.stderr.write(`check-agent-write-lane: ${problem}\n`);
  if (problems.length > 0) process.exitCode = 1;
  else process.stdout.write(`check-agent-write-lane: ${mode} ok\n`);
}
