// The result both flows produce (docs/spec.md § Result), and what a forge has to
// answer for the core to compose.

export type ChecksMode = 'ignore' | 'hold-failed' | 'require-passed';
export type EmptyQueue = 'mirror' | 'delete';

/** passed | failed | pending | unknown, plus what the forge knows about it. */
export interface CheckState {
  state: 'passed' | 'failed' | 'pending' | 'unknown';
  /** GitHub: names of checks not passed. */
  checks?: string[];
  /** GitLab: the pipeline status string. */
  status?: string;
}

/** One open PR/MR carrying a composing label, as the forge lists it. */
export interface Candidate {
  number: number;
  sha: string;
  title: string;
  url: string;
  fork: boolean;
}

export interface Conflict {
  path: string;
  /** "#12" / "!12" for each queue PR merged ahead that also changed it, or the base branch. */
  with: string[];
}

export interface Included {
  number: number;
  sha: string;
  title: string;
  url: string;
  /** The composition this exact commit first appeared in (set when unchanged since). */
  since?: string;
  /** Previously composed commit standing in for a newer, not-yet-green head. */
  stale?: true;
  head?: string;
  head_state?: CheckState['state'];
  checks?: string[];
  status?: string;
}

export interface Skipped {
  number: number;
  sha: string;
  title: string;
  url: string;
  conflicts: Conflict[];
}

export interface Held {
  number: number;
  sha: string;
  title: string;
  url: string;
  state: CheckState['state'];
  checks?: string[];
  status?: string;
}

export interface ComposeResult {
  branch: string;
  base: string;
  base_sha: string;
  tree: string;
  commit: string;
  changed: boolean;
  pushed: boolean;
  deleted: boolean;
  mirrored: boolean;
  included: Included[];
  skipped: Skipped[];
  held: Held[];
}

export type Logger = (message: string) => void;
