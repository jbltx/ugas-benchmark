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
  } catch (error) {
    const name = error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : String(error);
    return [`reference check could not run (${name}: ${message.split('\n')[0]})`];
  }
}
