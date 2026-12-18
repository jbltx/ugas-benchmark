import { checkReferences, formatIssue } from '@ugas/spec';
import type { LoadedDocument } from './types.ts';

/** Stage `references`: every cross-entity reference resolves inside the pack. */
export function gradeReferences(documents: LoadedDocument[]): string[] {
  try {
    const issues = checkReferences(
      documents.map(({ label, document }) => ({ path: label, entity: document })),
      { scope: 'entities' },
    );
    return issues.map(formatIssue);
  } catch {
    // Fixed wording: an exception message may depend on the machine or the Node version.
    return ['reference check could not run'];
  }
}
