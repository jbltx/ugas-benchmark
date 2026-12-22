import { schemaKind } from './entities.ts';
import type { LoadedDocument } from './types.ts';
import { isMapping } from './util.ts';

// Draft.31 short forms the grader's own structural checks must read as their long form, so a pack
// written with them grades the same. The runtime does the same step (its `longEntry`) but does not
// export it. Only these places, only these forms; anything else is left as written.

const CONTROLLER_LISTS: Record<string, string> = {
  AttributeSets: 'Name',
  GrantedAbilities: 'AbilityClass',
  StartupEffects: 'EffectClass',
};

const longEntries = (items: unknown, key: string): unknown =>
  Array.isArray(items) ? items.map((item) => (typeof item === 'string' ? { [key]: item } : item)) : items;

const longMagnitude = (value: unknown): unknown =>
  typeof value === 'number' ? { Type: 'ScalableFloat', Value: value } : value;

/** One entity with its short forms expanded. A new object; the input is not changed. */
export function longFormEntity(entity: Record<string, unknown>): Record<string, unknown> {
  const out = { ...entity };
  switch (schemaKind(entity)) {
    case 'gameplay_controller':
      for (const [field, key] of Object.entries(CONTROLLER_LISTS)) {
        if (field in out) out[field] = longEntries(out[field], key);
      }
      break;
    case 'scene':
      if (Array.isArray(out['Placements'])) {
        out['Placements'] = out['Placements'].map((placement) => (isMapping(placement) && 'StartupEffects' in placement
          ? { ...placement, StartupEffects: longEntries(placement['StartupEffects'], 'EffectClass') }
          : placement));
      }
      break;
    case 'gameplay_tag':
      if ('Tags' in out) out['Tags'] = longEntries(out['Tags'], 'Tag');
      break;
    case 'gameplay_effect':
      if ('Duration' in out) out['Duration'] = longMagnitude(out['Duration']);
      if (isMapping(out['Area']) && 'Radius' in out['Area']) {
        out['Area'] = { ...out['Area'], Radius: longMagnitude(out['Area']['Radius']) };
      }
      if (Array.isArray(out['Modifiers'])) {
        out['Modifiers'] = out['Modifiers'].map((modifier) => (isMapping(modifier) && 'Magnitude' in modifier
          ? { ...modifier, Magnitude: longMagnitude(modifier['Magnitude']) }
          : modifier));
      }
      break;
  }
  return out;
}

/** The documents with their short forms expanded, for the checks that read structure. */
export function longFormDocuments(documents: LoadedDocument[]): LoadedDocument[] {
  return documents.map((loaded) => ({ ...loaded, document: longFormEntity(loaded.document) }));
}
