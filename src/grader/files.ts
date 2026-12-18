import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseAllDocuments } from 'yaml';
import type { LoadedDocument } from './types.ts';
import { compareStrings, isMapping } from './util.ts';

export interface FilesOutcome {
  documents: LoadedDocument[];
  failures: string[];
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0] ?? '';
}

/**
 * Stage `files`: `<solutionRoot>/<pack>/entities/` exists, holds at least one `.yaml`
 * document, every `.yaml` file parses and every document in it is a mapping.
 * A `.yml` or `.json` file, a wrongly cased `.yaml`, or a sub-directory fails.
 */
export function loadDocuments(solutionRoot: string, pack: string): FilesOutcome {
  const relative = `${pack}/entities`;
  const entities = join(solutionRoot, pack, 'entities');
  if (!isDirectory(entities)) {
    return { documents: [], failures: [`no directory ${relative}/`] };
  }
  const documents: LoadedDocument[] = [];
  const failures: string[] = [];
  let names: string[];
  try {
    names = readdirSync(entities).sort(compareStrings);
  } catch (error) {
    return { documents, failures: [`${relative}/: cannot be read: ${firstLine(error)}`] };
  }
  const extension = (name: string) => {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot) : '';
  };
  for (const name of names) {
    const ext = extension(name);
    if (isDirectory(join(entities, name))) {
      failures.push(`${relative}/${name}/: entity files in a sub-directory are not read`);
    } else if (['.yml', '.json'].includes(ext.toLowerCase()) || (ext.toLowerCase() === '.yaml' && ext !== '.yaml')) {
      failures.push(`${relative}/${name}: entity files must be named *.yaml`);
    }
  }
  for (const name of names) {
    if (extension(name) !== '.yaml' || isDirectory(join(entities, name))) continue;
    const label = `${relative}/${name}`;
    let loaded: unknown[];
    try {
      const text = readFileSync(join(entities, name), 'utf8');
      const parsed = parseAllDocuments(text);
      const docs = Array.isArray(parsed) ? parsed : [parsed];
      const error = docs.flatMap((doc) => doc.errors)[0];
      if (error) throw error;
      loaded = docs.map((doc) => doc.toJS({ maxAliasCount: 1000 }) as unknown);
    } catch (error) {
      failures.push(`${label}: cannot parse: ${firstLine(error)}`);
      continue;
    }
    loaded = loaded.filter((doc) => doc !== null && doc !== undefined);
    loaded.forEach((document, index) => {
      const where = loaded.length === 1 ? label : `${label}#${index + 1}`;
      if (isMapping(document)) documents.push({ label: where, document });
      else failures.push(`${where}: document is not a mapping`);
    });
  }
  if (documents.length === 0 && failures.length === 0) {
    failures.push(`${relative}/ holds no .yaml document`);
  }
  return { documents, failures };
}
