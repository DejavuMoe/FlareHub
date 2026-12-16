/**
 * Lists in rule expressions: what `$name` the caret is on (for completion) and which references the account cannot
 * satisfy. Pure helpers; the editor wires them to the account's lists.
 */
import {
  LIST_EXPRESSION_FIELD, MANAGED_IP_LISTS, listKindForField, type ExpressionListKind, type ListKind,
} from '@flarehub/shared';
import type { ListReference } from './wirefilter';

export interface ListCompletion {
  /** Where the `$` is, and where the name typed so far ends (past the caret, so a choice replaces all of it). */
  from: number;
  to: number;
  /** The name typed so far, without the `$`. */
  query: string;
  /** The field before `in`, when the text reads `<field> in $…`. */
  field?: string;
  /** The list kind that field takes. */
  kind?: ExpressionListKind;
}

/** Whether `text` ends inside a quoted or raw (`r#"…"#`) string, where a `$` is just a character. */
function endsInString(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const raw = /^r(#*)"/.exec(text.slice(i));
    if (raw && (i === 0 || !/[\w.]/.test(text[i - 1]!))) {
      const end = text.indexOf('"' + raw[1], i + raw[0].length);
      if (end < 0) return true;
      i = end + 1 + raw[1]!.length;
      continue;
    }
    if (text[i] === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length) return true;
      i = j + 1;
      continue;
    }
    i++;
  }
  return false;
}

/** The list name being typed at `caret`, or `null` when the caret is not on a `$name`. */
export function listCompletionAt(text: string, caret: number): ListCompletion | null {
  const before = text.slice(0, caret);
  const typed = /\$([A-Za-z0-9_.]*)$/.exec(before);
  if (!typed || endsInString(before.slice(0, typed.index))) return null;
  const rest = /^[A-Za-z0-9_.]*/.exec(text.slice(caret))![0];
  const field = /([A-Za-z][\w.]*)\s+in\s+$/.exec(before.slice(0, typed.index))?.[1];
  const kind = field ? listKindForField(field) : undefined;
  return { from: typed.index, to: caret + rest.length, query: typed[1]!, ...(field ? { field } : {}), ...(kind ? { kind } : {}) };
}

export interface ListChoice {
  name: string;
  kind: ExpressionListKind;
  managed: boolean;
  /** Custom lists only. */
  items?: number;
  description?: string;
}

interface AccountList {
  name: string;
  kind: ListKind;
  num_items: number;
  description: string;
}

/** Lists an expression can reference on this account: its own (redirect lists excluded) and, on Enterprise, the managed IP lists. */
export function expressionLists(lists: readonly AccountList[], enterprise: boolean): ListChoice[] {
  const own = lists.flatMap((list): ListChoice[] => list.kind === 'redirect' ? []
    : [{ name: list.name, kind: list.kind, managed: false, items: list.num_items, description: list.description }]);
  const managed = enterprise ? MANAGED_IP_LISTS.map((name): ListChoice => ({ name, kind: 'ip', managed: true })) : [];
  return [...own, ...managed];
}

/** Choices for a completion: of the field's kind when known, names starting with the query first. */
export function listSuggestions(choices: readonly ListChoice[], completion: Pick<ListCompletion, 'query' | 'kind'>, limit = 8): ListChoice[] {
  const query = completion.query.toLowerCase();
  const fits = choices.filter((choice) => (!completion.kind || choice.kind === completion.kind) && choice.name.toLowerCase().includes(query));
  // `$o` should find `cf.open_proxies` as readily as `office_networks`.
  const starts = (choice: ListChoice) => {
    const name = choice.name.toLowerCase();
    return name.startsWith(query) || (choice.managed && name.slice(3).startsWith(query)) ? 0 : 1;
  };
  return fits.sort((a, b) => starts(a) - starts(b) || Number(a.managed) - Number(b.managed) || a.name.localeCompare(b.name)).slice(0, limit);
}

export type ListProblem =
  | { problem: 'missing'; name: string }
  | { problem: 'redirect'; name: string }
  | { problem: 'managedPlan'; name: string }
  /** The list's kind is matched against another field than the one written. */
  | { problem: 'wrongField'; name: string; kind: ExpressionListKind; field: string; expected: string };

/** References the account cannot satisfy: unknown lists, redirect lists, managed lists below Enterprise, kinds on the wrong field. */
export function listProblems(references: readonly ListReference[], lists: readonly AccountList[], enterprise: boolean): ListProblem[] {
  const problems: ListProblem[] = [];
  const seen = new Set<string>();
  const report = (problem: ListProblem) => {
    const key = problem.problem + ' ' + problem.name;
    if (seen.has(key)) return;
    seen.add(key);
    problems.push(problem);
  };
  for (const { name, field } of references) {
    let kind: ExpressionListKind;
    if ((MANAGED_IP_LISTS as readonly string[]).includes(name)) {
      if (!enterprise) report({ problem: 'managedPlan', name });
      kind = 'ip';
    } else {
      const list = lists.find((item) => item.name === name);
      if (!list) { report({ problem: 'missing', name }); continue; }
      if (list.kind === 'redirect') { report({ problem: 'redirect', name }); continue; }
      kind = list.kind;
    }
    const expected = LIST_EXPRESSION_FIELD[kind];
    if (field && field !== expected) report({ problem: 'wrongField', name, kind, field, expected });
  }
  return problems;
}
