/** The decision of mac-tests-scope.mjs: build the Mac tests here, or in the queue. */
export type MacTestsAnswer = "queue" | "here";

export interface ChangedFile {
  /** The path at the head, or the new name of a rename. */
  path: string;
  /** The old name of a rename; absent otherwise. */
  oldPath?: string;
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
