import { guessCategory, normalizeIngredientName, normalizeUnit } from './ingredients';
import { formatQuantity, round } from './quantity';
import type { PantryItem, ShoppingItem, ShoppingSource } from './schema';
import { addQuantities, canCombineUnits, convertibleUnit } from './units';

export interface ShoppingAddition {
  name: string;
  quantity: number | null;
  unit: string;
  category?: string;
  /** Store id ('' = any store). Items only combine within the same store. */
  store?: string;
  source: ShoppingSource;
}

export type MergePlan =
  | { action: 'merge'; targetId: string; quantity: number | null; unit: string; sources: ShoppingSource[] }
  | { action: 'skip'; targetId: string; reason: string }
  | { action: 'create'; item: Omit<ShoppingItem, 'id' | 'createdAt' | 'updatedAt'> };

function sameSource(a: ShoppingSource, b: ShoppingSource): boolean {
  return a.kind === b.kind && a.kind === 'meal' && a.mealId !== null && a.mealId === b.mealId;
}

/**
 * Decides how an incoming ingredient joins the list. Recipe and meal-plan
 * ingredients arrive as bare names (no amount), and a bare name joins any
 * unchecked item with the same name and store, keeping that item's amount.
 * Otherwise items combine only when:
 *  - the normalized names are identical (no fuzzy matching), and
 *  - the existing item is not yet checked off and is for the same store, and
 *  - the units are identical, or the same kind of measure (weight or volume),
 *    in which case the total is converted ("1 cup + 2 tbsp" → "1 1/8 cup"), and
 *  - both quantities are numeric, or both are blank ("salt, to taste").
 * A meal-plan ingredient already on the list for the same meal is skipped,
 * so adding a week's meals twice doesn't double the list.
 */
export function planShoppingAddition(existing: readonly ShoppingItem[], add: ShoppingAddition): MergePlan {
  const key = normalizeIngredientName(add.name);
  const unit = normalizeUnit(add.unit);

  for (const item of existing) {
    if (normalizeIngredientName(item.name) !== key) continue;
    if (item.sources.some((s) => sameSource(s, add.source))) {
      return { action: 'skip', targetId: item.id, reason: 'already added for this meal' };
    }
  }

  // A bare name ("eggs", no amount) is the same line as any "eggs" on the list.
  const bare = (q: number | null, u: string) => q === null && u.trim() === '';
  const target = existing.find(
    (item) =>
      !item.checked &&
      (item.store ?? '') === (add.store ?? '') &&
      normalizeIngredientName(item.name) === key &&
      (bare(item.quantity, item.unit) || bare(add.quantity, add.unit)
        ? true
        : item.quantity === null && add.quantity === null
          ? normalizeUnit(item.unit) === unit
          : item.quantity !== null && add.quantity !== null && canCombineUnits(item.unit, add.unit)),
  );
  if (target) {
    const sum =
      bare(target.quantity, target.unit) && !bare(add.quantity, add.unit)
        ? { quantity: add.quantity === null ? null : round(add.quantity, 3), unit: add.unit.trim() }
        : target.quantity === null || add.quantity === null
          ? { quantity: target.quantity, unit: target.unit }
          : addQuantities({ quantity: target.quantity, unit: target.unit }, { quantity: add.quantity, unit: add.unit })!;
    return { action: 'merge', targetId: target.id, quantity: sum.quantity, unit: sum.unit, sources: [...target.sources, add.source] };
  }

  return {
    action: 'create',
    item: {
      name: add.name.trim(),
      quantity: add.quantity === null ? null : round(add.quantity, 3),
      unit: add.unit.trim(),
      category: add.category?.trim() || guessCategory(add.name),
      checked: false,
      store: add.store ?? '',
      sources: [add.source],
    },
  };
}

export const CATEGORY_ORDER = ['Produce', 'Meat & Fish', 'Dairy & Eggs', 'Bakery', 'Pantry', 'Spices & Condiments', 'Other'];

export function groupByCategory<T extends { category: string }>(items: readonly T[]): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const cat = item.category || 'Other';
    groups.set(cat, [...(groups.get(cat) ?? []), item]);
  }
  const rank = (c: string) => {
    const i = CATEGORY_ORDER.indexOf(c);
    return i === -1 ? CATEGORY_ORDER.length - 1 : i;
  };
  return [...groups.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]));
}

/**
 * What checking off a shopping item means for the pantry: bring back a
 * finished item with the same name, leave an item you already have alone,
 * or add a new one.
 */
export type PantryRestock =
  | { action: 'restock'; item: PantryItem }
  | { action: 'have'; item: PantryItem }
  | { action: 'create' };

