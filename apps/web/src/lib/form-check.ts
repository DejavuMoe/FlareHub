/**
 * Field-level validation. A form checks its values against the same zod schema the server uses (from
 * `@flarehub/shared`), and shows each problem next to its field once the user tries to submit; after that the
 * messages follow the values as they are fixed. Problems the server reports (400 `issues`) land on the same
 * fields and go away as soon as that field is changed. Whatever no field shows is listed by `ErrorNotice`.
 *
 *   const check = useFormCheck(CreateRoleSchema, { name, description, capabilities }, save.error);
 *   <form noValidate onSubmit={check.submit((role) => save.mutate(role))}>
 *     <Input label={t('name')} {...check.field('name')} value={name} onChange={…} />
 *     <ErrorNotice error={save.error} fields={check.shownAt} />
 */
import { fieldIssues, type FieldIssue } from '@flarehub/shared';
import type { TFunction } from 'i18next';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { z } from 'zod';
import { ApiError } from './api';

export type { FieldIssue };

/** The field problems of a 400 the server answered with `issues` (other errors have none). */
export function serverIssues(error: unknown): FieldIssue[] {
  if (!(error instanceof ApiError) || error.status !== 400 || !Array.isArray(error.details.issues)) return [];
  return error.details.issues.filter((issue): issue is FieldIssue =>
    Boolean(issue) && typeof issue === 'object' && typeof (issue as FieldIssue).path === 'string' && typeof (issue as FieldIssue).code === 'string');
}

/** True when the error is field problems only, every one of them shown at a field. */
export function allShownAtFields(error: unknown, fields: (path: string) => boolean) {
  const issues = serverIssues(error);
  return issues.length > 0 && issues.every((issue) => fields(issue.path));
}

const NUMERIC = new Set(['number', 'int', 'bigint']);

/** The problem in the user's language: by its custom key, else by the zod code and its limits. */
export function issueText(t: TFunction, issue: FieldIssue): string {
  const key = issue.params?.key;
  if (typeof key === 'string') {
    const text = t('fv_' + key, { ...issue.params, defaultValue: '' });
    if (text) return text;
  }
  const count = issue.code === 'too_small' ? issue.minimum : issue.maximum;
  switch (issue.code) {
    case 'too_small':
    case 'too_big': {
      const low = issue.code === 'too_small';
      if (issue.origin === 'string') {
        if (low && count === 1) return t('fv_required');
        return t(issue.exact ? 'fv_exactChars' : low ? 'fv_minChars' : 'fv_maxChars', { count });
      }
      if (issue.origin === 'array' || issue.origin === 'set') return t(low ? 'fv_minItems' : 'fv_maxItems', { count });
      if (issue.origin && NUMERIC.has(issue.origin)) {
        const exclusive = issue.inclusive === false;
        return t(low ? (exclusive ? 'fv_above' : 'fv_atLeast') : (exclusive ? 'fv_below' : 'fv_atMost'), { value: count });
      }
      return t('fv_invalid');
    }
    case 'invalid_format': {
      const text = issue.format ? t('fv_fmt_' + issue.format, { defaultValue: '' }) : '';
      return text || t('fv_format');
    }
    case 'invalid_type':
      if (issue.expected === 'int') return t('fv_integer');
      if (issue.expected === 'number') return t('fv_number');
      return t('fv_required');
    case 'invalid_value':
    case 'invalid_union':
      return t('fv_choice');
    case 'unrecognized_keys':
      return t('fv_unknownKeys', { keys: issue.keys?.join(', ') ?? '' });
    default:
      return t('fv_invalid');
  }
}

/** True when an issue at `path` belongs to the field `field` (the field itself or a value inside it). */
export function underField(path: string, field: string) {
  return path === field || path.startsWith(field + '.');
}

