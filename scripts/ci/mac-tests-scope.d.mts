/** The decision of mac-tests-scope.mjs: build the Mac tests here, or only on main after the merge. */
export type MacTestsAnswer = "main" | "here";

export interface ChangedFile {
  /** The path; a rename is two changed files, the old name and the new one. */
  path: string;
  /** The whole texts that exist: base first, head last. */
  texts?: string[];
}

export interface DiffRead {
  ok: boolean;
  files?: ChangedFile[];
  reason?: string;
}

export function pathInScope(path: unknown): boolean;
export function textInScope(text: unknown): boolean;
export function decide(input: { headBranch?: string; diff?: DiffRead }): MacTestsAnswer;
