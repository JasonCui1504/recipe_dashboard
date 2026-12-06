import { useId, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { addDays, formatDay, toIsoDate } from '../../shared/dates';
import { guessCategory, normalizeIngredientName, splitAmountFromName } from '../../shared/ingredients';
import { collectMissingIngredients, matchRecipes, type RecipeMatch } from '../../shared/matching';
import { describeIngredient, formatQuantity, parseQuantity } from '../../shared/quantity';
import { DIFFICULTIES, type PantryInput, type PantryItem } from '../../shared/schema';
import { collectTags, totalMinutes } from '../../shared/search';
import { groupByCategory } from '../../shared/shopping';
import { api, ApiError, errorMessage } from '../api';
import { capitalize, EmptyState, ErrorState, formatMinutes, Loading, Modal, PageHeader } from '../components/common';
import { IconCart, IconCheck, IconClose, IconEdit, IconPlus, IconTrash } from '../components/Icons';
import { useConfirm, useDocumentTitle, useLoader, useRecipes, useToast } from '../state';

interface PantryFormState {
  name: string;
  quantity: string;
  unit: string;
  category: string;
  expiresOn: string;
  notes: string;
}
const emptyForm: PantryFormState = { name: '', quantity: '', unit: '', category: '', expiresOn: '', notes: '' };

function toInput(f: PantryFormState, usedUp = false): { input?: PantryInput; error?: string } {
  if (!f.name.trim()) return { error: 'Give the item a name.' };
  let quantity: number | null = null;
  if (f.quantity.trim()) {
    quantity = parseQuantity(f.quantity);
    if (quantity === null) return { error: `Couldn’t read the quantity “${f.quantity}”. Use a number like 2 or 1 1/2.` };
  }
  return {
    input: {
      name: f.name.trim(),
      quantity,
      unit: f.unit.trim(),
      category: f.category.trim() || guessCategory(f.name),
      expiresOn: f.expiresOn || null,
      notes: f.notes.trim(),
      usedUp,
    },
  };
}

function PantryFields({
  form,
  setForm,
  idPrefix,
  hideName = false,
}: {
  form: PantryFormState;
  setForm: (f: PantryFormState) => void;
  idPrefix: string;
  hideName?: boolean;
}) {
  const field = (k: keyof PantryFormState) => ({
    value: form[k],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value }),
    id: `${idPrefix}-${k}`,
  });
  return (
    <div className="pantry-fields">
      {!hideName && (
        <label className="field field-grow">
          <span className="label">Ingredient *</span>
          <input {...field('name')} maxLength={120} placeholder="e.g. eggs" />
        </label>
      )}
      <label className="field field-qty">
        <span className="label">Quantity</span>
        <input {...field('quantity')} inputMode="decimal" />
      </label>
      <label className="field field-unit">
        <span className="label">Unit</span>
        <input {...field('unit')} maxLength={30} />
      </label>
      <label className="field">
        <span className="label">Category</span>
        <input {...field('category')} maxLength={40} placeholder="Auto" list="pantry-categories" />
      </label>
      <label className="field">
        <span className="label">Expires</span>
        <input {...field('expiresOn')} type="date" />
      </label>
      <label className="field field-grow">
        <span className="label">Notes</span>
        <input {...field('notes')} maxLength={500} />
      </label>
    </div>
  );
}