function valueAt(value: unknown, path: string): unknown {
  if (!path) return value;
  let current = value;
  for (const segment of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface FormCheck<Output> {
  /** The message for a field (or anything inside it), if there is one to show. */
  error: (path: string) => string | undefined;
  /** `error` and `aria-invalid` for an input; spread onto Kumo `Input`, `InputArea`, `SensitiveInput`. */
  field: (path: string) => { error?: string; 'aria-invalid'?: true };
  /**
   * A submit handler: when the values pass, `send` gets the parsed ones (trimmed, defaults filled in); when they
   * do not, the problems appear and focus moves to the first one. Takes the form event, or nothing (a row saved
   * with Enter).
   */
  submit: (send: (data: Output) => void) => (event?: { preventDefault: () => void; currentTarget?: unknown }) => void;
  /** Whether a problem at `path` is shown at a field (for `ErrorNotice`'s `fields`). */
  shownAt: (path: string) => boolean;
  /** Whether the values pass the schema. */
  valid: boolean;
  /** Forget the attempt, e.g. when the form starts over with other values. */
  reset: () => void;
}

/**
 * @param fields the fields this form shows; by default every top-level key of `values`.
 * @param container where to look for the first invalid field when there is no form event (an inline row).
 */
export function useFormCheck<S extends z.ZodType>(schema: S, values: z.input<S>, serverError?: unknown, options: {
  fields?: readonly string[];
  container?: RefObject<HTMLElement | null>;
} = {}): FormCheck<z.output<S>> {
  const { t } = useTranslation();
  const [attempted, setAttempted] = useState(false);
  const [sent, setSent] = useState<{ values: unknown }>();
  const [focusRequest, setFocusRequest] = useState(0);
  const root = useRef<HTMLElement | null>(null);

  const parsed = schema.safeParse(values);
  const local = parsed.success ? [] : fieldIssues(parsed.error.issues);
  const fields = options.fields ?? (values && typeof values === 'object' ? Object.keys(values) : []);
  const shownAt = (path: string) => fields.some((field) => underField(path, field));
  // A problem the server found stays until its field is changed.
  const remote = serverIssues(serverError).filter((issue) =>
    shownAt(issue.path) && (!sent || same(valueAt(values, issue.path), valueAt(sent.values, issue.path))));
  const visible = [...(attempted ? local : []), ...remote];

  const error = (path: string) => {
    const issue = visible.find((item) => underField(item.path, path));
    if (!issue) return undefined;
    // "At least 2 characters" for a field left empty reads better as "Required".
    const value = valueAt(values, issue.path);
    const empty = issue.code === 'too_small' && issue.origin === 'string' && typeof value === 'string' && !value.trim();
    return issueText(t, empty ? { ...issue, minimum: 1, exact: false } : issue);
  };

  const remoteKey = remote.map((issue) => issue.path).join('|');
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new server error refocuses even when it names the same fields
  useEffect(() => {
    if (remoteKey) setFocusRequest((n) => n + 1);
  }, [serverError, remoteKey]);
  useEffect(() => {
    if (!focusRequest) return;
    const scope = options.container?.current ?? root.current;
    const target = scope?.querySelector<HTMLElement>('[aria-invalid="true"], [data-fh-invalid-target]');
    if (!target) return;
    const control = target.dataset.fhInvalidTarget ? document.getElementById(target.dataset.fhInvalidTarget) : target;
    control?.focus();
  }, [focusRequest, options.container]);

  return {
    error,
    field: (path) => {
      const message = error(path);
      return message ? { error: message, 'aria-invalid': true } : {};
    },
    submit: (send) => (event) => {
      event?.preventDefault();
      if (event?.currentTarget instanceof HTMLElement) root.current = event.currentTarget;
      setAttempted(true);
      const result = schema.safeParse(values);
      if (!result.success) {
        setFocusRequest((n) => n + 1);
        return;
      }
      setSent({ values });
      send(result.data);
    },
    shownAt,
    valid: parsed.success,
    reset: () => {
      setAttempted(false);
      setSent(undefined);
    },
  };
}
