const NEGATION =
  /\b(?:don['’]?t|do not|not|no|never|without|jangan|tanpa|tidak)\b/i;
const DECLINED = new RegExp(`${NEGATION.source}\\s+(?:\\w+\\s+)?$`, "i");
const CLAUSE_BREAK =
  /[.!?;\n]|\b(?:but|then|instead|however|tapi|tetapi|lalu|namun)\b/gi;
const DISJUNCTION = /\b(?:or|nor|atau)\b/i;
const IMPERATIVE_DECLINE_PHRASES = [
  "don['’]?t",
  "do\\s+not",
  "not",
  "no",
  "never",
  "without",
  "hold\\s+off",
  "jangan",
  "tanpa",
  "tidak\\s+(?:usah|perlu)",
  "(?:en)?gak\\s+usah",
  "n?ga\\s+usah",
  "nggak\\s+usah",
  "gausah",
  "tak\\s+usah",
];
const IMPERATIVE_DECLINE = new RegExp(
  `\\b(?:${IMPERATIVE_DECLINE_PHRASES.join("|")})\\b`,
  "gi",
);
const RHETORICAL_WHY_PREFIX = /\bwhy\s+$/i;
const DESCRIPTIVE_AUX_PREFIX =
  /\b(?:did|does|is|was|were|has|have|had|could|would|will)\s+$/i;
const PROGRESSIVE_STATUS_PREFIX =
  /\b(?:is|are|was|were|been|still|currently)\s+$/i;
const DESCRIPTIVE_NEGATION_PHRASES = [
  "(?:did|does|is|was|were|has|have|had|could|would|will)\\s+not",
  "(?:didn|doesn|isn|wasn|weren|hasn|haven|hadn|couldn|wouldn|won|can)['’]?t",
  "cannot",
  "failed\\s+to",
  "unable\\s+to",
  "tidak",
  "belum",
  "gagal",
];
const DESCRIPTIVE_NEGATION = new RegExp(
  `\\b(?:${DESCRIPTIVE_NEGATION_PHRASES.join("|")})\\b`,
  "gi",
);
const RUN_VERB_WORDS = [
  "execute[sd]?",
  "executing",
  "re-?run",
  "run",
  "running",
  "start",
  "jalankan",
  "jalanin",
  "menjalankan",
  "dijalankan",
  "eksekusi",
  "dieksekusi",
];
const RUN_VERB = new RegExp(`\\b(?:${RUN_VERB_WORDS.join("|")})\\b`, "gi");
const PROGRESSIVE_RUN_VERB = /^(?:running|executing)$/i;

function clauseAround(text: string, index: number, length: number) {
  let start = 0;
  let end = text.length;
  for (const brk of text.matchAll(CLAUSE_BREAK)) {
    if (brk.index < index) start = brk.index + brk[0].length;
    else if (brk.index >= index + length) {
      end = brk.index;
      break;
    }
  }
  return {
    before: text.slice(start, index),
    after: text.slice(index + length, end),
  };
}

function isDeclinedInList(before: string, after: string): boolean {
  const negation = NEGATION.exec(before);
  if (negation === null) return false;
  const listed = before.slice(negation.index + negation[0].length);
  return (
    /\b(?:or|nor|atau)\s+$/i.test(listed) ||
    (listed.includes(",") && DISJUNCTION.test(after))
  );
}

function isDeclinedInClause(before: string): boolean {
  const negations = [...before.matchAll(new RegExp(NEGATION.source, "gi"))];
  const negation = negations.at(-1);
  if (negation === undefined) return false;
  return !/,|\b(?:and|dan)\b/i.test(
    before.slice(negation.index + negation[0].length),
  );
}

function isRealImperativeNegation(
  before: string,
  match: RegExpExecArray,
): boolean {
  const prefix = before.slice(0, match.index);
  if (RHETORICAL_WHY_PREFIX.test(prefix)) return false;
  if (match[0].toLowerCase() === "not" && DESCRIPTIVE_AUX_PREFIX.test(prefix)) {
    return false;
  }
  return true;
}

function isImperativelyDeclined(before: string, after: string): boolean {
  const matches = [...before.matchAll(IMPERATIVE_DECLINE)].filter((match) =>
    isRealImperativeNegation(before, match),
  );
  const first = matches[0];
  const last = matches.at(-1);
  if (first === undefined || last === undefined) return false;
  const listed = before.slice(first.index + first[0].length);
  if (
    /\b(?:or|nor|atau)\s+$/i.test(listed) ||
    (listed.includes(",") && DISJUNCTION.test(after))
  ) {
    return true;
  }
  return !/,|\b(?:and|dan)\b/i.test(
    before.slice(last.index + last[0].length),
  );
}

function isDescriptivelyNegated(before: string): boolean {
  const matches = [...before.matchAll(DESCRIPTIVE_NEGATION)];
  const last = matches.at(-1);
  if (last === undefined) return false;
  return !/,|\b(?:and|dan)\b/i.test(before.slice(last.index + last[0].length));
}

/**
 * Whether the text asks for an action the pattern names: some mention of it the
 * caller accepts is not declined by "do not", "without" or a negated list it ends.
 */
export function asksFor(
  text: string,
  action: RegExp,
  accepts: (match: RegExpExecArray) => boolean = () => true,
): boolean {
  let pattern = action;
  if (!action.global) {
    pattern = new RegExp(action.source, `${action.flags}g`);
  }
  return [...text.matchAll(pattern)].some((match) => {
    if (!accepts(match)) return false;
    if (DECLINED.test(text.slice(Math.max(0, match.index - 24), match.index)))
      return false;
    const { before, after } = clauseAround(text, match.index, match[0].length);
    return !isDeclinedInList(before, after) && !isDeclinedInClause(before);
  });
}

/**
 * Returns true when the engineer explicitly declines running or executing a
 * runbook (for example "do not execute yet" or "jangan jalankan dulu"), while
 * ignoring descriptive symptom statements such as "nginx did not start".
 */
export function declinesRunbookExecution(text: string): boolean {
  let sawDecline = false;
  for (const match of text.matchAll(RUN_VERB)) {
    const { before, after } = clauseAround(text, match.index, match[0].length);
    const isProgressive = PROGRESSIVE_RUN_VERB.test(match[0]);
    if (isProgressive && PROGRESSIVE_STATUS_PREFIX.test(before)) {
      continue;
    }
    if (isImperativelyDeclined(before, after)) {
      sawDecline = true;
      continue;
    }
    if (isProgressive || isDescriptivelyNegated(before)) {
      continue;
    }
    return false;
  }
  return sawDecline;
}