export function Pantry() {
  useDocumentTitle('Pantry');
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab = tabParam === 'cook' || tabParam === 'missing' ? tabParam : 'inventory';
  const pantry = useLoader(() => api.pantry.list(), []);

  return (
    <div className="page">
      <PageHeader title="Pantry" kicker="What you have on hand" />
      <div className="tabs" role="tablist" aria-label="Pantry views">
        <button type="button" role="tab" id="tab-inventory" aria-controls="panel-inventory" aria-selected={tab === 'inventory'} className="tab" onClick={() => setParams({}, { replace: true })}>
          Inventory
        </button>
        <button type="button" role="tab" id="tab-cook" aria-controls="panel-cook" aria-selected={tab === 'cook'} className="tab" onClick={() => setParams({ tab: 'cook' }, { replace: true })}>
          What can I cook?
        </button>
        <button type="button" role="tab" id="tab-missing" aria-controls="panel-missing" aria-selected={tab === 'missing'} className="tab" onClick={() => setParams({ tab: 'missing' }, { replace: true })}>
          Missing<span className="hide-narrow"> ingredients</span>
        </button>
      </div>
      {pantry.loading && !pantry.data ? (
        <Loading />
      ) : pantry.error ? (
        <ErrorState message={pantry.error} onRetry={pantry.reload} />
      ) : tab === 'inventory' ? (
        <div role="tabpanel" id="panel-inventory" aria-labelledby="tab-inventory">
          <Inventory items={pantry.data ?? []} setItems={(fn) => pantry.setData(fn)} />
        </div>
      ) : tab === 'cook' ? (
        <div role="tabpanel" id="panel-cook" aria-labelledby="tab-cook">
          <WhatCanICook pantry={pantry.data ?? []} />
        </div>
      ) : (
        <div role="tabpanel" id="panel-missing" aria-labelledby="tab-missing">
          <MissingIngredients pantry={pantry.data ?? []} setPantry={(fn) => pantry.setData(fn)} />
        </div>
      )}
    </div>
  );
}

const STRIKE_MS = 520;
const prefersReducedMotion = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function stripMeta(item: PantryItem): PantryInput {
  const { id: _i, createdAt: _c, updatedAt: _u, ...input } = item;
  return input;
}

/**
 * The pantry as a simple list: type what you have (several at once, separated
 * by commas), and strike items off when you finish them. Amounts and dates
 * are optional extras, tucked away under "Add details".
 */
