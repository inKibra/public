export type CapabilityLintRule =
  | 'direct-capability-call'
  | 'capabilities-destructure'
  | 'capabilities-alias'
  | 'capabilities-reassignment'
  | 'capabilities-dynamic-access'
  | 'require-capability-alias'
  | 'require-capability-wrapper'
  | 'require-capability-render-use'
  | 'require-capability-non-rooted'
  | 'capability-taxonomy-broad-name'
  | 'capability-taxonomy-render-data-return';

export type CapabilityLintDiagnostic = {
  readonly rule: CapabilityLintRule;
  readonly message: string;
};

const REQUIRE_CAPABILITY_REFERENCE = 'requireCapability';
const CAPABILITIES_ROOT = String.raw`props\s*(?:\.\s*capabilities|\?\.\s*capabilities|\[\s*['"]capabilities['"]\s*\]|\?\.\s*\[\s*['"]capabilities['"]\s*\])`;
const CAPABILITIES_ROOT_ACCESS = String.raw`${CAPABILITIES_ROOT}\s*(?:\.|\?\.)`;
const CAPABILITY_PROPERTY = String.raw`${CAPABILITIES_ROOT_ACCESS}[A-Za-z_$][\w$]*`;
const DECLARATOR_TYPE = String.raw`(?:\s*:\s*[^=;]+)?`;

const CAPABILITY_SLOT_ALIAS = new RegExp(
  String.raw`(?:const|let|var)\s+[A-Za-z_$][\w$]*${DECLARATOR_TYPE}\s*=\s*(?:\(\s*)?${CAPABILITY_PROPERTY}(?:\s*\))?(?:\s|;|$)`,
);
const ROOTED_REQUIRE_CAPABILITY_ARGUMENT = new RegExp(
  String.raw`^(?:\(\s*)?${CAPABILITY_PROPERTY}(?:\s*\))?$`,
);
const CAPABILITY_PROPERTY_MATCH = new RegExp(CAPABILITY_PROPERTY, 'g');
const CAPABILITIES_DESTRUCTURE = new RegExp(
  String.raw`(?:const|let|var)\s*\{[^}]*\}${DECLARATOR_TYPE}\s*=\s*(?:\(\s*)?${CAPABILITIES_ROOT}(?:\s*\))?`,
);
const CAPABILITIES_FROM_PROPS_DESTRUCTURE = new RegExp(
  String.raw`(?:const|let|var)\s*\{[^}]*\bcapabilities\b[^}]*\}${DECLARATOR_TYPE}\s*=\s*(?:\(\s*)?props(?:\s*\))?(?:\s|;|$)|(?:function\s+[A-Za-z_$][\w$]*\s*)?\([^)]*\{[^}]*\bcapabilities\b[^}]*\}[^)]*\)\s*=>?|function\s+[A-Za-z_$][\w$]*\s*\([^)]*\{[^}]*\bcapabilities\b[^}]*\}[^)]*\)`,
);
const CAPABILITIES_ALIAS = new RegExp(
  String.raw`(?:const|let|var)\s+[A-Za-z_$][\w$]*${DECLARATOR_TYPE}\s*=\s*(?:\(\s*)?${CAPABILITIES_ROOT}(?:\s*\))?(?:\s|;|$)`,
);
const CAPABILITIES_REASSIGNMENT = new RegExp(
  String.raw`(?:${CAPABILITIES_ROOT}\s*=|${CAPABILITY_PROPERTY}\s*(?:=|\+=|-=|\*=|/=|\+\+|--)|delete\s+${CAPABILITY_PROPERTY}|Object\s*\.\s*(?:assign|defineProperty)\s*\(\s*${CAPABILITIES_ROOT})`,
);
const CAPABILITIES_DYNAMIC_ACCESS = new RegExp(
  String.raw`${CAPABILITIES_ROOT}\s*(?:\?\.)?\s*\[`,
);
const DECLARATION_PREFIX = new RegExp(
  String.raw`(?:const|let|var)\s+[A-Za-z_$][\w$]*${DECLARATOR_TYPE}\s*=`,
  'g',
);

