/**
 * @fileoverview The one place the web app spells out an open-door verdict.
 *
 * Two components used to carry their own switches over `OpenKind`, each with a default
 * branch, and both defaults were written for a world of four kinds. When `generated`,
 * `unlinked` and `declared-public` arrived, the Insights badge fell through to the
 * label meant for guarded routes — the word "checked", on a door with no check — and
 * the map card fell through the other way, to a red "no auth check" on doors that are
 * unchecked *with a reason* (#161). Opposite errors, same cause: a switch that cannot
 * notice a kind it has never heard of.
 *
 * `Record<OpenKind, …>` is the fix that stays fixed. The next verdict kind added to
 * the model fails the typecheck here instead of silently wearing whichever fallback
 * lies in its direction.
 */
import type { AccessVerdict, DoorAccess, OpenKind } from './types';

/**
 * The four access verdicts as every screen spells them — the same words the CLI,
 * ATLAS.md and MCP use. "Couldn't tell" wears the colour of honest ignorance, never red.
 */
export const ACCESS_LABELS: Record<AccessVerdict, string> = {
  checked: 'checked',
  'intended-open': 'open on purpose',
  unknown: "couldn't tell",
  open: 'open',
};

/** Which colour each verdict wears; red is for `open` alone. */
export const ACCESS_TONES: Record<AccessVerdict, 'protected' | 'public' | 'unknown' | 'open'> = {
  checked: 'protected',
  'intended-open': 'public',
  unknown: 'unknown',
  open: 'open',
};

/** One door's verdict as a sentence: "Checked: requirePerson, src/auth.ts:106", "Couldn't tell: …". */
export function accessSentence(access: DoorAccess): string {
  if (access.verdict === 'checked') {
    const at = access.receipt[0];
    return `Checked: ${access.check ?? 'a check'}${at?.path ? `, ${at.path}:${at.line}` : ''}`;
  }
  const word = ACCESS_LABELS[access.verdict];
  return `${word.charAt(0).toUpperCase()}${word.slice(1)}: ${access.reason}`;
}

/** What the badge says. Short, because it sits on a card; the tooltip carries the why. */
export const OPEN_LABELS: Record<OpenKind, string> = {
  'worth-a-look': 'no auth check',
  unreadable: 'not examined',
  page: 'public page',
  'auth-mount': 'the sign-in door',
  generated: 'a build wrote it',
  unlinked: 'not followed',
  'declared-public': 'open on purpose',
  'in-test': 'declared in a test',
  'identity-only': 'identity read, nobody refused',
};

/**
 * Which colour it wears: `open` is the red worth interrupting for, `unknown` is
 * ignorance owned honestly, `public` is unchecked with a reason. `unlinked` sits with
 * `unreadable` because "we have not followed it" is a fact about this reader, not
 * about the door.
 *
 * `in-test` sits with them for the mirror of that reason: it is a fact about which
 * program declared the door, and calling it `public` would say the deployed app answers
 * at an address the deployed app has never heard of (#247).
 */
export const OPEN_TONES: Record<OpenKind, 'open' | 'unknown' | 'public'> = {
  'worth-a-look': 'open',
  unreadable: 'unknown',
  unlinked: 'unknown',
  'in-test': 'unknown',
  // Red, deliberately. Something ran in front of this door and it let everybody
  // through, which is the same exposure as nothing running at all — the row says what
  // was there so a reader knows where to go, not that it is handled (#237).
  'identity-only': 'open',
  page: 'public',
  'auth-mount': 'public',
  generated: 'public',
  'declared-public': 'public',
};