function Inventory({ items, setItems }: { items: PantryItem[]; setItems: (fn: (items: PantryItem[]) => PantryItem[]) => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [text, setText] = useState('');
  const [showDetails, setShowDetails] = useState(false);
  const [form, setForm] = useState<PantryFormState>(emptyForm);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ item: PantryItem; form: PantryFormState; error: string | null } | null>(null);
  const [striking, setStriking] = useState<Set<string>>(new Set());
  const today = toIsoDate(new Date());
  const soon = addDays(today, 3);

  const replace = (item: PantryItem) => setItems((list) => list.map((i) => (i.id === item.id ? item : i)));
  const sortByName = (list: PantryItem[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const names = [...new Set(text.split(/[,\n]/).map((n) => n.trim()).filter(Boolean))];
    if (names.length === 0) return setError('Type something you have, like “eggs”.');
    if (showDetails && names.length > 1) return setError('Details apply to one item at a time — add one item, or hide the details.');
    const inputs: PantryInput[] = [];
    for (const name of names) {
      // "2 lbs chicken" becomes chicken with an amount, so it still matches recipes.
      const typed = splitAmountFromName(name);
      const base = showDetails ? form : emptyForm;
      const withAmount =
        typed.quantity !== null && !base.quantity.trim()
          ? { ...base, name: typed.name, quantity: String(typed.quantity), unit: base.unit || typed.unit }
          : { ...base, name };
      const { input, error: err } = toInput(withAmount);
      if (!input) return setError(err ?? null);
      inputs.push(input);
    }
    try {
      const saved: PantryItem[] = [];
      for (const input of inputs) {
        // Typing something you'd finished brings it back instead of making a duplicate.
        const finishedMatch = items.find((i) => i.usedUp && normalizeIngredientName(i.name) === normalizeIngredientName(input.name));
        saved.push(
          finishedMatch
            ? await api.pantry.update(finishedMatch.id, { ...stripMeta(finishedMatch), ...input, usedUp: false })
            : await api.pantry.create(input),
        );
      }
      setItems((list) => sortByName([...list.filter((i) => !saved.some((c) => c.id === i.id)), ...saved]));
      setText('');
      setForm(emptyForm);
      setShowDetails(false);
      setError(null);
      toast(saved.length === 1 ? `Added ${saved[0].name}.` : `Added ${saved.length} items.`, 'success');
    } catch (err) {
      setError(err instanceof ApiError && err.details.length ? err.details.join(' ') : errorMessage(err));
    }
  };

  const setUsed = async (item: PantryItem, usedUp: boolean) => {
    try {
      const updated = await api.pantry.update(item.id, { ...stripMeta(item), usedUp });
      replace(updated);
      return updated;
    } catch (err) {
      toast(errorMessage(err), 'error');
      return null;
    }
  };

  // Draw the line through first, then move the item to "Finished".
  const strike = (item: PantryItem) => {
    if (striking.has(item.id)) return;
    setStriking((s) => new Set(s).add(item.id));
    window.setTimeout(
      async () => {
        const updated = await setUsed(item, true);
        setStriking((s) => {
          const next = new Set(s);
          next.delete(item.id);
          return next;
        });
        if (updated) toast(`Finished ${item.name}.`, 'info', { label: 'Undo', onClick: () => void setUsed(updated, false) });
      },
      prefersReducedMotion() ? 0 : STRIKE_MS,
    );
  };

  // Several at once from the "Used something up?" search; one Undo restores them all.
  const markUsed = async (list: PantryItem[]) => {
    const done: PantryItem[] = [];
    for (const item of list) {
      const updated = await setUsed(item, true);
      if (updated) done.push(updated);
    }
    if (done.length === 0) return false;
    const label = done.length === 1 ? done[0].name : `${done.length} items`;
    toast(`Finished ${label}.`, 'info', {
      label: 'Undo',
      onClick: () => {
        void (async () => {
          for (const item of done) await setUsed(item, false);
        })();
      },
    });
    return done.length === list.length;
  };

  const saveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const { input, error: err } = toInput(editing.form, editing.item.usedUp);
    if (!input) return setEditing({ ...editing, error: err ?? null });
    try {
      replace(await api.pantry.update(editing.item.id, input));
      setEditing(null);
    } catch (err) {
      setEditing({ ...editing, error: errorMessage(err) });
    }
  };

  const remove = async (item: PantryItem) => {
    const ok = await confirm({ title: `Remove ${item.name}?`, message: <p>It will be deleted from your pantry list.</p>, confirmLabel: 'Remove', danger: true });
    if (!ok) return;
    try {
      await api.pantry.remove(item.id);
      setItems((list) => list.filter((i) => i.id !== item.id));
      setEditing(null);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const active = items.filter((i) => !i.usedUp);
  const finished = sortByName(items.filter((i) => i.usedUp));
  const categories = [...new Set(items.map((i) => i.category).filter(Boolean))];

  const clearFinished = async () => {
    const ok = await confirm({
      title: 'Clear finished items?',
      message: <p>{finished.length} finished item{finished.length === 1 ? '' : 's'} will be removed from the list. You can always add them again.</p>,
      confirmLabel: 'Clear finished',
      danger: true,
    });
    if (!ok) return;
    try {
      for (const item of finished) await api.pantry.remove(item.id);
      setItems((list) => list.filter((i) => !i.usedUp));
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const openEdit = (item: PantryItem) =>
    setEditing({
      item,
      error: null,
      form: {
        name: item.name,
        quantity: item.quantity === null ? '' : formatQuantity(item.quantity),
        unit: item.unit,
        category: item.category,
        expiresOn: item.expiresOn ?? '',
        notes: item.notes,
      },
    });

  return (
    <>
      <form className="card form pantry-add" onSubmit={add} aria-labelledby="add-pantry-title">
        <h2 id="add-pantry-title" className="section-title small-title">
          What’s in your kitchen?
        </h2>
        <div className="pantry-add-row">
          <label className="field field-grow">
            <span className="visually-hidden">Add to pantry</span>
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="eggs, spinach, rice…" aria-describedby="pantry-add-hint" />
          </label>
          <button type="submit" className="btn btn-primary">
            <IconPlus size={18} /> Add
          </button>
        </div>
        <p id="pantry-add-hint" className="hint">
          Separate several items with commas. No need to measure anything — strike items off when they’re finished.{' '}
          <button type="button" className="btn btn-link small inline-link" aria-expanded={showDetails} onClick={() => setShowDetails((s) => !s)}>
            {showDetails ? 'Hide details' : 'Add details (amount, expiry…)'}
          </button>
        </p>
        {showDetails && <PantryFields form={form} setForm={setForm} idPrefix="add" hideName />}
        <datalist id="pantry-categories">
          {categories.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </form>

      {active.length > 0 && <UsedUpSearch items={active} onMarkUsed={markUsed} />}

      {active.length === 0 ? (
        <EmptyState title={finished.length ? 'Everything’s finished' : 'Your pantry list is empty'}>
          <p>Add what you have — it powers “What can I cook?” and the grocery plan.</p>
        </EmptyState>
      ) : (
        <div className="pantry-groups">
          {groupByCategory(active).map(([category, list]) => (
            <section key={category} className="pantry-group" aria-label={category}>
              <h2 className="group-title">{category}</h2>
              <ul className="pantry-list">
                {list.map((item) => {
                  const expired = item.expiresOn && item.expiresOn < today;
                  const expiring = !expired && item.expiresOn && item.expiresOn <= soon;
                  const isStriking = striking.has(item.id);
                  return (
                    <li key={item.id} className={`pantry-item ${isStriking ? 'is-striking' : ''}`}>
                      <button
                        type="button"
                        className="strike-btn"
                        onClick={() => strike(item)}
                        aria-label={`Finished ${item.name}`}
                        title="Finished? Strike it off"
                        disabled={isStriking}
                      >
                        <span className="strike-circle" aria-hidden="true">
                          <IconCheck size={13} />
                        </span>
                        <span className="pantry-name">{item.name}</span>
                      </button>
                      <span className="pantry-meta">
                        {item.quantity !== null && (
                          <span className="muted small">
                            {formatQuantity(item.quantity)} {item.unit}
                          </span>
                        )}
                        {item.expiresOn && (
                          <span className={`badge ${expired ? 'badge-warn' : expiring ? 'badge-soon' : ''}`}>
                            {expired ? 'Expired' : expiring ? 'Use soon' : 'Use by'} {formatDay(item.expiresOn, { month: 'short', day: 'numeric' })}
                          </span>
                        )}
                        <button type="button" className="icon-btn small-icon pantry-edit" aria-label={`Edit ${item.name}`} onClick={() => openEdit(item)}>
                          <IconEdit size={16} />
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}

      {finished.length > 0 && (
        <section className="section finished" aria-labelledby="finished-title">
          <div className="section-head">
            <h2 id="finished-title" className="group-title">
              Finished ({finished.length})
            </h2>
            <button type="button" className="btn btn-link small" onClick={clearFinished}>
              Clear finished
            </button>
          </div>
          <ul className="finished-list">
            {finished.map((item) => (
              <li key={item.id} className="finished-item">
                <s className="finished-name">{item.name}</s>
                <button type="button" className="btn btn-link small" onClick={() => void setUsed(item, false)} aria-label={`Restock ${item.name}`}>
                  Restock
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Modal open={editing !== null} onClose={() => setEditing(null)} title="Edit pantry item">
        {editing && (
          <form className="form" onSubmit={saveEdit}>
            <PantryFields form={editing.form} setForm={(f) => setEditing({ ...editing, form: f })} idPrefix="edit" />
            {editing.error && (
              <p className="form-error" role="alert">
                {editing.error}
              </p>
            )}
            <div className="dialog-actions">
              <button type="button" className="btn btn-ghost btn-danger-text" onClick={() => remove(editing.item)}>
                <IconTrash size={18} /> Remove
              </button>
              <span className="spacer" />
              <button type="button" className="btn btn-ghost" onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary">
                Save
              </button>
            </div>
          </form>
        )}
      </Modal>
    </>
  );
}

function WhatCanICook({ pantry }: { pantry: PantryItem[] }) {
  const { recipes } = useRecipes();
  const toast = useToast();
  const [countOptional, setCountOptional] = useState(false);
  const [assumeStaples, setAssumeStaples] = useState(true);
  const [maxMinutes, setMaxMinutes] = useState('');
  const [tag, setTag] = useState('');
  const [difficulty, setDifficulty] = useState('');
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const tags = useMemo(() => collectTags(recipes), [recipes]);

  const matches = useMemo(() => {
    const pool = recipes.filter(
      (r) =>
        (!maxMinutes || totalMinutes(r) <= Number(maxMinutes)) &&
        (!tag || r.tags.some((t) => t.toLowerCase() === tag.toLowerCase())) &&
        (!difficulty || r.difficulty === difficulty) &&
        (!favoritesOnly || r.favorite),
    );
    return matchRecipes(pool, pantry, { countOptional, assumeStaples, today: toIsoDate(new Date()) });
  }, [recipes, pantry, countOptional, assumeStaples, maxMinutes, tag, difficulty, favoritesOnly]);

  const addMissing = async (m: RecipeMatch) => {
    const indexes = m.items.map((it, i) => (it.status === 'missing' ? i : -1)).filter((i) => i >= 0);
    try {
      const r = await api.shopping.fromRecipe(m.recipe.id, m.recipe.servings, false, indexes);
      toast(`Added ${r.added + r.merged} missing ingredient${r.added + r.merged === 1 ? '' : 's'} to your shopping list.`, 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const activePantry = pantry.filter((p) => !p.usedUp).length;

  return (
    <>
      <section className="card match-options" aria-label="Matching options">
        <div className="field-row">
          <label className="field">
            <span className="label">Max total time</span>
            <select value={maxMinutes} onChange={(e) => setMaxMinutes(e.target.value)}>
              <option value="">Any</option>
              <option value="15">15 min</option>
              <option value="30">30 min</option>
              <option value="45">45 min</option>
              <option value="60">1 hour</option>
            </select>
          </label>
          <label className="field">
            <span className="label">Category</span>
            <select value={tag} onChange={(e) => setTag(e.target.value)}>
              <option value="">All</option>
              {tags.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">Difficulty</span>
            <select value={difficulty} onChange={(e) => setDifficulty(e.target.value)}>
              <option value="">Any</option>
              {DIFFICULTIES.map((d) => (
                <option key={d} value={d}>
                  {capitalize(d)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="check-group">
          <label className="check-inline">
            <input type="checkbox" checked={favoritesOnly} onChange={(e) => setFavoritesOnly(e.target.checked)} /> Favorites only
          </label>
          <label className="check-inline">
            <input type="checkbox" checked={assumeStaples} onChange={(e) => setAssumeStaples(e.target.checked)} /> Assume I have pantry staples (salt, oil…)
          </label>
          <label className="check-inline">
            <input type="checkbox" checked={countOptional} onChange={(e) => setCountOptional(e.target.checked)} /> Count optional ingredients as missing
          </label>
        </div>
        <p className="hint">
          Matching compares ingredient names exactly (ignoring case, plurals and a few common synonyms like scallion → green onion). “Salt” doesn’t match
          “garlic salt”. Amounts are ignored: if it’s in your pantry, it counts as having it.
        </p>
      </section>

      {activePantry === 0 ? (
        <EmptyState title="Add pantry items first">
          <p>Switch to the Inventory tab and add what you have.</p>
        </EmptyState>
      ) : matches.length === 0 ? (
        <EmptyState title="No recipes match these filters" />
      ) : (
        <ul className="match-list">
          {matches.map((m) => {
            const have = m.items.filter((i) => i.status === 'have' || i.status === 'assumed-staple');
            const missing = m.items.filter((i) => i.status === 'missing');
            const optional = m.items.filter((i) => i.status === 'optional-missing');
            return (
              <li key={m.recipe.id} className={`match-card verdict-${m.verdict}`}>
                <div className="match-head">
                  <div>
                    <h3>
                      <Link to={`/recipes/${m.recipe.id}`}>{m.recipe.title}</Link>
                    </h3>
                    <p className="muted small">
                      {formatMinutes(totalMinutes(m.recipe))} · {capitalize(m.recipe.difficulty)}
                    </p>
                  </div>
                  <span className={`verdict verdict-${m.verdict}`}>
                    {m.verdict === 'ready' ? 'Ready to cook' : m.verdict === 'almost' ? 'Almost there' : 'Needs shopping'}
                  </span>
                </div>
                <p>{m.summary}</p>
                <details>
                  <summary>Show how this was matched</summary>
                  <div className="match-detail">
                    <div>
                      <h4>You have ({have.length})</h4>
                      <ul>
                        {have.map((it, i) => (
                          <li key={i}>
                            {it.ingredient.name}
                            {it.status === 'have' && it.pantryItem.name.toLowerCase() !== it.ingredient.name.toLowerCase() && (
                              <span className="muted"> — matched “{it.pantryItem.name}”</span>
                            )}
                            {it.status === 'assumed-staple' && <span className="muted"> — assumed staple</span>}
                            {it.status === 'have' && it.warnings.length > 0 && <span className="badge badge-warn">{it.warnings.join('; ')}</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <h4>Missing ({missing.length})</h4>
                      {missing.length === 0 ? (
                        <p className="muted small">Nothing required.</p>
                      ) : (
                        <ul>
                          {missing.map((it, i) => (
                            <li key={i}>{describeIngredient(it.ingredient)}</li>
                          ))}
                        </ul>
                      )}
                      {optional.length > 0 && (
                        <>
                          <h4>Optional, not in pantry</h4>
                          <ul>
                            {optional.map((it, i) => (
                              <li key={i}>{it.ingredient.name}</li>
                            ))}
                          </ul>
                        </>
                      )}
                    </div>
                  </div>
                </details>
                {missing.length > 0 && (
                  <button type="button" className="btn btn-ghost small" onClick={() => addMissing(m)}>
                    <IconCart size={16} /> Add missing to shopping list
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="muted small">Nothing is deducted from your pantry automatically — strike items off (or use “Used something up?”) in the Inventory when you finish them.</p>
    </>
  );
}

/**
 * Every required ingredient that "What can I cook?" says you're missing, in
 * one list: what it's for, and which recipes buying it would make ready.
 */
function MissingIngredients({ pantry, setPantry }: { pantry: PantryItem[]; setPantry: (fn: (items: PantryItem[]) => PantryItem[]) => void }) {
  const { recipes } = useRecipes();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [added, setAdded] = useState<Set<string>>(new Set());

  const missing = useMemo(
    () => collectMissingIngredients(matchRecipes(recipes, pantry, { countOptional: false, assumeStaples: true, today: toIsoDate(new Date()) })),
    [recipes, pantry],
  );

  const toShopping = async (key: string, name: string) => {
    setBusy(key);
    try {
      const r = await api.shopping.add({ name, quantity: null, unit: '', category: guessCategory(name), store: null });
      setAdded((s) => new Set(s).add(key));
      toast(r.merged ? `${name} is already on your shopping list.` : `Added ${name} to your shopping list.`, 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(null);
    }
  };

  const haveIt = async (key: string, name: string) => {
    setBusy(key);
    try {
      const finished = pantry.find((p) => p.usedUp && normalizeIngredientName(p.name) === key);
      const saved = finished
        ? await api.pantry.update(finished.id, { ...stripMeta(finished), usedUp: false })
        : await api.pantry.create({ name, quantity: null, unit: '', category: guessCategory(name), expiresOn: null, notes: '', usedUp: false });
      setPantry((list) => [...list.filter((i) => i.id !== saved.id), saved].sort((a, b) => a.name.localeCompare(b.name)));
      toast(`Added ${name} to your pantry.`, 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(null);
    }
  };

  if (missing.length === 0) {
    return (
      <EmptyState title="Nothing missing">
        <p>You have every required ingredient for all of your recipes (assuming staples like salt and oil).</p>
      </EmptyState>
    );
  }

  return (
    <>
      <p className="muted">
        {missing.length} ingredient{missing.length === 1 ? '' : 's'} missing from your pantry across your recipes, from the “What can I cook?” matching
        (pantry staples assumed, optional ingredients left out). Ingredients that would make a recipe ready to cook come first.
      </p>
      <ul className="missing-list">
        {missing.map((m) => {
          const titles = m.recipes.map((r) => r.title);
          return (
            <li key={m.key} className="missing-item">
              <div className="missing-main">
                <span className="missing-name">{m.name}</span>
                {m.unlocks.length > 0 && (
                  <span className="badge badge-ready">
                    Completes {m.unlocks.length} recipe{m.unlocks.length === 1 ? '' : 's'}
                  </span>
                )}
                <span className="muted small missing-for">
                  For{' '}
                  {m.recipes.slice(0, 3).map((r, i) => (
                    <span key={r.id}>
                      {i > 0 && ', '}
                      <Link to={`/recipes/${r.id}`}>{r.title}</Link>
                    </span>
                  ))}
                  {titles.length > 3 && ` +${titles.length - 3} more`}
                </span>
              </div>
              <div className="missing-actions">
                <button type="button" className="btn btn-ghost small" disabled={busy === m.key || added.has(m.key)} onClick={() => void toShopping(m.key, m.name)}>
                  <IconCart size={16} /> {added.has(m.key) ? 'On the list' : 'Add to shopping list'}
                </button>
                <button type="button" className="btn btn-link small" disabled={busy === m.key} onClick={() => void haveIt(m.key, m.name)} aria-label={`I have ${m.name}`}>
                  I have it
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}


/** Case-insensitive suggestion ranking: names that start with the text, then words that do, then anywhere. */
function suggestItems(items: PantryItem[], query: string, exclude: Set<string>): PantryItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const rank = (name: string) => {
    const n = name.toLowerCase();
    if (n.startsWith(q)) return 0;
    if (n.split(/[\s-]+/).some((w) => w.startsWith(q))) return 1;
    return n.includes(q) ? 2 : -1;
  };
  return items
    .filter((i) => !exclude.has(i.id))
    .map((item) => ({ item, r: rank(item.name) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.item.name.localeCompare(b.item.name))
    .slice(0, 8)
    .map((x) => x.item);
}

/**
 * "Used something up?": type a few letters, pick from the suggestions (click,
 * or arrow keys + Enter), keep going to pick several, then mark them all
 * finished at once.
 */
function UsedUpSearch({ items, onMarkUsed }: { items: PantryItem[]; onMarkUsed: (list: PantryItem[]) => Promise<boolean> }) {
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<PantryItem[]>([]);
  const [highlight, setHighlight] = useState(0);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  // Drop picks that were struck off (or removed) some other way.
  const stillActive = picked.filter((p) => items.some((i) => i.id === p.id));
  const pickedIds = new Set(stillActive.map((p) => p.id));
  const suggestions = suggestItems(items, query, pickedIds);
  const showList = open && query.trim() !== '';
  const active = Math.min(highlight, Math.max(suggestions.length - 1, 0));

  const pick = (item: PantryItem) => {
    setPicked([...stillActive, item]);
    setQuery('');
    setHighlight(0);
    inputRef.current?.focus();
  };
  const unpick = (id: string) => setPicked(stillActive.filter((p) => p.id !== id));

  const submit = async () => {
    if (stillActive.length === 0 || busy) return;
    setBusy(true);
    const ok = await onMarkUsed(stillActive);
    setBusy(false);
    if (ok) setPicked([]);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setHighlight((h) => Math.min(h + 1, suggestions.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (showList && suggestions[active]) pick(suggestions[active]);
      else if (!query.trim()) void submit();
    } else if (e.key === 'Escape') {
      setOpen(false);
    } else if (e.key === 'Backspace' && !query && stillActive.length) {
      setPicked(stillActive.slice(0, -1));
    }
  };

  return (
    <section className="card used-up" aria-labelledby="used-up-title">
      <h2 id="used-up-title" className="section-title small-title">
        Used something up?
      </h2>
      <div className="used-up-row">
        <div className="used-up-box" onClick={() => inputRef.current?.focus()}>
          {stillActive.map((p) => (
            <span key={p.id} className="used-chip">
              {p.name}
              <button
                type="button"
                className="used-chip-x"
                aria-label={`Don’t mark ${p.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  unpick(p.id);
                }}
              >
                <IconClose size={12} />
              </button>
            </span>
          ))}
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHighlight(0);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onBlur={() => window.setTimeout(() => setOpen(false), 120)}
            onKeyDown={onKeyDown}
            placeholder={stillActive.length ? 'Add another…' : 'Start typing, e.g. “egg”…'}
            role="combobox"
            aria-label="Search your pantry for something you used up"
            aria-expanded={showList}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={showList && suggestions[active] ? `${listId}-${suggestions[active].id}` : undefined}
            autoComplete="off"
          />
        </div>
        <button type="button" className="btn btn-primary" disabled={stillActive.length === 0 || busy} onClick={() => void submit()}>
          <IconCheck size={18} /> {stillActive.length > 1 ? `Mark ${stillActive.length} used` : 'Mark used'}
        </button>
      </div>
      {showList && (
        <ul className="used-up-suggestions" id={listId} role="listbox" aria-label="Matching pantry items">
          {suggestions.length === 0 ? (
            <li className="muted small used-up-none">Nothing in your pantry matches “{query.trim()}”.</li>
          ) : (
            suggestions.map((item, i) => (
              <li
                key={item.id}
                id={`${listId}-${item.id}`}
                role="option"
                aria-selected={i === active}
                className={`used-up-option ${i === active ? 'is-active' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setHighlight(i)}
                onClick={() => pick(item)}
              >
                <span>{item.name}</span>
                <span className="muted small">{item.category}</span>
              </li>
            ))
          )}
        </ul>
      )}
      <p className="hint">Pick as many as you like, then mark them all finished at once. Enter picks the highlighted item; Enter on an empty box marks them used.</p>
    </section>
  );
}