const APPROVED_HOOK_CALL = /(?:React\.)?(?:useCallback|useEffect)\s*\(/g;
const EVENT_HANDLER_ASSIGNMENT = /\bon[A-Z][A-Za-z0-9_]*\s*=\s*\{?\s*/g;

const BROAD_CAPABILITY_NAME =
  /\bcreateCapability(?:Definition)?\s*(?:<[^;]*?>)?\s*\(\s*(?:\{\s*name\s*:\s*)?['"][^'"]*(?:services?|serviceLocator|native(?:Services?|Platform|Provider|Context)|platform(?:Services?|Provider|Context)|config(?:Provider)?|cache|context|renderData|data|state|session|auth(?:enticatedSession)?)[^'"]*['"]/i;

const RENDER_DATA_CAPABILITY_RETURN =
  /\bcreateCapabilityDefinition\s*<[\s\S]*?,\s*\{[^}]*\b(?:currentUser|user|catalog|subscription|cache|config|context|session|auth|token|state|data|settings|featureFlags)\b[^}]*\}/;

type SourceSpan = {
  readonly start: number;
  readonly end: number;
};

function isIdentifierPart(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_$]/.test(char);
}

function skipWhitespace(source: string, index: number): number {
  let current = index;
  while (current < source.length && /\s/.test(source[current] ?? '')) {
    current += 1;
  }
  return current;
}

function findMatchingDelimiter(
  source: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  let quote: '"' | "'" | '`' | undefined;
  let escaped = false;

  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (quote !== undefined) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === openChar) {
      depth += 1;
    } else if (char === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function findExpressionEnd(source: string, start: number): number {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let quote: '"' | "'" | '`' | undefined;
  let escaped = false;

  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (quote !== undefined) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '(') {
      parenDepth += 1;
      continue;
    }
    if (char === ')') {
      if (parenDepth === 0) return index;
      parenDepth -= 1;
      continue;
    }
    if (char === '{') {
      braceDepth += 1;
      continue;
    }
    if (char === '}') {
      if (braceDepth === 0) return index;
      braceDepth -= 1;
      continue;
    }
    if (char === '[') {
      bracketDepth += 1;
      continue;
    }
    if (char === ']') {
      if (bracketDepth === 0) return index;
      bracketDepth -= 1;
      continue;
    }
    if (
      parenDepth === 0 &&
      braceDepth === 0 &&
      bracketDepth === 0 &&
      (char === ',' || char === ';' || char === '\n')
    ) {
      return index;
    }
  }
  return source.length;
}

function readFunctionSpan(
  source: string,
  start: number,
): SourceSpan | undefined {
  let current = skipWhitespace(source, start);
  if (
    source.startsWith('async', current) &&
    !isIdentifierPart(source[current + 5])
  ) {
    current = skipWhitespace(source, current + 5);
  }
  if (
    source.startsWith('function', current) &&
    !isIdentifierPart(source[current + 8])
  ) {
    const paramsOpen = source.indexOf('(', current + 8);
    if (paramsOpen < 0) return undefined;
    const paramsClose = findMatchingDelimiter(source, paramsOpen, '(', ')');
    if (paramsClose < 0) return undefined;
    const bodyOpen = skipWhitespace(source, paramsClose + 1);
    if (source[bodyOpen] !== '{') return undefined;
    const bodyClose = findMatchingDelimiter(source, bodyOpen, '{', '}');
    return bodyClose < 0 ? undefined : { start: bodyOpen + 1, end: bodyClose };
  }

  let paramsEnd: number;
  if (source[current] === '(') {
    paramsEnd = findMatchingDelimiter(source, current, '(', ')');
  } else if (/[A-Za-z_$]/.test(source[current] ?? '')) {
    paramsEnd = current + 1;
    while (isIdentifierPart(source[paramsEnd])) paramsEnd += 1;
    paramsEnd -= 1;
  } else {
    return undefined;
  }
  if (paramsEnd < 0) return undefined;
  const arrow = skipWhitespace(source, paramsEnd + 1);
  if (!source.startsWith('=>', arrow)) return undefined;
  const bodyStart = skipWhitespace(source, arrow + 2);
  if (source[bodyStart] === '{') {
    const bodyClose = findMatchingDelimiter(source, bodyStart, '{', '}');
    return bodyClose < 0 ? undefined : { start: bodyStart + 1, end: bodyClose };
  }
  return { start: bodyStart, end: findExpressionEnd(source, bodyStart) };
}

function collectApprovedRequireSpans(source: string): SourceSpan[] {
  const spans: SourceSpan[] = [];
  for (const match of source.matchAll(APPROVED_HOOK_CALL)) {
    const before = source[match.index - 1];
    if (isIdentifierPart(before) || before === '.') {
      continue;
    }
    const callOpen = source.indexOf('(', match.index);
    const span = readFunctionSpan(source, callOpen + 1);
    if (span !== undefined) spans.push(span);
  }
  for (const match of source.matchAll(EVENT_HANDLER_ASSIGNMENT)) {
    const span = readFunctionSpan(source, match.index + match[0].length);
    if (span !== undefined) spans.push(span);
  }
  return spans;
}

function isInsideSpan(index: number, spans: readonly SourceSpan[]): boolean {
  return spans.some((span) => index >= span.start && index < span.end);
}

function skipTypeAssertionSuffix(source: string, index: number): number {
  let current = skipWhitespace(source, index);
  while (
    source.startsWith('as ', current) ||
    source.startsWith('satisfies ', current)
  ) {
    const close = source.indexOf(')', current);
    if (close < 0) return current;
    current = skipWhitespace(source, close + 1);
  }
  return current;
}

function isExportedDeclaration(source: string, index: number): boolean {
  const lineStart = source.lastIndexOf('\n', index) + 1;
  return /^\s*export\s+/.test(source.slice(lineStart, index));
}

function hasDirectCapabilityCall(source: string): boolean {
  for (const match of source.matchAll(CAPABILITY_PROPERTY_MATCH)) {
    const prefix = source.slice(Math.max(0, match.index - 80), match.index);
    if (/requireCapability\s*(?:\([^;\n]*)?$/.test(prefix)) continue;

    let current = skipTypeAssertionSuffix(
      source,
      match.index + match[0].length,
    );
    while (source[current] === ')') {
      current = skipTypeAssertionSuffix(source, current + 1);
    }
    if (source[current] === '(') return true;
    if (source.startsWith('?.', current)) {
      current = skipWhitespace(source, current + 2);
      if (source[current] === '(') return true;
    }
  }
  return false;
}

function hasRequireCapabilityAlias(source: string): boolean {
  for (const match of source.matchAll(DECLARATION_PREFIX)) {
    let target = skipWhitespace(source, match.index + match[0].length);
    while (source[target] === '(') {
      target = skipWhitespace(source, target + 1);
    }
    if (!source.startsWith(REQUIRE_CAPABILITY_REFERENCE, target)) continue;

    let afterReference = skipWhitespace(
      source,
      target + REQUIRE_CAPABILITY_REFERENCE.length,
    );
    while (source[afterReference] === ')') {
      afterReference = skipWhitespace(source, afterReference + 1);
    }
    if (source[afterReference] !== '(') return true;
  }
  return false;
}

function hasRequireCapabilityWrapper(source: string): boolean {
  for (const match of source.matchAll(DECLARATION_PREFIX)) {
    if (isExportedDeclaration(source, match.index)) continue;
    const span = readFunctionSpan(source, match.index + match[0].length);
    if (
      span !== undefined &&
      source.slice(span.start, span.end).includes(REQUIRE_CAPABILITY_REFERENCE)
    ) {
      return true;
    }
  }
  for (const match of source.matchAll(/function\s+[A-Za-z_$][\w$]*\s*\(/g)) {
    const paramsOpen = source.indexOf('(', match.index);
    const paramsClose = findMatchingDelimiter(source, paramsOpen, '(', ')');
    if (paramsClose < 0) continue;
    const bodyOpen = skipWhitespace(source, paramsClose + 1);
    if (source[bodyOpen] !== '{') continue;
    const bodyClose = findMatchingDelimiter(source, bodyOpen, '{', '}');
    if (
      bodyClose > bodyOpen &&
      source
        .slice(bodyOpen + 1, bodyClose)
        .includes(REQUIRE_CAPABILITY_REFERENCE)
    ) {
      return true;
    }
  }
  return false;
}

function collectRequireCapabilityCalls(source: string): SourceSpan[] {
  const calls: SourceSpan[] = [];
  let searchStart = 0;
  while (searchStart < source.length) {
    const reference = source.indexOf(REQUIRE_CAPABILITY_REFERENCE, searchStart);
    if (reference < 0) return calls;
    const before = source[reference - 1];
    const after = source[reference + REQUIRE_CAPABILITY_REFERENCE.length];
    if (isIdentifierPart(before) || isIdentifierPart(after)) {
      searchStart = reference + REQUIRE_CAPABILITY_REFERENCE.length;
      continue;
    }
    let open = skipWhitespace(
      source,
      reference + REQUIRE_CAPABILITY_REFERENCE.length,
    );
    while (source[open] === ')') {
      open = skipWhitespace(source, open + 1);
    }
    if (source[open] !== '(') {
      searchStart = reference + REQUIRE_CAPABILITY_REFERENCE.length;
      continue;
    }
    const close = findMatchingDelimiter(source, open, '(', ')');
    if (close < 0) {
      searchStart = open + 1;
      continue;
    }
    calls.push({ start: reference, end: close + 1 });
    searchStart = close + 1;
  }
  return calls;
}

export function lintCapabilityUsage(
  source: string,
): CapabilityLintDiagnostic[] {
  const diagnostics: CapabilityLintDiagnostic[] = [];

  if (hasDirectCapabilityCall(source)) {
    diagnostics.push({
      rule: 'direct-capability-call',
      message:
        'Call requireCapability(props.capabilities.<name>) from an approved imperative callback instead of invoking capability slots directly.',
    });
  }

  if (CAPABILITIES_DESTRUCTURE.test(source)) {
    diagnostics.push({
      rule: 'capabilities-destructure',
      message:
        'Do not destructure props.capabilities; keep access rooted at props.capabilities.<name>.',
    });
  }

  if (CAPABILITIES_FROM_PROPS_DESTRUCTURE.test(source)) {
    diagnostics.push({
      rule: 'capabilities-destructure',
      message:
        'Do not destructure capabilities from props; keep access rooted at props.capabilities.<name>.',
    });
  }

  if (CAPABILITIES_ALIAS.test(source)) {
    diagnostics.push({
      rule: 'capabilities-alias',
      message:
        'Do not alias props.capabilities; keep access rooted at props.capabilities.<name>.',
    });
  }

  if (CAPABILITY_SLOT_ALIAS.test(source)) {
    diagnostics.push({
      rule: 'capabilities-alias',
      message:
        'Do not alias props.capabilities.<name>; requireCapability arguments must stay rooted at props.capabilities.<name>.',
    });
  }

  if (CAPABILITIES_REASSIGNMENT.test(source)) {
    diagnostics.push({
      rule: 'capabilities-reassignment',
      message: 'Do not reassign or mutate props.capabilities.',
    });
  }

  if (CAPABILITIES_DYNAMIC_ACCESS.test(source)) {
    diagnostics.push({
      rule: 'capabilities-dynamic-access',
      message:
        'Do not dynamically index props.capabilities; use props.capabilities.<name>.',
    });
  }

  if (hasRequireCapabilityAlias(source)) {
    diagnostics.push({
      rule: 'require-capability-alias',
      message: 'Do not alias requireCapability.',
    });
  }

  if (hasRequireCapabilityWrapper(source)) {
    diagnostics.push({
      rule: 'require-capability-wrapper',
      message:
        'Do not wrap requireCapability in unconstrained helper functions.',
    });
  }

  if (BROAD_CAPABILITY_NAME.test(source)) {
    diagnostics.push({
      rule: 'capability-taxonomy-broad-name',
      message:
        'Capability names must describe one narrow imperative affordance, not broad service/config/cache/context/render-data bags.',
    });
  }

  if (RENDER_DATA_CAPABILITY_RETURN.test(source)) {
    diagnostics.push({
      rule: 'capability-taxonomy-render-data-return',
      message:
        'Capabilities must not return auth/config/cache/context/render-state data; use context codecs, app config, loaders, queries, mutations, useLive, or route-local APIs.',
    });
  }

  const approvedRequireSpans = collectApprovedRequireSpans(source);
  for (const call of collectRequireCapabilityCalls(source)) {
    const callOpen = source.indexOf('(', call.start);
    const argument = source.slice(callOpen + 1, call.end - 1).trim();
    if (!ROOTED_REQUIRE_CAPABILITY_ARGUMENT.test(argument)) {
      diagnostics.push({
        rule: 'require-capability-non-rooted',
        message:
          'requireCapability must receive props.capabilities.<name> directly; aliases and wrappers are forbidden.',
      });
      continue;
    }
    if (!isInsideSpan(call.start, approvedRequireSpans)) {
      diagnostics.push({
        rule: 'require-capability-render-use',
        message:
          'requireCapability(props.capabilities.<name>) is only allowed inside effects, event handlers, or approved post-render callbacks.',
      });
    }
  }

  return diagnostics;
}