export function planPantryRestock(pantry: readonly PantryItem[], name: string): PantryRestock {
  const key = normalizeIngredientName(name);
  const same = pantry.filter((p) => normalizeIngredientName(p.name) === key);
  const active = same.find((p) => !p.usedUp);
  if (active) return { action: 'have', item: active };
  const finished = same.find((p) => p.usedUp);
  return finished ? { action: 'restock', item: finished } : { action: 'create' };
}

/**
 * The shopping list as a plain-text email: one heading per group, one
 * "- name (amount)" line per item. Only the given groups are included, so
 * the caller decides what's in it (normally what's still to buy).
 */
export function shoppingListEmail(
  title: string,
  groups: ReadonlyArray<readonly [string, ReadonlyArray<Pick<ShoppingItem, 'name' | 'quantity' | 'unit'>>]>,
): { subject: string; body: string } {
  const count = groups.reduce((n, [, items]) => n + items.length, 0);
  const sections = groups
    .filter(([, items]) => items.length > 0)
    .map(([group, items]) => {
      const lines = items.map((i) => {
        const amount = [i.quantity === null ? '' : formatQuantity(i.quantity), i.unit.trim()].filter(Boolean).join(' ');
        return `- ${i.name}${amount ? ` (${amount})` : ''}`;
      });
      return `${group}\n${lines.join('\n')}`;
    });
  return {
    subject: `${title} (${count} ${count === 1 ? 'item' : 'items'})`,
    body: sections.length ? `${sections.join('\n\n')}\n` : 'Nothing to buy.\n',
  };
}

/** A mailto: link. Spaces are %20, not "+", which mail apps show literally. */
export function mailtoHref(to: string, subject: string, body: string): string {
  return `mailto:${encodeURIComponent(to.trim()).replace(/%40/g, '@')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

// ---------------------------------------------------------------------------
// Tidying entries: one style for every item on the list
// ---------------------------------------------------------------------------

/**
 * First letter capitalized ("olive oil" → "Olive oil"). The rest is kept as
 * typed so brand names survive ("Trader Joe's", "McCormick"), except a name
 * typed in capitals, which becomes sentence case ("LEMONS" → "Lemons").
 * A name starting with a number or symbol is left alone ("2% milk").
 */
export function capitalizeName(name: string): string {
  let s = name.trim().replace(/\s+/g, ' ');
  const letters = s.replace(/[^a-zA-Z]/g, '');
  if (letters.length > 4 && letters === letters.toUpperCase()) s = s.toLowerCase();
  // Only when it starts with a letter: "2% milk" stays as it is.
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Close to a kitchen fraction (eighths) or, for metric, any value. */
const niceEighths = (n: number) => Math.abs(n * 8 - Math.round(n * 8)) < 0.02;

/** Step up to the next unit once the amount reaches it: 16 oz → 1 lb, 3 tsp → 1 tbsp. */
/** `min`: smallest amount worth writing in the bigger unit (1/4 cup reads better than 4 tbsp). */
const STEP_UP: Record<string, { to: string; per: number; min: number; nice: (n: number) => boolean }> = {
  oz: { to: 'lb', per: 16, min: 1, nice: niceEighths },
  g: { to: 'kg', per: 1000, min: 1, nice: () => true },
  ml: { to: 'l', per: 1000, min: 1, nice: () => true },
  tsp: { to: 'tbsp', per: 3, min: 1, nice: niceEighths },
  tbsp: { to: 'cup', per: 16, min: 0.25, nice: niceEighths },
  quart: { to: 'gallon', per: 4, min: 1, nice: niceEighths },
};

/**
 * One spelling per unit ("lbs", "pounds" → "lb"; "Tablespoons" → "tbsp") and,
 * when the amount reads better in a bigger unit of the same kind, converts it:
 * 24 oz → 1 1/2 lb, 6 tsp → 2 tbsp, 8 tbsp → 1/2 cup, 1500 g → 1.5 kg.
 * Only steps up when the result is a clean amount, never mixes weight and volume.
 */
export function tidyAmount(quantity: number | null, unit: string): { quantity: number | null; unit: string } {
  let u: string = unit.trim() ? (convertibleUnit(unit) ?? normalizeUnit(unit)) : '';
  if (quantity === null || !(quantity > 0)) return { quantity, unit: u };
  let q: number = quantity;
  for (let guard = 0; guard < 4; guard++) {
    const step = STEP_UP[u];
    if (!step) break;
    const next: number = q / step.per;
    if (next < step.min || !step.nice(next)) break;
    q = next;
    u = step.to;
  }
  return { quantity: round(q, 3), unit: u };
}

/** Applies the house style to a shopping entry's name and amount. */
export function tidyShoppingEntry<T extends { name: string; quantity: number | null; unit: string }>(item: T): T {
  return { ...item, name: capitalizeName(item.name), ...tidyAmount(item.quantity, item.unit) };
}
