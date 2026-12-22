/** Direct cases for the two target-form checks (flair#3511). */
import { expect, test } from "bun:test";
import { instanceTargetFault, isMalformedMappingTarget, type InstanceTargetFault } from "../../src/lib/instance-target-form.ts";

const CASES: Array<[target: string, fault: InstanceTargetFault | null, mappingRefuses: boolean]> = [
  ["https://flair.example:19926", null, false],
  ["  https://flair.example  ", null, false],
  ["\thttps://flair.example\r", null, false],
  ["http://127.0.0.1:19926", null, false],
  ["flair.example:19926", null, false],
  ["https://https.example.com", null, false],
  ["https:/flair.example", "delimiter", true],
  ["HTTPS:flair.example", "delimiter", true],
  ["https:\\\\flair.example", "delimiter", true],
  ["https:///flair.example", "delimiter", true],
  ["  https:/flair.example  ", "delimiter", true],
  ["https://flair.exa\tmple", "delimiter", true],
  ["https://flair.exa\rmple", "delimiter", true],
  ["https://https/pa\nth", "delimiter", true],
  ["https", "scheme-host", true],
  ["https://HTTP", "scheme-host", true],
  ["https://https.", "scheme-host", true],
  ["https://https..", "scheme-host", true],
  ["https://https://flair.example", "scheme-host", true],
  ["https://flair.example/?next=https://other.example/", "scheme-host", true],
  ["ftp://flair.example", null, false],
  ["https://flair.example:bad", null, false],
  // No hostname to check: left to the caller's own rules.
  ["https://https:bad", null, false],
  ["ftp://http.:bad", null, false],
  ["https://?", null, false],
  ["https://:443", null, false],
  // Without :// the admin check reads the value as https and sees the hostname ftp.
  // The mapping check parses it as given and sees flair.example or https.
  ["ftp:/flair.example", null, false],
  ["ftp:/https", null, true],
  // URL drops leading control characters; three of them move the first :// into the rest.
  ["\u0001\u0001https://flair.example", null, false],
  ["\u0001\u0001\u0001https://flair.example", "scheme-host", true],
  ["ftp://https", null, true],
  ["other://HTTPS.", null, true],
  ["ftp://flair.example/?next=https://other.example/", null, true],
  ["https://flair.example:bad/?next=https://other.example/", null, true],
];

for (const [target, fault, mappingRefuses] of CASES) {
  test(`${JSON.stringify(target)}: ${fault}, mapping commands ${mappingRefuses ? "refuse" : "pass"} its form`, () => {
    expect(instanceTargetFault(target)).toBe(fault);
    expect(isMalformedMappingTarget(target)).toBe(mappingRefuses);
  });
}
